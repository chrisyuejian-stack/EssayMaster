import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleOAuthRequest, isSafeCimdUrl } from '../../src/auth/oauth';
import { sha256Hex } from '../../src/lib/util';
import { MemoryD1, oauthEnv } from './d1-memory';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('CIMD URL 安全校验 isSafeCimdUrl', () => {
  it('接受默认 443 端口的公网 HTTPS 文档地址', () => {
    expect(isSafeCimdUrl('https://client.example.com/oauth/client.json')).toBe(true);
    expect(isSafeCimdUrl('https://client.example.com:443/oauth/client.json')).toBe(true);
  });

  it('拒绝非 443 端口、回环、私网、CGNAT 与 IPv6 特殊地址', () => {
    expect(isSafeCimdUrl('https://client.example.com:8443/oauth/client.json')).toBe(false);
    expect(isSafeCimdUrl('https://127.0.0.1/client.json')).toBe(false);
    expect(isSafeCimdUrl('https://127.1.2.3/client.json')).toBe(false);
    expect(isSafeCimdUrl('https://10.0.0.8/client.json')).toBe(false);
    expect(isSafeCimdUrl('https://192.168.1.9/client.json')).toBe(false);
    expect(isSafeCimdUrl('https://172.16.0.4/client.json')).toBe(false);
    expect(isSafeCimdUrl('https://169.254.1.1/client.json')).toBe(false);
    expect(isSafeCimdUrl('https://100.64.0.1/client.json')).toBe(false);
    expect(isSafeCimdUrl('https://[::1]/client.json')).toBe(false);
    expect(isSafeCimdUrl('https://[fc00::1]/client.json')).toBe(false);
    expect(isSafeCimdUrl('https://[fd12:3456:789a::1]/client.json')).toBe(false);
    expect(isSafeCimdUrl('https://[fe80::1]/client.json')).toBe(false);
    expect(isSafeCimdUrl('https://[::ffff:127.0.0.1]/client.json')).toBe(false);
    expect(isSafeCimdUrl('https://[::ffff:10.0.0.1]/client.json')).toBe(false);
    expect(isSafeCimdUrl('http://client.example.com/oauth/client.json')).toBe(false);
  });
});

describe('CIMD 抓取：禁止跟随跳转并限制响应体积', () => {
  it('fetch 使用 redirect:error，超大或畸形响应视为客户端无效', async () => {
    const db = new MemoryD1();
    const env = oauthEnv(db);
    const clientId = 'https://client.example.com/oauth/client.json';

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe('error');
      return new Response('{"client_id":"' + clientId + '","redirect_uris":["https://client.example.com/cb"],"pad":"' + 'x'.repeat(40_000) + '"}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const tooBig = await handleOAuthRequest(
      new Request(`https://em.example/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent('https://client.example.com/cb')}&response_type=code&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256`),
      env as never,
    );
    expect(tooBig?.status).toBe(400);
    expect(await tooBig!.text()).toContain('未知的 OAuth 客户端');

    fetchMock.mockImplementation(async () => new Response('not-json', { status: 200 }));
    const malformed = await handleOAuthRequest(
      new Request(`https://em.example/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent('https://client.example.com/cb')}&response_type=code&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256`),
      env as never,
    );
    expect(malformed?.status).toBe(400);
  });

  it('合法且体积受限的 CIMD 文档可以通过校验', async () => {
    const db = new MemoryD1();
    const env = oauthEnv(db);
    const clientId = 'https://client.example.com/oauth/client.json';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          client_id: clientId,
          client_name: 'Test CIMD',
          redirect_uris: ['https://client.example.com/cb'],
        }),
      ),
    );
    const res = await handleOAuthRequest(
      new Request(`https://em.example/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent('https://client.example.com/cb')}&response_type=code&code_challenge=${'a'.repeat(43)}&code_challenge_method=S256`),
      env as never,
    );
    expect(res?.status).toBe(200);
    expect(await res!.text()).toContain('Test CIMD');
  });
});

describe('开放 DCR 限流与客户端数量上限', () => {
  const register = (env: ReturnType<typeof oauthEnv>, ip: string) =>
    handleOAuthRequest(
      new Request('https://em.example/oauth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
        body: JSON.stringify({ redirect_uris: ['https://app.example.com/cb'], client_name: 'MCP' }),
      }),
      env as never,
    );

  it('同一 IP 超过窗口次数后返回 429', async () => {
    const db = new MemoryD1();
    const env = oauthEnv(db);
    for (let i = 0; i < 10; i++) {
      const res = await register(env, '203.0.113.9');
      expect(res?.status).toBe(201);
    }
    const blocked = await register(env, '203.0.113.9');
    expect(blocked?.status).toBe(429);
    const otherIp = await register(env, '203.0.113.10');
    expect(otherIp?.status).toBe(201);
  });

  it('客户端达到上限时拒绝继续注册，并清理 90 天无 grant 的陈旧客户端', async () => {
    const db = new MemoryD1();
    const env = oauthEnv(db);
    const old = new Date(Date.now() - 100 * 24 * 3600_000).toISOString();
    db.sqlite
      .prepare(
        `INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method, client_uri, created_at)
         VALUES (?, NULL, 'stale', '[]', 'none', NULL, ?)`,
      )
      .run('emc_stale', old);
    for (let i = 0; i < 199; i++) {
      db.sqlite
        .prepare(
          `INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method, client_uri, created_at)
           VALUES (?, NULL, 'c', '[]', 'none', NULL, ?)`,
        )
        .run(`emc_fill_${i}`, new Date().toISOString());
    }
    const afterPrune = await register(env, '198.51.100.2');
    expect(afterPrune?.status).toBe(201);
    const stale = db.sqlite.prepare('SELECT client_id FROM oauth_clients WHERE client_id = ?').get('emc_stale');
    expect(stale).toBeUndefined();

    for (let i = 0; i < 199; i++) {
      db.sqlite.prepare('DELETE FROM oauth_clients WHERE client_id = ?').run(`emc_fill_${i}`);
    }
    const n = (db.sqlite.prepare('SELECT count(*) AS n FROM oauth_clients').get() as { n: number }).n;
    for (let i = n; i < 200; i++) {
      db.sqlite
        .prepare(
          `INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method, client_uri, created_at)
           VALUES (?, NULL, 'c', '[]', 'none', NULL, ?)`,
        )
        .run(`emc_full_${i}`, new Date().toISOString());
    }
    const capped = await register(env, '198.51.100.3');
    expect(capped?.status).toBe(429);
  });
});

describe('Refresh token 轮换 CAS', () => {
  it('并发或重放的旧 refresh_token 不能覆盖已轮换的新令牌', async () => {
    const db = new MemoryD1();
    const env = oauthEnv(db);
    const refresh = 'emor_old_refresh_token_value_for_cas_test';
    const hash = await sha256Hex(refresh);
    db.sqlite
      .prepare(
        `INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris, token_endpoint_auth_method, created_at)
         VALUES ('emc_cas', NULL, 'CAS', '["https://app.example.com/cb"]', 'none', ?)`,
      )
      .run(new Date().toISOString());
    db.sqlite
      .prepare(
        `INSERT INTO oauth_grants (
           id, client_id, client_name, scope, resource, access_token_hash, access_expires_at,
           refresh_token_hash, refresh_expires_at, created_at
         ) VALUES ('og_cas', 'emc_cas', 'CAS', 'mcp offline_access', NULL, 'access', ?, ?, ?, ?)`,
      )
      .run(new Date(Date.now() + 86400_000).toISOString(), hash, new Date(Date.now() + 86400_000).toISOString(), new Date().toISOString());

    const first = await handleOAuthRequest(
      new Request('https://em.example/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refresh)}&client_id=emc_cas`,
      }),
      env as never,
    );
    expect(first?.status).toBe(200);
    const issued = (await first!.json()) as { refresh_token: string };
    expect(issued.refresh_token).toMatch(/^emor_/);

    const replay = await handleOAuthRequest(
      new Request('https://em.example/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `grant_type=refresh_token&refresh_token=${encodeURIComponent(refresh)}&client_id=emc_cas`,
      }),
      env as never,
    );
    expect(replay?.status).toBe(400);
    expect(await replay!.json()).toMatchObject({ error: 'invalid_grant' });

    const stored = db.sqlite.prepare('SELECT refresh_token_hash FROM oauth_grants WHERE id = ?').get('og_cas') as { refresh_token_hash: string };
    expect(stored.refresh_token_hash).toBe(await sha256Hex(issued.refresh_token));

    const cas = db.sqlite
      .prepare(`UPDATE oauth_grants SET refresh_token_hash = 'hijacked' WHERE id = ? AND refresh_token_hash = ?`)
      .run('og_cas', hash);
    expect(Number(cas.changes)).toBe(0);
  });
});
