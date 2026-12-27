import { ulid } from 'ulid';

export const newId = (prefix: string): string => `${prefix}_${ulid()}`;
export const nowIso = (): string => new Date().toISOString();

export function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value === '') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const enc = new TextEncoder();

export function bytesToB64(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s);
}

export function b64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const b64url = (b64: string): string => b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const unb64url = (s: string): string => {
  const b = s.replace(/-/g, '+').replace(/_/g, '/');
  return b + '='.repeat((4 - (b.length % 4)) % 4);
};

export async function sha256Hex(input: string | ArrayBuffer): Promise<string> {
  const data = typeof input === 'string' ? enc.encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 常数时间比较，避免时序侧信道。 */
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return b64url(bytesToB64(buf));
}

export async function hmacSign(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return b64url(bytesToB64(sig));
}

/** 校验 pbkdf2$sha256$<iter>$<saltB64>$<hashB64> 格式的密码哈希。 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split('$');
  if (parts.length !== 5 || parts[0] !== 'pbkdf2' || parts[1] !== 'sha256') return false;
  const iterations = Number(parts[2]);
  const salt = b64ToBytes(parts[3] ?? '');
  const expected = b64ToBytes(parts[4] ?? '');
  if (!Number.isFinite(iterations) || iterations < 1) return false;
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, expected.length * 8);
  return timingSafeEqual(new Uint8Array(bits), expected);
}

/** 将任意值裁剪为指定长度的字符串（用于日志摘要）。 */
export const clip = (s: string, n = 120): string => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * Cloudflare D1 线上 SQLite 编译限制 SQLITE_MAX_LIKE_PATTERN_LENGTH = 50 字节（含两侧 % 通配符）。
 * 将检索词按完整 Unicode 码点安全截断在 maxInnerBytes（默认 42 字节，约 14 个汉字）以内，彻底杜绝长中文串触发
 * `D1_ERROR: LIKE or GLOB pattern too complex: SQLITE_ERROR`。
 */
export function d1LikePattern(rawTerm: string, maxInnerBytes = 42): string {
  // LIKE 默认把 % / _ 当作通配符；检索词中的字面通配符必须剔除，否则 `%` / `_` 会放大成全表扫描。
  const trimmed = rawTerm.trim().replace(/[%_\\]/g, '');
  let acc = '';
  let usedBytes = 0;
  for (const ch of trimmed) {
    const chBytes = enc.encode(ch).byteLength;
    if (usedBytes + chBytes > maxInnerBytes) break;
    acc += ch;
    usedBytes += chBytes;
  }
  // 剔除通配符后若已无有效字符，返回不可能命中正文的模式，避免 `%%` 匹配全表。
  if (!acc) return '%\uE000%';
  return `%${acc}%`;
}

/** 按空白与中英文句读标点切分检索词（供 topic / q 多词检索使用）。 */
export function splitQueryTokens(rawQuery: string, maxTokens = 8): string[] {
  return rawQuery
    .split(/[\s,，。、；;：:？！?!“”‘’"()（）【】《》—…|/]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, maxTokens);
}
