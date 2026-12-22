import type { Env } from '../env';
import { b64url, bytesToB64, hmacSign, newId, nowIso, randomToken, sha256Hex, timingSafeEqual, verifyPassword } from '../lib/util';

export const SESSION_COOKIE = 'em_session';
const SESSION_TTL_SEC = 30 * 24 * 3600;
const MAX_FAILS = 8;
const FAIL_WINDOW_MIN = 15;

const enc = new TextEncoder();

/** 生成会话 Cookie 值：<payload>.<hmac>。 */
export async function issueSession(env: Env): Promise<string> {
  const payload = b64url(bytesToB64(enc.encode(JSON.stringify({ u: env.ADMIN_USERNAME, exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC }))));
  const sig = await hmacSign(env.SESSION_SECRET, payload);
  return `${payload}.${sig}`;
}

export async function verifySession(env: Env, cookieValue: string | undefined): Promise<boolean> {
  if (!cookieValue || !env.SESSION_SECRET) return false;
  const [payload, sig] = cookieValue.split('.');
  if (!payload || !sig) return false;
  const expected = await hmacSign(env.SESSION_SECRET, payload);
  if (!timingSafeEqual(enc.encode(sig), enc.encode(expected))) return false;
  try {
    const json = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { u: string; exp: number };
    return json.u === env.ADMIN_USERNAME && json.exp > Date.now() / 1000;
  } catch {
    return false;
  }
}

export function sessionCookieHeader(value: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}${secure ? '; Secure' : ''}`;
}

export function clearSessionCookieHeader(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

export type LoginResult = { ok: true } | { ok: false; reason: 'rate_limited' | 'invalid' | 'not_configured' };

/** 校验账号密码，并基于 D1 做失败次数限流。 */
export async function attemptLogin(env: Env, ip: string, username: string, password: string): Promise<LoginResult> {
  if (!env.ADMIN_USERNAME || !env.ADMIN_PASSWORD_HASH || !env.SESSION_SECRET) return { ok: false, reason: 'not_configured' };
  const since = new Date(Date.now() - FAIL_WINDOW_MIN * 60_000).toISOString();
  const fails = await env.DB.prepare('SELECT count(*) AS n FROM login_attempts WHERE ip = ? AND ts > ?')
    .bind(ip, since)
    .first<{ n: number }>();
  if ((fails?.n ?? 0) >= MAX_FAILS) return { ok: false, reason: 'rate_limited' };

  const normUser = (s: string) => s.trim().toLowerCase();
  const userOk = timingSafeEqual(enc.encode(normUser(username)), enc.encode(normUser(env.ADMIN_USERNAME)));
  const passOk = await verifyPassword(password, env.ADMIN_PASSWORD_HASH.trim());
  if (userOk && passOk) {
    await env.DB.prepare('DELETE FROM login_attempts WHERE ip = ?').bind(ip).run();
    return { ok: true };
  }
  await env.DB.batch([
    env.DB.prepare('INSERT INTO login_attempts (ip, ts) VALUES (?, ?)').bind(ip, nowIso()),
    env.DB.prepare('DELETE FROM login_attempts WHERE ts < ?').bind(new Date(Date.now() - 24 * 3600_000).toISOString()),
  ]);
  return { ok: false, reason: 'invalid' };
}

// ---------------------------------------------------------------------------
// 静态访问令牌（MCP 客户端用）
// ---------------------------------------------------------------------------

export interface TokenRow {
  id: string;
  name: string;
  token_prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export async function createToken(db: D1Database, name: string): Promise<{ id: string; token: string }> {
  const token = `em_${randomToken(32)}`;
  const id = newId('tk');
  await db
    .prepare('INSERT INTO api_tokens (id, name, token_hash, token_prefix, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, name, await sha256Hex(token), token.slice(0, 10), nowIso())
    .run();
  return { id, token };
}

export async function listTokens(db: D1Database): Promise<TokenRow[]> {
  const { results } = await db
    .prepare('SELECT id, name, token_prefix, created_at, last_used_at, revoked_at FROM api_tokens ORDER BY created_at DESC')
    .all<TokenRow>();
  return results;
}

export async function revokeToken(db: D1Database, id: string): Promise<void> {
  await db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(nowIso(), id).run();
}

/** 校验 Bearer 令牌（同时支持静态令牌 em_... 与 OAuth 2.1 访问令牌 emo_...），返回默认客户端名。 */
export async function verifyBearer(
  env: Env,
  header: string | null,
  ctx: ExecutionContext,
): Promise<{ tokenId: string; name: string; kind: 'static' | 'oauth' } | null> {
  const m = header?.match(/^Bearer\s+(\S+)$/i);
  if (!m?.[1]) return null;
  const raw = m[1];
  const hash = await sha256Hex(raw);
  const now = nowIso();

  if (raw.startsWith('emo_')) {
    const grant = await env.DB.prepare(
      'SELECT id, client_name FROM oauth_grants WHERE access_token_hash = ? AND revoked_at IS NULL AND access_expires_at > ?',
    )
      .bind(hash, now)
      .first<{ id: string; client_name: string }>();
    if (!grant) return null;
    ctx.waitUntil(env.DB.prepare('UPDATE oauth_grants SET last_used_at = ? WHERE id = ?').bind(now, grant.id).run());
    return { tokenId: grant.id, name: grant.client_name, kind: 'oauth' };
  }

  const row = await env.DB.prepare('SELECT id, name FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL')
    .bind(hash)
    .first<{ id: string; name: string }>();
  if (!row) return null;
  ctx.waitUntil(env.DB.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').bind(now, row.id).run());
  return { tokenId: row.id, name: row.name, kind: 'static' };
}
