/** Worker 对外抓取的主机、跳转与响应体安全边界。 */

export const MAX_EXTERNAL_FETCH_BYTES = 1_500_000;
export const MAX_EXTERNAL_REDIRECTS = 5;
export const EXTERNAL_FETCH_TIMEOUT_MS = 12_000;

const ALLOWED_CONTENT_TYPE_RE =
  /^(?:text\/(?:html|plain|xml|markdown)|application\/(?:xhtml\+xml|xml|json|ld\+json))(?:\s*;|$)/i;

export function stripHostBrackets(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const dotted = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (dotted) {
    const oct = dotted.slice(1).map(Number) as [number, number, number, number];
    if (oct.some((n) => n > 255)) return null;
    return oct;
  }
  if (/^\d+$/.test(host)) {
    const n = Number(host);
    if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) return null;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  }
  if (/^0x[0-9a-f]+$/i.test(host)) {
    const n = Number.parseInt(host, 16);
    if (!Number.isSafeInteger(n) || n < 0 || n > 0xffffffff) return null;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  }
  return null;
}

function isBlockedIpv4(oct: [number, number, number, number]): boolean {
  const [a, b] = oct;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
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
    mappedV4 = parseIpv4Octets(dotted[2]!);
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
      out.push(Number.parseInt(p, 16));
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
  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  return false;
}

/** 拦截回环、私网、链路本地、CGNAT、基准测试段、组播及 IPv4 映射 IPv6。 */
export function isBlockedFetchHost(hostname: string): boolean {
  const h = stripHostBrackets(hostname);
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  const v4 = parseIpv4Octets(h);
  if (v4) return isBlockedIpv4(v4);
  if (h.includes(':')) return isBlockedIpv6(h);
  return false;
}

export function parsePublicHttpUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`URL 格式不合法：${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http/https 协议。');
  }
  if (parsed.username || parsed.password) {
    throw new Error('禁止在 URL 中携带用户名或密码。');
  }
  if (isBlockedFetchHost(parsed.hostname)) {
    throw new Error('安全拦截：禁止访问本地或内网地址。');
  }
  return parsed;
}

export function isAllowedFetchContentType(contentType: string | null | undefined): boolean {
  const ct = (contentType ?? '').trim();
  if (!ct) return true;
  return ALLOWED_CONTENT_TYPE_RE.test(ct);
}

export async function readCappedResponseText(resp: Response, maxBytes = MAX_EXTERNAL_FETCH_BYTES): Promise<string> {
  const declared = Number(resp.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`响应体超过 ${maxBytes} 字节上限，已中止抓取。`);
  }
  if (!resp.body) {
    const text = await resp.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error(`响应体超过 ${maxBytes} 字节上限，已中止抓取。`);
    }
    return text;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`响应体超过 ${maxBytes} 字节上限，已中止抓取。`);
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

export interface SafeFetchHop {
  url: string;
  response: Response;
}

/** 手动跟随跳转，每一跳都重新校验公网 http(s) 主机。 */
export async function fetchPublicHttpUrl(
  startUrl: string,
  init: RequestInit & { maxRedirects?: number; assertHop?: (url: URL) => void | Promise<void> } = {},
): Promise<SafeFetchHop> {
  const maxRedirects = init.maxRedirects ?? MAX_EXTERNAL_REDIRECTS;
  const { maxRedirects: _maxRedirects, assertHop, ...fetchInit } = init;
  void _maxRedirects;
  let current = parsePublicHttpUrl(startUrl);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (assertHop) await assertHop(current);
    const resp = await fetch(current.toString(), {
      ...fetchInit,
      method: fetchInit.method ?? 'GET',
      redirect: 'manual',
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      await resp.body?.cancel();
      if (!loc) throw new Error(`重定向缺少 Location（HTTP ${resp.status}）。`);
      current = parsePublicHttpUrl(new URL(loc, current).toString());
      continue;
    }
    return { url: current.toString(), response: resp };
  }
  throw new Error(`重定向超过 ${maxRedirects} 次，已中止抓取。`);
}
