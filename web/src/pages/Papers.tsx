import { useState } from 'preact/hooks';
import type { Journal, Paper, Term } from '../api';
import { api, qs } from '../api';
import { fmtTime, inputValue, Loading, navigate, StatusBadge, useAsync } from '../components/ui';
import { FACET_LABELS, PAPER_STATUSES, PAPER_STATUS_LABELS } from '../../../src/shared/constants';

const PAGE_SIZE = 50;

export function Papers({ query }: { query: URLSearchParams }) {
  const f = {
    journal_id: query.get('journal_id') ?? '',
    status: query.get('status') ?? '',
    term_id: query.get('term_id') ?? '',
    q: query.get('q') ?? '',
    offset: Number(query.get('offset') ?? 0),
  };
  const [q, setQ] = useState(f.q);
  const journals = useAsync(() => api.get<Journal[]>('/journals'), []);
  const terms = useAsync(() => api.get<Term[]>('/taxonomy'), []);
  const list = useAsync(
    () => api.get<{ total: number; items: Paper[] }>(`/papers${qs({ ...f, limit: PAGE_SIZE })}`),
    [f.journal_id, f.status, f.term_id, f.q, f.offset],
  );

  const setFilter = (patch: Partial<typeof f>) => {
    const next = { ...f, offset: 0, ...patch };
    navigate(`/papers${qs(next)}`);
  };

  const usedTerms = (terms.data ?? []).filter((t) => (t.usage_count ?? 0) > 0);

  return (
    <>
      <div class="row between">
        <h1>论文库</h1>
        <a href="#/upload">
          <button class="primary">上传论文</button>
        </a>
      </div>
      <div class="panel row">
        <select value={f.journal_id} onChange={(e) => setFilter({ journal_id: inputValue(e) })}>
          <option value="">全部期刊</option>
          {(journals.data ?? []).map((j) => (
            <option key={j.id} value={j.id}>
              {j.name_zh}
              {j.paper_count ? `（${j.paper_count}）` : ''}
            </option>
          ))}
        </select>
        <select value={f.status} onChange={(e) => setFilter({ status: inputValue(e) })}>
          <option value="">全部状态</option>
          {PAPER_STATUSES.map((s) => (
            <option key={s} value={s}>
              {PAPER_STATUS_LABELS[s]}
            </option>
          ))}
        </select>
        <select value={f.term_id} onChange={(e) => setFilter({ term_id: inputValue(e) })}>
          <option value="">全部标签</option>
          {usedTerms.map((t) => (
            <option key={t.id} value={t.id}>
              {FACET_LABELS[t.facet as keyof typeof FACET_LABELS]}：{t.name}（{t.usage_count}）
            </option>
          ))}
        </select>
        <form
          class="row"
          onSubmit={(e) => {
            e.preventDefault();
            setFilter({ q });
          }}
        >
          <input placeholder="标题 / 作者 / 关键词 / 摘要" value={q} onInput={(e) => setQ(inputValue(e))} style={{ width: '240px' }} />
          <button type="submit">筛选</button>
        </form>
      </div>
      <div class="panel">
        <Loading error={list.error} loading={list.loading}>
          {list.data && (
            <>
              <div class="muted small" style={{ marginBottom: '8px' }}>
                共 {list.data.total} 篇
              </div>
              <table>
                <thead>
                  <tr>
                    <th>标题</th>
                    <th>作者</th>
                    <th>期刊</th>
                    <th>年/期</th>
                    <th>页数</th>
                    <th>状态</th>
                    <th>入库</th>
                  </tr>
                </thead>
                <tbody>
                  {list.data.items.map((p) => (
                    <tr key={p.id} class="clickable" onClick={() => navigate(`/papers/${p.id}`)}>
                      <td>
                        {p.title}
                        {p.subtitle && <span class="muted">——{p.subtitle}</span>}
                      </td>
                      <td class="small">{p.authors.map((a) => a.name).join('、')}</td>
                      <td class="small">{p.journal_name ?? <span class="error">未归属</span>}</td>
                      <td class="small">
                        {p.pub_year ?? ''}
                        {p.issue ? `/${p.issue}` : ''}
                      </td>
                      <td class="small">{p.page_count}</td>
                      <td>
                        <StatusBadge status={p.status} />
                      </td>
                      <td class="small muted">{fmtTime(p.created_at).slice(0, 10)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {list.data.total > PAGE_SIZE && (
                <div class="row" style={{ marginTop: '10px' }}>
                  <button disabled={f.offset === 0} onClick={() => navigate(`/papers${qs({ ...f, offset: Math.max(0, f.offset - PAGE_SIZE) })}`)}>
                    上一页
                  </button>
                  <span class="muted small">
                    {f.offset + 1}–{Math.min(f.offset + PAGE_SIZE, list.data.total)}
                  </span>
                  <button
                    disabled={f.offset + PAGE_SIZE >= list.data.total}
                    onClick={() => navigate(`/papers${qs({ ...f, offset: f.offset + PAGE_SIZE })}`)}
                  >
                    下一页
                  </button>
                </div>
              )}
            </>
          )}
        </Loading>
      </div>
    </>
  );
}
