import { logActivity } from '../db/activity';
import type { Env } from '../env';
import {
  b64url,
  bytesToB64,
  hmacSign,
  newId,
  nowIso,
  parseJson,
  randomToken,
  sha256Hex,
  timingSafeEqual,
} from '../lib/util';
import { attemptLogin, issueSession, SESSION_COOKIE, sessionCookieHeader, verifySession } from './auth';

const enc = new TextEncoder();

const CODE_TTL_SEC = 5 * 60;
const ACCESS_TTL_SEC = 24 * 3600;
const REFRESH_TTL_SEC = 90 * 24 * 3600;
const CSRF_TTL_SEC = 15 * 60;

const OAUTH_CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, accept, mcp-protocol-version',
  'access-control-max-age': '86400',
};

function jsonRes(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...OAUTH_CORS,
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

function htmlRes(html: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'",
      ...extraHeaders,
    },
  });
}

const escHtml = (s: string): string =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

function readCookie(req: Request, name: string): string | undefined {
  const raw = req.headers.get('cookie') ?? '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

/** 校验 OAuth 回调地址：必须为 HTTPS 或本地回环 HTTP，且不得含 #fragment。 */
export function isValidRedirectUri(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.hash) return false;
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]')) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

interface ResolvedClient {
  client_id: string;
  client_secret_hash: string | null;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: 'none' | 'client_secret_post' | 'client_secret_basic';
}

interface RawOAuthClient {
  client_id: string;
  client_secret_hash: string | null;
  client_name: string;
  redirect_uris: string;
  token_endpoint_auth_method: 'none' | 'client_secret_post' | 'client_secret_basic';
}

const CIMD_MAX_BYTES = 32 * 1024;
const CIMD_TIMEOUT_MS = 5000;
const DCR_MAX_CLIENTS = 200;
const DCR_RATE_MAX = 10;
const DCR_RATE_WINDOW_MIN = 15;
const DCR_STALE_DAYS = 90;

function parseIpv4(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const oct = m.slice(1).map(Number) as [number, number, number, number];
  if (oct.some((n) => n > 255)) return null;
  return oct;
}

function isBlockedIpv4(oct: [number, number, number, number]): boolean {
  const [a, b] = oct;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

function expandIpv6(host: string): number[] | null {
  const raw = host.toLowerCase();
  if (!raw.includes(':')) return null;
  let head = raw;
  let mappedV4: [number, number, number, number] | null = null;
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(raw);
  if (dotted) {
    mappedV4 = parseIpv4(dotted[2]!);
    if (!mappedV4) return null;
    head = dotted[1]!.slice(0, -1);
  }
  const halves = head.split('::');
  if (halves.length > 2) return null;
  const parseSide = (s: string): number[] | null => {
    if (!s) return [];
    const parts = s.split(':');
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };
  const left = parseSide(halves[0] ?? '');
  const right = halves.length === 2 ? parseSide(halves[1] ?? '') : [];
  if (!left || !right) return null;
  const mappedSlots = mappedV4 ? 2 : 0;
  const filled = left.length + right.length + mappedSlots;
  if (halves.length === 1 && filled !== 8) return null;
  if (halves.length === 2 && filled > 8) return null;
  const mid = halves.length === 2 ? Array(8 - filled).fill(0) : [];
  const hextets = [...left, ...mid, ...right];
  if (mappedV4) hextets.push((mappedV4[0] << 8) | mappedV4[1], (mappedV4[2] << 8) | mappedV4[3]);
  return hextets.length === 8 ? hextets : null;
}

function ipv4FromMapped(hextets: number[]): [number, number, number, number] | null {
  const isMapped =
    hextets[0] === 0 &&
    hextets[1] === 0 &&
    hextets[2] === 0 &&
    hextets[3] === 0 &&
    hextets[4] === 0 &&
    hextets[5] === 0xffff;
  if (!isMapped) return null;
  return [hextets[6]! >> 8, hextets[6]! & 0xff, hextets[7]! >> 8, hextets[7]! & 0xff];
}

function isBlockedIpv6(host: string): boolean {
  const hextets = expandIpv6(host);
  if (!hextets) return true;
  if (hextets.every((h) => h === 0)) return true;
  if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) return true;
  const mapped = ipv4FromMapped(hextets);
  if (mapped) return isBlockedIpv4(mapped);
  const first = hextets[0]!;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  return false;
}

function isBlockedCimdHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const v4 = parseIpv4(h);
  if (v4) return isBlockedIpv4(v4);
  if (h.includes(':')) return isBlockedIpv6(h);
  return false;
}

/** CIMD client_id 必须是默认 443 端口的公网 HTTPS URL，且不得指向回环/私网/链路本地地址。 */
export function isSafeCimdUrl(id: string): boolean {
  try {
    const u = new URL(id);
    if (u.protocol !== 'https:' || u.hash || u.username || u.password) return false;
    if (u.port && u.port !== '443') return false;
    if (!u.pathname || u.pathname === '/') return false;
    return !isBlockedCimdHost(u.hostname);
  } catch {
    return false;
  }
}

async function readCappedText(res: Response, maxBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!res.body) {
    const text = await res.text();
    return new TextEncoder().encode(text).byteLength > maxBytes ? null : text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

/** 解析客户端：优先查 D1 动态注册表；若 client_id 为 HTTPS URL 则按 MCP CIMD 规范抓取客户端元数据文档。 */
async function resolveClient(db: D1Database, clientId: string): Promise<ResolvedClient | null> {
  const row = await db
    .prepare('SELECT client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method FROM oauth_clients WHERE client_id = ?')
    .bind(clientId)
    .first<RawOAuthClient>();
  if (row) {
    return {
      ...row,
      redirect_uris: parseJson<string[]>(row.redirect_uris, []),
    };
  }

  if (!clientId.startsWith('https://') || !isSafeCimdUrl(clientId)) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CIMD_TIMEOUT_MS);
  try {
    const res = await fetch(clientId, {
      headers: { accept: 'application/json' },
      signal: ctrl.signal,
      redirect: 'error',
    });
    if (!res.ok) return null;
    const text = await readCappedText(res, CIMD_MAX_BYTES);
    if (text == null) return null;
    let doc: {
      client_id?: unknown;
      client_name?: unknown;
      redirect_uris?: unknown;
      token_endpoint_auth_method?: unknown;
    };
    try {
      doc = JSON.parse(text) as typeof doc;
    } catch {
      return null;
    }
    if (doc.client_id !== clientId || !Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0) return null;
    const uris = doc.redirect_uris.filter((u): u is string => typeof u === 'string' && isValidRedirectUri(u));
    if (uris.length !== doc.redirect_uris.length) return null;
    const clientName =
      typeof doc.client_name === 'string' && doc.client_name.trim()
        ? doc.client_name.trim().slice(0, 120)
        : new URL(clientId).hostname;
    return {
      client_id: clientId,
      client_secret_hash: null,
      client_name: clientName,
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Discovery 元数据（RFC 9728 + RFC 8414）
// ---------------------------------------------------------------------------

export function mcpWwwAuthenticateHeader(origin: string): string {
  return `Bearer realm="EssayMaster MCP", resource_metadata="${origin}/.well-known/oauth-protected-resource"`;
}

function protectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: ['mcp', 'offline_access'],
    bearer_methods_supported: ['header'],
    resource_name: 'EssayMaster 国关论文库 MCP',
  };
}

function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    scopes_supported: ['mcp', 'offline_access'],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    revocation_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    code_challenge_methods_supported: ['S256'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

// ---------------------------------------------------------------------------
// 动态客户端注册（DCR，RFC 7591）
// ---------------------------------------------------------------------------

async function handleRegister(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return jsonRes({ error: 'invalid_request', error_description: 'POST required' }, 405);

  const ip = request.headers.get('cf-connecting-ip') ?? 'local';
  const since = new Date(Date.now() - DCR_RATE_WINDOW_MIN * 60_000).toISOString();
  const recent = await env.DB.prepare('SELECT count(*) AS n FROM oauth_register_attempts WHERE ip = ? AND ts > ?')
    .bind(ip, since)
    .first<{ n: number }>();
  if ((recent?.n ?? 0) >= DCR_RATE_MAX) {
    return jsonRes({ error: 'temporarily_unavailable', error_description: 'Too many client registrations from this IP' }, 429);
  }
  await env.DB.batch([
    env.DB.prepare('INSERT INTO oauth_register_attempts (ip, ts) VALUES (?, ?)').bind(ip, nowIso()),
    env.DB.prepare('DELETE FROM oauth_register_attempts WHERE ts < ?').bind(new Date(Date.now() - 24 * 3600_000).toISOString()),
  ]);

  const staleBefore = new Date(Date.now() - DCR_STALE_DAYS * 24 * 3600_000).toISOString();
  await env.DB.prepare(
    `DELETE FROM oauth_clients
     WHERE created_at < ?
       AND client_id NOT IN (SELECT DISTINCT client_id FROM oauth_grants)`,
  )
    .bind(staleBefore)
    .run();

  const clientCount = await env.DB.prepare('SELECT count(*) AS n FROM oauth_clients').first<{ n: number }>();
  if ((clientCount?.n ?? 0) >= DCR_MAX_CLIENTS) {
    return jsonRes({ error: 'temporarily_unavailable', error_description: 'OAuth client registry is full' }, 429);
  }

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonRes({ error: 'invalid_client_metadata', error_description: 'Invalid JSON body' }, 400);
  }

  const rawUris = body.redirect_uris;
  if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 20) {
    return jsonRes({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must be a non-empty array' }, 400);
  }
  const redirectUris: string[] = [];
  for (const u of rawUris) {
    if (typeof u !== 'string' || !isValidRedirectUri(u)) {
      return jsonRes(
        { error: 'invalid_redirect_uri', error_description: `Invalid redirect_uri: ${String(u)} (must be HTTPS or localhost HTTP without fragment)` },
        400,
      );
    }
    redirectUris.push(u);
  }

  const rawMethod = typeof body.token_endpoint_auth_method === 'string' ? body.token_endpoint_auth_method : 'none';
  const authMethod: 'none' | 'client_secret_post' | 'client_secret_basic' =
    rawMethod === 'client_secret_post' || rawMethod === 'client_secret_basic' ? rawMethod : 'none';

  const clientName =
    typeof body.client_name === 'string' && body.client_name.trim()
      ? body.client_name.trim().slice(0, 120)
      : (() => {
          try {
            return new URL(redirectUris[0]!).hostname || 'MCP Client';
          } catch {
            return 'MCP Client';
          }
        })();
  const clientUri = typeof body.client_uri === 'string' ? body.client_uri.slice(0, 300) : null;

  const clientId = newId('emc');
  let clientSecret: string | undefined;
  let clientSecretHash: string | null = null;
  if (authMethod !== 'none') {
    clientSecret = `ems_${randomToken(32)}`;
    clientSecretHash = await sha256Hex(clientSecret);
  }

  const now = nowIso();
  await env.DB.prepare(
    `INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method, client_uri, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(clientId, clientSecretHash, clientName, JSON.stringify(redirectUris), authMethod, clientUri, now)
    .run();

  return jsonRes(
    {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: authMethod,
      ...(clientUri ? { client_uri: clientUri } : {}),
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    },
    201,
  );
}

// ---------------------------------------------------------------------------
// 授权页（GET/POST /oauth/authorize）
// ---------------------------------------------------------------------------

interface AuthorizeParams {
  client_id: string;
  redirect_uri: string;
  response_type: string;
  code_challenge: string;
  code_challenge_method: string;
  state: string;
  scope: string;
  resource: string;
}

async function issueCsrf(secret: string, p: AuthorizeParams): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + CSRF_TTL_SEC;
  const msg = `${exp}|${p.client_id}|${p.redirect_uri}|${p.code_challenge}|${p.state}`;
  const sig = await hmacSign(secret, msg);
  return `${exp}.${sig}`;
}

async function verifyCsrf(secret: string, token: string, p: AuthorizeParams): Promise<boolean> {
  const [expStr, sig] = token.split('.');
  if (!expStr || !sig) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const msg = `${exp}|${p.client_id}|${p.redirect_uri}|${p.code_challenge}|${p.state}`;
  const expected = await hmacSign(secret, msg);
  return timingSafeEqual(enc.encode(sig), enc.encode(expected));
}

function renderErrorPage(title: string, detail: string, status = 400): Response {
  return htmlRes(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escHtml(title)} · EssayMaster OAuth</title>
<style>
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Noto Sans CJK SC",sans-serif;background:#f5f6f8;color:#1e293b;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:20px}
  .card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;max-width:460px;width:100%;padding:28px;box-shadow:0 6px 24px rgba(15,23,42,.06)}
  h1{font-size:18px;margin:0 0 10px;color:#b91c1c}
  p{font-size:14px;line-height:1.6;color:#475569;margin:0;word-break:break-word}
</style></head><body><div class="card"><h1>${escHtml(title)}</h1><p>${escHtml(detail)}</p></div></body></html>`,
    status,
  );
}

function renderAuthorizePage(opts: {
  clientName: string;
  callbackHost: string;
  loggedInUser: string | null;
  params: AuthorizeParams;
  csrf: string;
  errorMsg?: string;
  actionPath: string;
}): string {
  const { clientName, callbackHost, loggedInUser, params, csrf, errorMsg, actionPath } = opts;
  const hiddenFields = (
    [
      ['client_id', params.client_id],
      ['redirect_uri', params.redirect_uri],
      ['response_type', params.response_type],
      ['code_challenge', params.code_challenge],
      ['code_challenge_method', params.code_challenge_method],
      ['state', params.state],
      ['scope', params.scope],
      ['resource', params.resource],
      ['csrf', csrf],
    ] as const
  )
    .map(([k, v]) => `<input type="hidden" name="${k}" value="${escHtml(v)}">`)
    .join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>授权连接 EssayMaster MCP</title>
  <style>
    *{box-sizing:border-box}
    body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Noto Sans CJK SC",sans-serif;background:#f4f5f7;color:#1e293b;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:20px}
    .card{background:#fff;border:1px solid #e2e8f0;border-radius:14px;max-width:440px;width:100%;padding:28px 28px 24px;box-shadow:0 10px 30px rgba(15,23,42,.07)}
    .brand{font-size:13px;font-weight:600;color:#475569;letter-spacing:.02em;margin-bottom:6px}
    h1{font-size:20px;margin:0 0 14px;color:#0f172a}
    .client-box{background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;margin-bottom:16px;font-size:13.5px;line-height:1.6}
    .client-box strong{color:#0f172a}
    .host{color:#64748b;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
    .perms{margin:0 0 18px;padding-left:18px;font-size:13px;color:#334155;line-height:1.7}
    .err{background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;border-radius:8px;padding:10px 12px;font-size:13px;margin-bottom:14px}
    .field{margin-bottom:12px}
    .field label{display:block;font-size:13px;font-weight:500;margin-bottom:5px;color:#334155}
    .pw-wrap{display:flex;gap:6px}
    input[type=text],input[type=password]{width:100%;padding:9px 11px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;outline:none}
    input:focus{border-color:#2563eb;box-shadow:0 0 0 3px rgba(37,99,235,.12)}
    .toggle-btn{padding:0 11px;border:1px solid #cbd5e1;background:#f8fafc;border-radius:8px;font-size:12px;cursor:pointer;white-space:nowrap;color:#334155}
    .user-pill{background:#eff6ff;border:1px solid #bfdbfe;color:#1d4ed8;border-radius:8px;padding:9px 12px;font-size:13px;margin-bottom:16px}
    .actions{display:flex;gap:10px;margin-top:16px}
    button.primary{flex:1;background:#1e3a8a;color:#fff;border:none;border-radius:8px;padding:10px 16px;font-size:14px;font-weight:600;cursor:pointer}
    button.primary:hover{background:#1e40af}
    button.secondary{background:#fff;color:#475569;border:1px solid #cbd5e1;border-radius:8px;padding:10px 16px;font-size:14px;cursor:pointer}
    button.secondary:hover{background:#f8fafc}
  </style>
</head>
<body>
  <div class="card">
    <div class="brand">EssayMaster · 国关论文库远程 MCP</div>
    <h1>授权 AI 客户端连接</h1>
    <div class="client-box">
      客户端 <strong>${escHtml(clientName)}</strong> 请求连接你的文献库<br>
      <span class="host">回调域名：${escHtml(callbackHost)}</span>
    </div>
    <ul class="perms">
      <li>检索与分批阅读库内论文正文、页下注与题录档案</li>
      <li>提交分拣分析、理论因果模型与去事实化文法卡片（均为草稿，需你在后台审核）</li>
      <li>记录阅读会话与研究笔记（你可随时在后台「设置与连接」页吊销授权）</li>
    </ul>
    ${errorMsg ? `<div class="err">${escHtml(errorMsg)}</div>` : ''}
    <form method="post" action="${escHtml(actionPath)}">
      ${hiddenFields}
      ${
        loggedInUser
          ? `<div class="user-pill">当前已登录账号：<strong>${escHtml(loggedInUser)}</strong></div>`
          : `<div class="field">
               <label>管理员用户名</label>
               <input type="text" name="username" autocomplete="username" required autofocus>
             </div>
             <div class="field">
               <label>密码</label>
               <div class="pw-wrap">
                 <input id="pw" type="password" name="password" autocomplete="current-password" required>
                 <button type="button" class="toggle-btn" onclick="var i=document.getElementById('pw');i.type=i.type==='password'?'text':'password';this.textContent=i.type==='password'?'显示':'隐藏'">显示</button>
               </div>
             </div>`
      }
      <div class="actions">
        <button type="submit" name="decision" value="approve" class="primary">${loggedInUser ? '同意并授权连接' : '登录并授权连接'}</button>
        <button type="submit" name="decision" value="deny" class="secondary" formnovalidate>取消</button>
      </div>
    </form>
  </div>
</body>
</html>`;
}

function redirectWithParams(redirectUri: string, origin: string, params: Record<string, string | undefined>): Response {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') u.searchParams.set(k, v);
  }
  u.searchParams.set('iss', origin);
  return new Response(null, { status: 302, headers: { location: u.toString(), 'cache-control': 'no-store' } });
}

function isResourceAllowed(resource: string, origin: string): boolean {
  if (!resource) return true;
  const trimmed = resource.replace(/\/+$/, '');
  return trimmed === origin || trimmed === `${origin}/mcp`;
}

async function handleAuthorize(request: Request, env: Env, origin: string, pathname: string): Promise<Response> {
  if (!env.SESSION_SECRET || !env.ADMIN_USERNAME) {
    return renderErrorPage('服务器尚未完成登录配置', '请先配置 ADMIN_USERNAME、ADMIN_PASSWORD_HASH 与 SESSION_SECRET。', 500);
  }

  let raw: Record<string, string>;
  let formData: Record<string, string> = {};
  if (request.method === 'GET') {
    const u = new URL(request.url);
    raw = Object.fromEntries(u.searchParams.entries());
  } else if (request.method === 'POST') {
    const fd = await request.formData();
    formData = Object.fromEntries([...fd.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : '']));
    raw = formData;
  } else {
    return renderErrorPage('不支持的请求方法', '仅支持 GET 与 POST。', 405);
  }

  const clientId = (raw.client_id ?? '').trim();
  if (!clientId) return renderErrorPage('缺少 client_id', '授权请求未提供 client_id。');

  const client = await resolveClient(env.DB, clientId);
  if (!client) {
    return renderErrorPage('未知的 OAuth 客户端', `client_id "${clientId}" 未注册或客户端元数据文档校验未通过。`);
  }

  const redirectUri = (raw.redirect_uri ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0]! : '')).trim();
  if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
    return renderErrorPage('redirect_uri 不匹配', '请求的回调地址不在该客户端已注册的白名单中，已拒绝跳转。');
  }

  const state = raw.state ?? '';
  const responseType = (raw.response_type ?? 'code').trim();
  if (responseType !== 'code') {
    return redirectWithParams(redirectUri, origin, { error: 'unsupported_response_type', state });
  }

  const codeChallenge = (raw.code_challenge ?? '').trim();
  const codeChallengeMethod = (raw.code_challenge_method ?? 'S256').trim();
  if (!codeChallenge || codeChallenge.length < 43 || codeChallenge.length > 128 || codeChallengeMethod !== 'S256') {
    return redirectWithParams(redirectUri, origin, {
      error: 'invalid_request',
      error_description: 'PKCE with code_challenge_method=S256 is required',
      state,
    });
  }

  const resource = (raw.resource ?? '').trim();
  if (!isResourceAllowed(resource, origin)) {
    return redirectWithParams(redirectUri, origin, {
      error: 'invalid_target',
      error_description: 'Invalid resource indicator',
      state,
    });
  }

  const scope = (raw.scope ?? 'mcp').trim() || 'mcp';
  const params: AuthorizeParams = {
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: responseType,
    code_challenge: codeChallenge,
    code_challenge_method: codeChallengeMethod,
    state,
    scope,
    resource: resource || `${origin}/mcp`,
  };

  const hasSession = await verifySession(env, readCookie(request, SESSION_COOKIE));
  const callbackHost = new URL(redirectUri).host;

  if (request.method === 'GET') {
    const csrf = await issueCsrf(env.SESSION_SECRET, params);
    return htmlRes(
      renderAuthorizePage({
        clientName: client.client_name,
        callbackHost,
        loggedInUser: hasSession ? env.ADMIN_USERNAME : null,
        params,
        csrf,
        actionPath: pathname,
      }),
    );
  }

  // POST 处理
  if (!(await verifyCsrf(env.SESSION_SECRET, formData.csrf ?? '', params))) {
    const freshCsrf = await issueCsrf(env.SESSION_SECRET, params);
    return htmlRes(
      renderAuthorizePage({
        clientName: client.client_name,
        callbackHost,
        loggedInUser: hasSession ? env.ADMIN_USERNAME : null,
        params,
        csrf: freshCsrf,
        errorMsg: '授权表单已过期，请重新点击确认按钮。',
        actionPath: pathname,
      }),
      400,
    );
  }

  if (formData.decision === 'deny') {
    return redirectWithParams(redirectUri, origin, { error: 'access_denied', state });
  }

  let setCookie: string | undefined;
  if (!hasSession) {
    const ip = request.headers.get('cf-connecting-ip') ?? 'local';
    const loginRes = await attemptLogin(env, ip, formData.username ?? '', formData.password ?? '');
    if (!loginRes.ok) {
      const msg =
        loginRes.reason === 'rate_limited'
          ? '尝试次数过多，请 15 分钟后再试。'
          : loginRes.reason === 'not_configured'
            ? '服务器尚未配置登录凭据。'
            : '用户名或密码错误，请核对后重试。';
      const freshCsrf = await issueCsrf(env.SESSION_SECRET, params);
      return htmlRes(
        renderAuthorizePage({
          clientName: client.client_name,
          callbackHost,
          loggedInUser: null,
          params,
          csrf: freshCsrf,
          errorMsg: msg,
          actionPath: pathname,
        }),
        loginRes.reason === 'rate_limited' ? 429 : 401,
      );
    }
    setCookie = sessionCookieHeader(await issueSession(env), new URL(request.url).protocol === 'https:');
  }

  const code = `emac_${randomToken(32)}`;
  const now = nowIso();
  const expiresAt = new Date(Date.now() + CODE_TTL_SEC * 1000).toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, client_name, redirect_uri, code_challenge, scope, resource, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      await sha256Hex(code),
      client.client_id,
      client.client_name,
      redirectUri,
      codeChallenge,
      scope,
      params.resource,
      expiresAt,
      now,
    ),
    env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').bind(new Date(Date.now() - 3600_000).toISOString()),
  ]);

  const redirect = redirectWithParams(redirectUri, origin, { code, state });
  if (setCookie) redirect.headers.append('set-cookie', setCookie);
  return redirect;
}

// ---------------------------------------------------------------------------
// 令牌交换与刷新（POST /oauth/token）
// ---------------------------------------------------------------------------

async function parseOAuthParams(request: Request): Promise<Record<string, string>> {
  const ct = (request.headers.get('content-type') ?? '').toLowerCase();
  if (ct.includes('application/json')) {
    const j = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(j).map(([k, v]) => [k, typeof v === 'string' ? v : v == null ? '' : String(v)]));
  }
  const text = await request.text();
  return Object.fromEntries(new URLSearchParams(text).entries());
}

function extractBasicAuth(request: Request): { clientId: string; clientSecret: string } | null {
  const h = request.headers.get('authorization');
  if (!h || !/^Basic\s+/i.test(h)) return null;
  try {
    const decoded = atob(h.replace(/^Basic\s+/i, '').trim());
    const idx = decoded.indexOf(':');
    if (idx < 0) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, idx)),
      clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
    };
  } catch {
    return null;
  }
}

async function computePkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(verifier));
  return b64url(bytesToB64(digest));
}

async function verifyClientSecretIfRequired(
  db: D1Database,
  clientId: string,
  providedSecret: string | undefined,
): Promise<boolean> {
  const row = await db
    .prepare('SELECT client_secret_hash FROM oauth_clients WHERE client_id = ?')
    .bind(clientId)
    .first<{ client_secret_hash: string | null }>();
  if (!row || !row.client_secret_hash) return true;
  if (!providedSecret) return false;
  const actualHash = await sha256Hex(providedSecret);
  return timingSafeEqual(enc.encode(actualHash), enc.encode(row.client_secret_hash));
}

interface RawOAuthCode {
  code_hash: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource: string | null;
  expires_at: string;
  used_at: string | null;
}

interface RawOAuthGrant {
  id: string;
  client_id: string;
  client_name: string;
  scope: string;
  resource: string | null;
  refresh_expires_at: string;
  revoked_at: string | null;
}

async function handleToken(request: Request, env: Env, origin: string): Promise<Response> {
  if (request.method !== 'POST') return jsonRes({ error: 'invalid_request', error_description: 'POST required' }, 405);
  const params = await parseOAuthParams(request);
  const basic = extractBasicAuth(request);
  const providedClientId = basic?.clientId || params.client_id || '';
  const providedSecret = basic?.clientSecret || params.client_secret || undefined;
  const grantType = params.grant_type ?? '';

  if (params.resource && !isResourceAllowed(params.resource, origin)) {
    return jsonRes({ error: 'invalid_target', error_description: 'Invalid resource indicator' }, 400);
  }

  if (grantType === 'authorization_code') {
    const code = (params.code ?? '').trim();
    const verifier = (params.code_verifier ?? '').trim();
    const redirectUri = (params.redirect_uri ?? '').trim();
    if (!code || !verifier) {
      return jsonRes({ error: 'invalid_request', error_description: 'code and code_verifier are required' }, 400);
    }

    const codeHash = await sha256Hex(code);
    const row = await env.DB.prepare('SELECT * FROM oauth_codes WHERE code_hash = ?').bind(codeHash).first<RawOAuthCode>();
    if (!row || row.used_at || row.expires_at <= nowIso()) {
      return jsonRes({ error: 'invalid_grant', error_description: 'Authorization code is invalid, expired, or already used' }, 400);
    }
    if (providedClientId && providedClientId !== row.client_id) {
      return jsonRes({ error: 'invalid_grant', error_description: 'client_id mismatch' }, 400);
    }
    if (redirectUri && redirectUri !== row.redirect_uri) {
      return jsonRes({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' }, 400);
    }
    if (!(await verifyClientSecretIfRequired(env.DB, row.client_id, providedSecret))) {
      return jsonRes({ error: 'invalid_client', error_description: 'Client authentication failed' }, 401);
    }

    // PKCE S256 严格验证
    const challenge = await computePkceS256(verifier);
    if (!timingSafeEqual(enc.encode(challenge), enc.encode(row.code_challenge))) {
      return jsonRes({ error: 'invalid_grant', error_description: 'PKCE code_verifier check failed' }, 400);
    }

    // 原子消费授权码，防止并发重放
    const consume = await env.DB.prepare('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL')
      .bind(nowIso(), codeHash)
      .run();
    if ((consume.meta?.changes ?? 0) !== 1) {
      return jsonRes({ error: 'invalid_grant', error_description: 'Authorization code already consumed' }, 400);
    }

    const accessToken = `emo_${randomToken(32)}`;
    const refreshToken = `emor_${randomToken(32)}`;
    const grantId = newId('og');
    const now = nowIso();
    const accessExp = new Date(Date.now() + ACCESS_TTL_SEC * 1000).toISOString();
    const refreshExp = new Date(Date.now() + REFRESH_TTL_SEC * 1000).toISOString();
    const scope = row.scope.includes('offline_access') ? row.scope : `${row.scope} offline_access`.trim();

    await env.DB.prepare(
      `INSERT INTO oauth_grants (
         id, client_id, client_name, scope, resource,
         access_token_hash, access_expires_at, refresh_token_hash, refresh_expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        grantId,
        row.client_id,
        row.client_name,
        scope,
        row.resource,
        await sha256Hex(accessToken),
        accessExp,
        await sha256Hex(refreshToken),
        refreshExp,
        now,
      )
      .run();

    await logActivity(
      env.DB,
      { actor: 'user', client: row.client_name },
      { action: 'oauth_grant', entity_type: 'oauth_grant', entity_id: grantId, summary: `授权客户端 ${row.client_name}` },
    );

    return jsonRes({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_SEC,
      refresh_token: refreshToken,
      scope,
    });
  }

  if (grantType === 'refresh_token') {
    const rawRefresh = (params.refresh_token ?? '').trim();
    if (!rawRefresh) {
      return jsonRes({ error: 'invalid_request', error_description: 'refresh_token is required' }, 400);
    }
    const refreshHash = await sha256Hex(rawRefresh);
    const grant = await env.DB.prepare(
      'SELECT id, client_id, client_name, scope, resource, refresh_expires_at, revoked_at FROM oauth_grants WHERE refresh_token_hash = ?',
    )
      .bind(refreshHash)
      .first<RawOAuthGrant>();

    if (!grant || grant.revoked_at || grant.refresh_expires_at <= nowIso()) {
      return jsonRes({ error: 'invalid_grant', error_description: 'Refresh token is invalid, expired, or revoked' }, 400);
    }
    if (providedClientId && providedClientId !== grant.client_id) {
      return jsonRes({ error: 'invalid_grant', error_description: 'client_id mismatch' }, 400);
    }
    if (!(await verifyClientSecretIfRequired(env.DB, grant.client_id, providedSecret))) {
      return jsonRes({ error: 'invalid_client', error_description: 'Client authentication failed' }, 401);
    }

    // OAuth 2.1 公共客户端必须执行 refresh_token 轮换
    const nextAccess = `emo_${randomToken(32)}`;
    const nextRefresh = `emor_${randomToken(32)}`;
    const now = nowIso();
    const accessExp = new Date(Date.now() + ACCESS_TTL_SEC * 1000).toISOString();
    const refreshExp = new Date(Date.now() + REFRESH_TTL_SEC * 1000).toISOString();

    const rotated = await env.DB.prepare(
      `UPDATE oauth_grants
       SET access_token_hash = ?, access_expires_at = ?, refresh_token_hash = ?, refresh_expires_at = ?, last_used_at = ?
       WHERE id = ? AND revoked_at IS NULL AND refresh_token_hash = ?`,
    )
      .bind(await sha256Hex(nextAccess), accessExp, await sha256Hex(nextRefresh), refreshExp, now, grant.id, refreshHash)
      .run();
    if ((rotated.meta?.changes ?? 0) < 1) {
      return jsonRes({ error: 'invalid_grant', error_description: 'Refresh token is invalid, expired, or revoked' }, 400);
    }

    return jsonRes({
      access_token: nextAccess,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_SEC,
      refresh_token: nextRefresh,
      scope: grant.scope,
    });
  }

  return jsonRes({ error: 'unsupported_grant_type', error_description: `Unsupported grant_type: ${grantType}` }, 400);
}

// ---------------------------------------------------------------------------
// 令牌吊销（POST /oauth/revoke，RFC 7009）与后台管理查询
// ---------------------------------------------------------------------------

async function handleRevoke(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return jsonRes({ error: 'invalid_request' }, 405);
  const params = await parseOAuthParams(request);
  const token = (params.token ?? '').trim();
  if (token) {
    const h = await sha256Hex(token);
    await env.DB.prepare(
      'UPDATE oauth_grants SET revoked_at = ? WHERE (access_token_hash = ? OR refresh_token_hash = ?) AND revoked_at IS NULL',
    )
      .bind(nowIso(), h, h)
      .run();
  }
  return jsonRes({});
}

export interface OAuthGrantRow {
  id: string;
  client_id: string;
  client_name: string;
  scope: string;
  created_at: string;
  last_used_at: string | null;
  access_expires_at: string;
  refresh_expires_at: string;
  revoked_at: string | null;
}

export async function listOAuthGrants(db: D1Database): Promise<OAuthGrantRow[]> {
  const { results } = await db
    .prepare(
      `SELECT id, client_id, client_name, scope, created_at, last_used_at, access_expires_at, refresh_expires_at, revoked_at
       FROM oauth_grants ORDER BY created_at DESC LIMIT 100`,
    )
    .all<OAuthGrantRow>();
  return results;
}

export async function revokeOAuthGrantById(db: D1Database, id: string): Promise<void> {
  await db.prepare('UPDATE oauth_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(nowIso(), id).run();
}

// ---------------------------------------------------------------------------
// 统一 OAuth 路由入口
// ---------------------------------------------------------------------------

export async function handleOAuthRequest(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const origin = url.origin;

  if (
    path === '/.well-known/oauth-protected-resource' ||
    path === '/.well-known/oauth-protected-resource/mcp' ||
    path === '/.well-known/oauth-authorization-server' ||
    path === '/.well-known/oauth-authorization-server/mcp' ||
    path === '/.well-known/openid-configuration' ||
    path.startsWith('/oauth/') ||
    path === '/register' ||
    path === '/authorize' ||
    path === '/token' ||
    path === '/revoke'
  ) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: OAUTH_CORS });
  }

  if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') {
    return jsonRes(protectedResourceMetadata(origin));
  }
  if (
    path === '/.well-known/oauth-authorization-server' ||
    path === '/.well-known/oauth-authorization-server/mcp' ||
    path === '/.well-known/openid-configuration'
  ) {
    return jsonRes(authorizationServerMetadata(origin));
  }
  if (path === '/oauth/register' || path === '/register') return handleRegister(request, env);
  if (path === '/oauth/authorize' || path === '/authorize') return handleAuthorize(request, env, origin, path);
  if (path === '/oauth/token' || path === '/token') return handleToken(request, env, origin);
  if (path === '/oauth/revoke' || path === '/revoke') return handleRevoke(request, env);

  return null;
}
