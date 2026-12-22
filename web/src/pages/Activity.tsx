import { Fragment } from 'preact';
import { useState } from 'preact/hooks';
import type { Activity as Act, Session } from '../api';
import { api, qs } from '../api';
import { fmtTime, inputValue, Loading, TableScroll, useAsync } from '../components/ui';

const ENTITY_LINK = (a: Act) => {
  if (!a.entity_id) return null;
  if (a.entity_type === 'paper' || a.entity_type === 'paper_analysis') return `#/papers/${a.entity_id}`;
  if (a.entity_type === 'paper_tag') return `#/papers/${a.entity_id.split(':')[0]}`;
  return null;
};

export function Activity() {
  const [tab, setTab] = useState<'log' | 'sessions'>('log');
  const [client, setClient] = useState('');
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const log = useAsync(() => api.get<Act[]>(`/activity${qs({ client, limit: 100, offset })}`), [client, offset]);
  const sessions = useAsync(() => api.get<Session[]>('/sessions'), []);

  return (
    <>
      <h1>活动日志</h1>
      <div class="tabs">
        <button class={tab === 'log' ? 'active' : ''} onClick={() => setTab('log')}>
          变更记录
        </button>
        <button class={tab === 'sessions' ? 'active' : ''} onClick={() => setTab('sessions')}>
          阅读会话
        </button>
      </div>
      {tab === 'log' && (
        <div class="panel">
          <div class="row" style={{ marginBottom: '10px' }}>
            <input placeholder="按客户端筛选，如 codex / web" value={client} onChange={(e) => (setClient(inputValue(e)), setOffset(0))} />
            <span class="spacer" />
            <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 100))}>
              较新
            </button>
            <button disabled={(log.data?.length ?? 0) < 100} onClick={() => setOffset(offset + 100)}>
              较早
            </button>
          </div>
          <Loading error={log.error} loading={log.loading}>
            <TableScroll>
            <table>
              <thead>
                <tr>
                  <th>时间</th>
                  <th>来源</th>
                  <th>动作</th>
                  <th>对象</th>
                  <th>摘要</th>
                </tr>
              </thead>
              <tbody>
                {(log.data ?? []).map((a) => {
                  const link = ENTITY_LINK(a);
                  return (
                    <Fragment key={a.id}>
                      <tr class={a.diff ? 'clickable' : ''} onClick={() => a.diff && setOpen(open === a.id ? null : a.id)}>
                        <td class="small muted" style={{ whiteSpace: 'nowrap' }}>
                          {fmtTime(a.ts)}
                        </td>
                        <td class="small">
                          <span class={`badge wrap ${a.actor}`}>{a.client ?? a.actor}</span>
                          {a.model && <div class="muted">{a.model}</div>}
                        </td>
                        <td class="small">{a.action}</td>
                        <td class="small">{link ? <a href={link}>{a.entity_type}</a> : a.entity_type}</td>
                        <td class="small">
                          {a.summary}
                          {a.diff && <span class="muted"> {open === a.id ? '▾' : '▸'} 详情</span>}
                        </td>
                      </tr>
                      {open === a.id && a.diff && (
                        <tr>
                          <td colSpan={5}>
                            <pre class="code">{(() => {
                              try {
                                return JSON.stringify(JSON.parse(a.diff), null, 2);
                              } catch {
                                return a.diff;
                              }
                            })()}</pre>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
            </TableScroll>
          </Loading>
        </div>
      )}
      {tab === 'sessions' && (
        <Loading error={sessions.error} loading={sessions.loading}>
          {(sessions.data ?? []).map((s) => (
            <div class="panel" key={s.id}>
              <div class="row small">
                <span class="badge wrap ai">{s.client ?? 'AI'}</span>
                {s.model && <span class="muted">{s.model}</span>}
                <span class="muted">
                  {fmtTime(s.started_at)} → {s.ended_at ? fmtTime(s.ended_at) : '进行中'}
                </span>
                <span class="muted">· {s.paper_ids.length} 篇论文</span>
              </div>
              {s.goal && (
                <div>
                  <strong>目标：</strong>
                  {s.goal}
                </div>
              )}
              {s.summary && (
                <div style={{ whiteSpace: 'pre-wrap' }}>
                  <strong>总结：</strong>
                  {s.summary}
                </div>
              )}
              {s.decisions && (
                <div style={{ whiteSpace: 'pre-wrap' }}>
                  <strong>决定：</strong>
                  {s.decisions}
                </div>
              )}
              {s.open_questions && (
                <div style={{ whiteSpace: 'pre-wrap' }}>
                  <strong>遗留问题：</strong>
                  {s.open_questions}
                </div>
              )}
              {s.paper_ids.length > 0 && (
                <div class="row small">
                  {s.paper_ids.map((pid) => (
                    <a key={pid} href={`#/papers/${pid}`} class="mono">
                      {pid.slice(-8)}
                    </a>
                  ))}
                </div>
              )}
            </div>
          ))}
          {!(sessions.data ?? []).length && <div class="panel muted">暂无阅读会话。</div>}
        </Loading>
      )}
    </>
  );
}
