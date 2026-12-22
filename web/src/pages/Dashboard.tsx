import { api } from '../api';
import { fmtTime, Loading, StatusBadge, useAsync } from '../components/ui';
import { FACET_LABELS, PAPER_STATUSES, PAPER_STATUS_LABELS, TIER_LABELS } from '../../../src/shared/constants';

interface Overview {
  totals: {
    proposed_terms?: number;
    draft_analyses?: number;
    draft_tags?: number;
    total_theory_models?: number;
    draft_theory_models?: number;
    total_style_cards?: number;
    draft_style_cards?: number;
    total_journal_profiles?: number;
    draft_journal_profiles?: number;
    papers_without_journal?: number;
    total_papers?: number;
    total_pages?: number;
    low_quality_pages?: number;
  };
  by_status: Record<string, number>;
  by_journal: { id: string; journal: string; tier: string; n: number }[];
  by_tier: { tier: string; n: number }[];
  top_tags: { facet: string; name: string; n: number }[];
  recent_papers: { id: string; title: string; journal: string | null; pub_year: number | null; status: string; created_at: string }[];
  recent_activity: { ts: string; actor: string; client: string | null; action: string; entity_type: string; entity_id: string | null; summary: string | null }[];
}

const STATUS_COLORS: Record<string, string> = {
  uploaded: '#9a948c',
  text_ready: '#c58a1a',
  triaged: '#3c6fc4',
  theory_done: '#2a56a0',
  style_done: '#5b3a96',
  reviewed: '#1d7a46',
};

export function Dashboard() {
  const { data, error, loading } = useAsync(() => api.get<Overview>('/overview'), []);
  const t = data?.totals ?? {};
  const total = Object.values(data?.by_status ?? {}).reduce((s, v) => s + v, 0);
  const pendingDrafts =
    (t.draft_analyses ?? 0) +
    (t.draft_tags ?? 0) +
    (t.draft_theory_models ?? 0) +
    (t.draft_style_cards ?? 0) +
    (t.draft_journal_profiles ?? 0);

  return (
    <Loading error={error} loading={loading}>
      {data && (
        <>
          <h1>总览</h1>
          <div class="grid cols-4" style={{ marginBottom: '16px' }}>
            <div class="stat">
              <div class="n">{t.total_papers ?? 0}</div>
              <div class="l">论文（共 {t.total_pages ?? 0} 页）</div>
            </div>
            <div class="stat">
              <div class="n">
                {t.total_theory_models ?? 0} <span class="muted" style={{ fontSize: '15px', fontWeight: 400 }}>/</span>{' '}
                {t.total_style_cards ?? 0}
              </div>
              <div class="l">理论模型 / 去事实化文法卡（期刊档案 {t.total_journal_profiles ?? 0}）</div>
            </div>
            <a class={`stat ${pendingDrafts > 0 ? 'alert' : ''}`} href="#/papers">
              <div class="n">{pendingDrafts}</div>
              <div class="l">
                待审草稿（分拣 {t.draft_analyses ?? 0} · 理论 {t.draft_theory_models ?? 0} · 卡片 {t.draft_style_cards ?? 0} · 档案 {t.draft_journal_profiles ?? 0}）
              </div>
            </a>
            <a class={`stat ${(t.proposed_terms ?? 0) > 0 ? 'alert' : ''}`} href="#/taxonomy">
              <div class="n">{t.proposed_terms ?? 0}</div>
              <div class="l">AI 提议的新词条</div>
            </a>
          </div>
          {((t.papers_without_journal ?? 0) > 0 || (t.low_quality_pages ?? 0) > 0) && (
            <div class="notice small">
              {(t.papers_without_journal ?? 0) > 0 && <span>有 {t.papers_without_journal} 篇论文尚未归属期刊。</span>}{' '}
              {(t.low_quality_pages ?? 0) > 0 && <span>有 {t.low_quality_pages} 页文本质量存疑（乱码/OCR 低置信/空白）。</span>}
            </div>
          )}

          <div class="panel">
            <h2>处理进度</h2>
            {total > 0 ? (
              <div class="pipeline">
                {PAPER_STATUSES.filter((s) => (data.by_status[s] ?? 0) > 0).map((s) => (
                  <div
                    key={s}
                    style={{ width: `${((data.by_status[s] ?? 0) / total) * 100}%`, background: STATUS_COLORS[s] }}
                    title={`${PAPER_STATUS_LABELS[s]} ${data.by_status[s]}`}
                  >
                    {PAPER_STATUS_LABELS[s]} {data.by_status[s]}
                  </div>
                ))}
              </div>
            ) : (
              <div class="muted">
                还没有论文，先去 <a href="#/upload">上传论文</a>。
              </div>
            )}
          </div>

          <div class="grid cols-2">
            <div class="panel">
              <h2>按期刊</h2>
              {data.by_journal.length ? (
                <div class="table-scroll">
                <table>
                  <tbody>
                    {data.by_journal.map((j) => (
                      <tr key={j.id}>
                        <td>
                          <a href={`#/papers?journal_id=${j.id}`}>{j.journal}</a>
                        </td>
                        <td class="muted small">{TIER_LABELS[j.tier as keyof typeof TIER_LABELS] ?? j.tier}</td>
                        <td style={{ textAlign: 'right' }}>{j.n}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                </div>
              ) : (
                <div class="muted">暂无</div>
              )}
            </div>
            <div class="panel">
              <h2>常用标签</h2>
              {data.top_tags.length ? (
                <div class="row">
                  {data.top_tags.map((tg) => (
                    <span class="badge wrap" key={`${tg.facet}-${tg.name}`} title={FACET_LABELS[tg.facet as keyof typeof FACET_LABELS]}>
                      {tg.name} · {tg.n}
                    </span>
                  ))}
                </div>
              ) : (
                <div class="muted">暂无</div>
              )}
            </div>
            <div class="panel">
              <h2>最近入库</h2>
              <ul class="list-plain">
                {data.recent_papers.map((p) => (
                  <li key={p.id}>
                    <a href={`#/papers/${p.id}`}>{p.title}</a>{' '}
                    <span class="muted small">
                      {p.journal ?? '未归属期刊'} {p.pub_year ?? ''}
                    </span>{' '}
                    <StatusBadge status={p.status} />
                  </li>
                ))}
                {!data.recent_papers.length && <li class="muted">暂无</li>}
              </ul>
            </div>
            <div class="panel">
              <div class="row between">
                <h2>最近活动</h2>
                <a href="#/activity" class="small">
                  全部
                </a>
              </div>
              <ul class="list-plain small">
                {data.recent_activity.map((a, i) => (
                  <li key={i}>
                    <span class="muted">{fmtTime(a.ts)}</span> <span class={`badge wrap ${a.actor}`}>{a.client ?? a.actor}</span> {a.action}{' '}
                    {a.entity_type} <span class="muted">{a.summary?.slice(0, 60)}</span>
                  </li>
                ))}
                {!data.recent_activity.length && <li class="muted">暂无</li>}
              </ul>
            </div>
          </div>
        </>
      )}
    </Loading>
  );
}
