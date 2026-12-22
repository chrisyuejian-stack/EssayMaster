import { useState } from 'preact/hooks';
import { api, qs, type WritingProjectListItem } from '../api';
import { fmtTime, Loading, navigate, TableScroll, useAsync } from '../components/ui';

const PROJECT_STATUS_LABELS: Record<string, string> = {
  active: '进行中',
  paused: '已暂停',
  done: '已完稿',
  archived: '已归档',
};

export function Projects() {
  const [status, setStatus] = useState<string>('');
  const { data, error, loading } = useAsync(
    () => api.get<WritingProjectListItem[]>(`/projects${qs({ status: status || undefined })}`),
    [status],
  );

  return (
    <div>
      <div class="row between" style={{ marginBottom: '12px' }}>
        <h1 style={{ margin: 0 }}>写作项目（论文产线 S0–S8）</h1>
      </div>

      <div class="notice small">
        立项、文献版图、选题、论证、结构、分节起草与模拟审稿均可在 MCP 客户端（Claude / Codex / Antigravity）中用日常自然语言推进（如
        <span class="mono">“我想写一篇关于……投《世界经济与政治》”</span> / <span class="mono">“继续写那篇……”</span>）。本页用于审阅阶段产物、上传大型外部数据/档案附件、编辑中英文题要并一键下载{' '}
        <strong>Word (.docx)</strong> 与 <strong>Markdown (.md)</strong> 成稿。
      </div>

      <div class="tabs">
        {(
          [
            ['', '全部'],
            ['active', '进行中'],
            ['paused', '已暂停'],
            ['done', '已完稿'],
            ['archived', '已归档'],
          ] as const
        ).map(([val, label]) => (
          <button key={val} class={status === val ? 'active' : ''} onClick={() => setStatus(val)}>
            {label}
          </button>
        ))}
      </div>

      <div class="panel">
        <Loading error={error} loading={loading}>
          {data && data.length > 0 ? (
            <TableScroll>
              <table>
                <thead>
                  <tr>
                    <th>项目标题 / 选题方向</th>
                    <th>目标期刊</th>
                    <th>当前阶段</th>
                    <th>状态</th>
                    <th>待审草稿</th>
                    <th>最近更新</th>
                  </tr>
                </thead>
                <tbody>
                  {data.map((p) => (
                    <tr key={p.id} class="clickable" onClick={() => navigate(`/projects/${p.id}`)}>
                      <td>
                        <div style={{ fontWeight: 600 }}>{p.title}</div>
                        {p.direction !== p.title && (
                          <div class="muted small" style={{ marginTop: '2px' }}>
                            {p.direction.slice(0, 90)}
                            {p.direction.length > 90 ? '…' : ''}
                          </div>
                        )}
                      </td>
                      <td>
                        {p.target_journals.map((j, i) => (
                          <span key={i} class="badge wrap" style={{ marginRight: '4px', marginBottom: '2px' }}>
                            《{j}》{i === 0 ? ' · 主投' : ''}
                          </span>
                        ))}
                      </td>
                      <td>
                        <span class="badge triaged">{p.stage_label}</span>
                      </td>
                      <td>
                        <span class={`badge ${p.status === 'active' || p.status === 'done' ? 'ok' : ''}`}>
                          {PROJECT_STATUS_LABELS[p.status] ?? p.status}
                        </span>
                      </td>
                      <td>
                        {p.pending_review_count > 0 ? (
                          <span class="badge draft">{p.pending_review_count} 项待审</span>
                        ) : (
                          <span class="muted small">无</span>
                        )}
                      </td>
                      <td class="muted small">{fmtTime(p.updated_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          ) : (
            <div class="muted">当前筛选下暂无写作项目。可在 MCP 客户端输入“我想写一篇关于……投《某刊》”新建项目。</div>
          )}
        </Loading>
      </div>
    </div>
  );
}
