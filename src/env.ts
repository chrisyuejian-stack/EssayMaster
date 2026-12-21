/** Worker 绑定与密钥。 */
export interface Env {
  DB: D1Database;
  PAPERS: R2Bucket;
  ASSETS: Fetcher;
  /** 登录用户名 */
  ADMIN_USERNAME: string;
  /** PBKDF2 哈希：pbkdf2$sha256$<iterations>$<saltB64>$<hashB64> */
  ADMIN_PASSWORD_HASH: string;
  /** 会话 Cookie 的 HMAC 密钥 */
  SESSION_SECRET: string;
}

/** 写入操作的调用方身份（用于溯源与活动日志）。 */
export interface Actor {
  actor: 'user' | 'ai';
  client: string;
  model?: string | null;
}
