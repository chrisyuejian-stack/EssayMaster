import { useState } from 'preact/hooks';
import type { AiStatus, OAuthGrant, TokenRow } from '../api';
import { api } from '../api';
import { copyText, fmtTime, inputValue, Loading, TableScroll, useAsync } from '../components/ui';

function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div class="code-block">
      <pre class="code">{code}</pre>
      <button
        style={{ position: 'absolute', top: '6px', right: '6px', fontSize: '12px', padding: '2px 8px' }}
        onClick={async () => {
          await copyText(code);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? '已复制' : '复制'}
      </button>
    </div>
  );
}

export function Settings() {
  const tokens = useAsync(() => api.get<TokenRow[]>('/tokens'), []);
  const grants = useAsync(() => api.get<OAuthGrant[]>('/oauth/grants'), []);
  const aiStatus = useAsync(() => api.get<AiStatus>('/ai/status'), []);
  const [name, setName] = useState('');
  const [fresh, setFresh] = useState<{ name: string; token: string } | null>(null);
  const mcpUrl = `${location.origin}/mcp`;
  const tk = fresh?.token ?? '<你的令牌>';

  const create = async () => {
    const r = await api.post<{ id: string; token: string }>('/tokens', { name: name.trim() });
    setFresh({ name: name.trim(), token: r.token });
    setName('');
    tokens.reload();
  };

  return (
    <>
      <h1>设置与连接</h1>
      <div class="panel">
        <h2>DeepSeek 录入与初筛引擎</h2>
        {aiStatus.data ? (
          <div class="row small">
            {aiStatus.data.configured ? <span class="badge ok">已启用</span> : <span class="badge warn">未配置密钥</span>}
            <span>
              模型：<strong class="mono">{aiStatus.data.model}</strong>
            </span>
            <span>
              · 深度思考：开启（最高推理档位 <strong class="mono">{aiStatus.data.reasoning_effort}</strong>）
            </span>
          </div>
        ) : (
          <div class="muted small">检查中…</div>
        )}
        <p class="small muted" style={{ marginBottom: 0 }}>
          用于上传时精准抽取题录（主副标题合并、多作者与单位拆分、期刊归属、DOI 清理）以及一键/批量生成论文全文初筛分拣草稿（标记为 deepseek / draft）。
        </p>
      </div>

      <div class="panel">
        <h2>云端客户端连接（Claude 网页版 / ChatGPT 网页版 · OAuth 2.1）</h2>
        <p class="small muted">
          已内置完整的 <strong>OAuth 2.1 + 动态客户端注册（DCR）+ PKCE</strong>。在 Claude 网页版（claude.ai）或 ChatGPT 网页版（chatgpt.com）添加自定义远程 MCP 连接器时，<strong>无需手动填写令牌或 Client ID</strong>，只需填入下方服务器地址并在弹出的授权页登录你的后台账号即可：
        </p>
        <CodeBlock code={mcpUrl} />
        <ul class="small muted" style={{ margin: '8px 0 14px', paddingLeft: '18px' }}>
          <li>
            <strong>Claude 网页版 / 桌面版</strong>：Settings → Integrations（或 Connectors）→ Add Custom Connector → 名称填{' '}
            <span class="mono">EssayMaster</span>，Remote MCP Server URL 填 <span class="mono">{mcpUrl}</span>（高级 OAuth Client ID/Secret 留空）→ 点击 Connect 登录授权。
          </li>
          <li>
            <strong>ChatGPT 网页版</strong>：Settings → Connectors / Developer Mode → Create MCP Connector → URL 填{' '}
            <span class="mono">{mcpUrl}</span>，Authentication 选 <span class="mono">OAuth</span>（自动发现）→ 登录授权。
          </li>
        </ul>

        <h3>已通过 OAuth 授权的客户端</h3>
        <Loading error={grants.error} loading={grants.loading}>
          <TableScroll>
          <table>
            <thead>
              <tr>
                <th>客户端</th>
                <th>权限范围</th>
                <th>授权时间</th>
                <th>最近使用</th>
                <th>状态</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(grants.data ?? []).map((g) => {
                const expired = !g.revoked_at && g.refresh_expires_at <= new Date().toISOString();
                return (
                  <tr key={g.id}>
                    <td>
                      <strong>{g.client_name}</strong>
                      <div class="small muted mono">{g.client_id.slice(0, 28)}</div>
                    </td>
                    <td class="small mono">{g.scope}</td>
                    <td class="small muted">{fmtTime(g.created_at)}</td>
                    <td class="small muted">{fmtTime(g.last_used_at) || '尚未调用'}</td>
                    <td>
                      {g.revoked_at ? (
                        <span class="badge rejected">已吊销</span>
                      ) : expired ? (
                        <span class="badge warn">已过期</span>
                      ) : (
                        <span class="badge ok">有效</span>
                      )}
                    </td>
                    <td>
                      {!g.revoked_at && (
                        <button
                          class="link"
                          onClick={async () => {
                            if (confirm(`吊销客户端「${g.client_name}」的 OAuth 授权？吊销后该客户端需重新登录授权才能访问。`)) {
                              await api.del(`/oauth/grants/${g.id}`);
                              grants.reload();
                            }
                          }}
                        >
                          吊销
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
              {!(grants.data ?? []).length && (
                <tr>
                  <td colSpan={6} class="muted small">
                    暂无 OAuth 授权记录（从 Claude 或 ChatGPT 网页版首次连接后将显示在此处）。
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          </TableScroll>
        </Loading>
      </div>

      <div class="panel">
        <h2>静态访问令牌（Codex / Antigravity / Claude Code 本地客户端）</h2>
        <p class="small muted">
          本地命令行或 IDE 客户端建议每个工具单独生成一个静态 Bearer 令牌，令牌名称会作为默认的客户端标识写进活动日志（如 codex、antigravity、claude-code），便于溯源与单独吊销。服务器只保存令牌哈希，明文仅在生成时显示一次。
        </p>
        <div class="row">
          <input class="grow" placeholder="令牌名称，如 codex" value={name} onInput={(e) => setName(inputValue(e))} />
          <button class="primary" disabled={!name.trim()} onClick={create}>
            生成令牌
          </button>
        </div>
        {fresh && (
          <div class="notice" style={{ marginTop: '12px' }}>
            <div class="small">
              令牌「{fresh.name}」已生成，<strong>请立即复制保存，此后不再显示</strong>：
            </div>
            <CodeBlock code={fresh.token} />
          </div>
        )}
        <Loading error={tokens.error} loading={tokens.loading}>
          <TableScroll>
          <table style={{ marginTop: '12px' }}>
            <thead>
              <tr>
                <th>名称</th>
                <th>前缀</th>
                <th>创建</th>
                <th>最近使用</th>
                <th>状态</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(tokens.data ?? []).map((t) => (
                <tr key={t.id}>
                  <td>{t.name}</td>
                  <td class="mono">{t.token_prefix}…</td>
                  <td class="small muted">{fmtTime(t.created_at)}</td>
                  <td class="small muted">{fmtTime(t.last_used_at) || '从未'}</td>
                  <td>{t.revoked_at ? <span class="badge rejected">已吊销</span> : <span class="badge ok">有效</span>}</td>
                  <td>
                    {!t.revoked_at && (
                      <button
                        class="link"
                        onClick={async () => {
                          if (confirm(`吊销令牌「${t.name}」？使用它的客户端将立即无法连接。`)) {
                            await api.del(`/tokens/${t.id}`);
                            tokens.reload();
                          }
                        }}
                      >
                        吊销
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </TableScroll>
        </Loading>
      </div>

      <div class="panel">
        <h2>本地客户端配置模板</h2>
        <p class="small">
          MCP 地址：<span class="mono">{mcpUrl}</span>（Streamable HTTP，鉴权头 <span class="mono">Authorization: Bearer &lt;令牌&gt;</span>）
        </p>

        <h3>Codex（~/.codex/config.toml）</h3>
        <CodeBlock
          code={`[mcp_servers.essaymaster]\nurl = "${mcpUrl}"\nbearer_token_env_var = "ESSAYMASTER_TOKEN"\ntool_timeout_sec = 120`}
        />
        <p class="small muted">然后在启动 Codex 的终端里设置环境变量：</p>
        <CodeBlock code={`export ESSAYMASTER_TOKEN="${tk}"`} />

        <h3>Antigravity（~/.gemini/config/mcp_config.json）</h3>
        <CodeBlock
          code={JSON.stringify({ mcpServers: { essaymaster: { serverUrl: mcpUrl, headers: { Authorization: `Bearer ${tk}` } } } }, null, 2)}
        />
        <p class="small muted">也可以在 Antigravity 的 MCP Servers → Add MCP Server → Custom 中填写地址，并添加 Authorization 头。</p>

        <h3>Claude Code（命令行）</h3>
        <CodeBlock code={`claude mcp add --transport http essaymaster ${mcpUrl} --header "Authorization: Bearer ${tk}"`} />

        <h3>其他支持远程 MCP 的客户端（Cursor 等）</h3>
        <CodeBlock code={JSON.stringify({ mcpServers: { essaymaster: { url: mcpUrl, headers: { Authorization: `Bearer ${tk}` } } } }, null, 2)} />

        <h3>日常使用：连接后直接用一句话自然语言指令</h3>
        <p class="small muted">
          协同规程已内置在仓库根目录的 <span class="mono">AGENTS.md</span> 与 MCP 握手说明中（若你在任意空目录启动 Codex，也可把仓库里的{' '}
          <span class="mono">AGENTS.md</span> 复制一份到 <span class="mono">~/.codex/AGENTS.md</span> 作为全局规则）。连接成功后无需输入任何工具名，直接说自然语言即可，AI 会自动拉取内部规范文档执行：
        </p>
        <CodeBlock
          code={`开始精读新上传的论文\n归纳一下《世界经济与政治》的期刊风格档案\n对比《世界经济与政治》和《外交评论》在文献综述写法上的差别\n帮我按《外交评论》的风格写一段关于中等强国战略对冲的文献综述，并附上核查过页码的页下注\n把下面这段初稿去一下 AI 味，对齐《国际政治科学》的语域`}
        />
      </div>
    </>
  );
}
