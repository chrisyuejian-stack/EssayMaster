import { api } from './api/routes';
import { verifyBearer } from './auth/auth';
import { handleOAuthRequest, mcpWwwAuthenticateHeader } from './auth/oauth';
import type { Env } from './env';
import { handleMcpRequest, SERVER_VERSION } from './mcp/server';

const MCP_CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type, accept, mcp-session-id, mcp-protocol-version, last-event-id',
  'access-control-expose-headers': 'mcp-session-id, mcp-protocol-version, www-authenticate',
  'access-control-max-age': '86400',
};

function withHeaders(res: Response, headers: Record<string, string>): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
  return out;
}

async function handleMcp(request: Request, env: Env, ctx: ExecutionContext, origin: string): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: MCP_CORS });
  const auth = await verifyBearer(env, request.headers.get('authorization'), ctx);
  if (!auth) {
    return new Response(
      JSON.stringify({
        error: 'unauthorized',
        error_description: '需要有效的 OAuth 2.1 授权或静态 Bearer 令牌（可在 Web 后台「设置与连接」页生成）',
      }),
      {
        status: 401,
        headers: {
          ...MCP_CORS,
          'content-type': 'application/json; charset=utf-8',
          'www-authenticate': mcpWwwAuthenticateHeader(origin),
        },
      },
    );
  }
  try {
    const res = await handleMcpRequest(request, { env, tokenName: auth.name });
    return withHeaders(res, MCP_CORS);
  } catch (err) {
    console.error('mcp error', err);
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: `Internal error: ${String(err)}` }, id: null }),
      { status: 500, headers: { ...MCP_CORS, 'content-type': 'application/json' } },
    );
  }
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/healthz') return Response.json({ ok: true, service: 'essaymaster', version: SERVER_VERSION });
    const oauthRes = await handleOAuthRequest(request, env);
    if (oauthRes) return oauthRes;
    if (path === '/mcp' || path.startsWith('/mcp/')) return handleMcp(request, env, ctx, url.origin);
    if (path.startsWith('/api/')) return api.fetch(request, env, ctx);
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
