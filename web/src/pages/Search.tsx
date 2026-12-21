import { useState } from 'preact/hooks';
import type { Journal } from '../api';
import { api, qs } from '../api';
import { inputValue, Loading, navigate, Snippet, useAsync } from '../components/ui';

interface Hit {
  paper_id: string;
  title: string;
  journal: string | null;
  pub_year: number | null;
  pdf_page: number;
  printed_page: string | null;
  snippet: string;
}

export function Search({ query }: { query: URLSearchParams }) {
  const q0 = query.get('q') ?? '';
  const j0 = query.get('journal_id') ?? '';
  const [q, setQ] = useState(q0);
  const [jid, setJid] = useState(j0);
  const journals = useAsync(() => api.get<Journal[]>('/journals'), []);
  const res = useAsync(
    () => (q0 ? api.get<{ mode: string; hits: Hit[] }>(`/search${qs({ q: q0, journal_id: j0, limit: 60 })}`) : Promise.resolve(null)),
    [q0, j0],
  );

  return (
    <>
      <h1>全文检索</h1>
      <form
        class="panel row"
        onSubmit={(e) => {
          e.preventDefault();
          navigate(`/search${qs({ q, journal_id: jid })}`);
        }}
      >
        <input style={{ flex: 1, minWidth: '240px' }} placeholder="检索词（空格分隔，AND）；每个词 ≥3 字时使用全文索引" value={q} onInput={(e) => setQ(inputValue(e))} />
        <select value={jid} onChange={(e) => setJid(inputValue(e))}>
          <option value="">全部期刊</option>
          {(journals.data ?? [])
            .filter((j) => j.paper_count)
            .map((j) => (
              <option key={j.id} value={j.id}>
                {j.name_zh}
              </option>
            ))}
        </select>
        <button class="primary" type="submit">
          检索
        </button>
      </form>
      <Loading error={res.error} loading={res.loading}>
        {res.data && (
          <div class="panel">
            <div class="muted small" style={{ marginBottom: '8px' }}>
              {res.data.hits.length} 条命中（{res.data.mode === 'fts' ? '全文索引' : '逐页扫描'}）
            </div>
            {res.data.hits.map((h, i) => (
              <div key={i} style={{ marginBottom: '12px' }}>
                <div>
                  <a href={`#/papers/${h.paper_id}?tab=pages&page=${h.pdf_page}`}>{h.title}</a>{' '}
                  <span class="muted small">
                    {h.journal ?? ''} {h.pub_year ?? ''} · 第 {h.printed_page ?? '?'} 页（PDF 第 {h.pdf_page} 页）
                  </span>
                </div>
                <Snippet text={h.snippet} />
              </div>
            ))}
          </div>
        )}
      </Loading>
    </>
  );
}
