import { useState } from 'preact/hooks';
import type { TokenRow } from '../api';
import { api } from '../api';
import { copyText, fmtTime, inputValue, Loading, useAsync } from '../components/ui';

function CodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div style={{ position: 'relative' }}>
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
        <h2>MCP 访问令牌</h2>
        <p class="small muted">
          每个 AI 客户端建议单独生成一个令牌，令牌名称会作为默认的客户端标识写进活动日志（如 codex、antigravity、claude-code），便于溯源与单独吊销。服务器只保存令牌哈希，明文仅在生成时显示一次。
        </p>
        <div class="row">
          <input placeholder="令牌名称，如 codex" value={name} onInput={(e) => setName(inputValue(e))} />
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
        </Loading>
      </div>

      <div class="panel">
        <h2>连接配置</h2>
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

        <div class="notice small" style={{ marginTop: '14px' }}>
          Claude 网页版 / ChatGPT 网页版的“自定义连接器”需要 OAuth 授权，计划在第二阶段（P2）提供；届时授权页就是本后台的账号密码登录。
        </div>

        <h3>第一次使用时对 AI 说</h3>
        <CodeBlock
          code={
            '请连接 essaymaster MCP，先调用 get_reading_guide("overview") 阅读工作总则，然后 start_session，' +
            '看看库里有哪些论文处于“文本就绪”状态，我们从中挑 2–3 篇开始分拣。分拣前先读 get_reading_guide("triage")。'
          }
        />
      </div>
    </>
  );
}
