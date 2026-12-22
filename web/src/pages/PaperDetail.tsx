import { useEffect, useState } from 'preact/hooks';
import type {
  AiStatus,
  Analysis,
  CompetingExplanation,
  EmpiricalCase,
  IndependentVar,
  Journal,
  MechanismStep,
  Note,
  PageRow,
  Paper,
  PaperTag,
  StyleCard,
  Term,
  TheoryModel,
} from '../api';
import { api, ApiError } from '../api';
import { copyText, fmtSize, fmtTime, inputValue, Loading, navigate, ReviewBadge, StatusBadge, TableScroll, useAsync } from '../components/ui';
import { reextractAndRepairPaper, summarizeReextract } from '../lib/reprocess';
import {
  FACET_LABELS,
  GROUP_LABELS,
  JOURNAL_TIERS,
  NOTE_KIND_LABELS,
  NOTE_KINDS,
  PAPER_STATUSES,
  PAPER_STATUS_LABELS,
  REVIEW_LABELS,
  REVIEW_STATUSES,
  SECTION_LABELS,
  SECTION_TYPES,
  TIER_LABELS,
} from '../../../src/shared/constants';

interface Dossier {
  paper: Paper;
  analysis: Analysis | null;
  theory_models: TheoryModel[];
  style_cards: StyleCard[];
  tags: PaperTag[];
  notes: Note[];
  page_quality: { text_source: string; quality: string; n: number; pages: string }[];
}

const TABS = [
  ['overview', '分拣与标签'],
  ['theory', '理论模型'],
  ['style', '文法卡片'],
  ['pages', '原文'],
  ['bib', '题录'],
  ['notes', '笔记'],
  ['admin', '管理'],
] as const;
type Tab = (typeof TABS)[number][0];

export function PaperDetail({ id, query }: { id: string; query: URLSearchParams }) {
  const tab = (query.get('tab') as Tab) || 'overview';
  const d = useAsync(() => api.get<Dossier>(`/papers/${id}`), [id]);
  const setTab = (t: Tab, extra = '') => navigate(`/papers/${id}?tab=${t}${extra}`);

  return (
    <Loading error={d.error} loading={d.loading}>
      {d.data && (
        <>
          <div class="muted small">
            <a href="#/papers">论文库</a> / {d.data.paper.journal_name ?? '未归属期刊'}
          </div>
          <h1 style={{ marginBottom: '4px' }}>
            {d.data.paper.title}
            {d.data.paper.subtitle && (
              <span class="muted" style={{ fontWeight: 400 }}>
                ——{d.data.paper.subtitle}
              </span>
            )}
          </h1>
          <div class="row small" style={{ marginBottom: '14px' }}>
            <StatusBadge status={d.data.paper.status} />
            <span>{d.data.paper.authors.map((a) => a.name).join('、')}</span>
            <span class="muted">
              {d.data.paper.journal_name ? `《${d.data.paper.journal_name}》` : ''}
              {d.data.paper.pub_year ?? ''}
              {d.data.paper.issue ? `年第 ${d.data.paper.issue} 期` : ''}
              {d.data.paper.page_start ? `，第 ${d.data.paper.page_start}–${d.data.paper.page_end ?? ''} 页` : ''}
            </span>
            <span class="muted">· {d.data.paper.page_count} 页</span>
            {d.data.paper.r2_key && (
              <a href={`/api/papers/${id}/pdf`} target="_blank" rel="noreferrer">
                打开 PDF
              </a>
            )}
            <span class="spacer" />
            {d.data.paper.status !== 'reviewed' &&
              (d.data.analysis || d.data.theory_models.length > 0 || d.data.style_cards.length > 0) && (
                <button
                  onClick={async () => {
                    await api.patch(`/papers/${id}`, { status: 'reviewed' });
                    d.reload();
                  }}
                  title="将该篇论文整体标记为已审核定稿"
                >
                  标记全篇已审核
                </button>
              )}
          </div>
          <div class="tabs">
            {TABS.map(([k, label]) => {
              const count =
                k === 'theory'
                  ? d.data!.theory_models.length
                  : k === 'style'
                    ? d.data!.style_cards.length
                    : k === 'notes'
                      ? d.data!.notes.length
                      : 0;
              return (
                <button key={k} class={tab === k ? 'active' : ''} onClick={() => setTab(k)}>
                  {label}
                  {count > 0 ? `（${count}）` : ''}
                </button>
              );
            })}
          </div>
          {tab === 'overview' && <OverviewTab id={id} data={d.data} reload={d.reload} onGoto={(p) => setTab('pages', `&page=${p}`)} />}
          {tab === 'theory' && (
            <TheoryTab
              paper={d.data.paper}
              models={d.data.theory_models}
              reload={d.reload}
              onGoto={(p) => setTab('pages', `&page=${p}`)}
            />
          )}
          {tab === 'style' && (
            <StyleCardsTab
              paper={d.data.paper}
              cards={d.data.style_cards}
              reload={d.reload}
              onGoto={(p) => setTab('pages', `&page=${p}`)}
            />
          )}
          {tab === 'pages' && (
            <PagesTab
              key={query.get('page') ?? '1'}
              paper={d.data.paper}
              quality={d.data.page_quality}
              initial={Number(query.get('page') ?? 1)}
              reloadDossier={d.reload}
            />
          )}
          {tab === 'bib' && <BibTab key={d.data.paper.id} paper={d.data.paper} reload={d.reload} />}
          {tab === 'notes' && <NotesTab id={id} notes={d.data.notes} reload={d.reload} />}
          {tab === 'admin' && <AdminTab paper={d.data.paper} reload={d.reload} />}
        </>
      )}
    </Loading>
  );
}

// ---------------------------------------------------------------------------
// Tab 1：分拣与标签
// ---------------------------------------------------------------------------

function OverviewTab({ id, data, reload, onGoto }: { id: string; data: Dossier; reload: () => void; onGoto: (p: number) => void }) {
  const a = data.analysis;
  const aiStatus = useAsync(() => api.get<AiStatus>('/ai/status'), []);
  const [triaging, setTriaging] = useState(false);
  const [triageErr, setTriageErr] = useState<string | null>(null);
  const [journalNote, setJournalNote] = useState<string | null>(null);

  const review = async (status: string) => {
    await api.post(`/papers/${id}/review`, { status });
    reload();
  };

  const runDeepSeekTriage = async () => {
    if (a?.review_status === 'approved' && !confirm('当前分拣结果已人工认可，确定让 DeepSeek 重新生成草稿覆盖吗？')) return;
    setTriaging(true);
    setTriageErr(null);
    setJournalNote(null);
    try {
      const r = await api.post<{ journal_created?: boolean; journal_name?: string | null }>(`/papers/${id}/ai-triage`, {
        overwrite_approved: a?.review_status === 'approved',
      });
      if (r.journal_created && r.journal_name) {
        setJournalNote(`已自动将新期刊「${r.journal_name}」录入期刊库。`);
      }
      reload();
    } catch (e) {
      setTriageErr(e instanceof ApiError ? (e.body.error ?? e.message) : String(e));
    } finally {
      setTriaging(false);
    }
  };

  return (
    <div class="grid cols-2">
      <div class="panel">
        <div class="row between" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <h2>分拣分析</h2>
          <div class="row small">
            {a && (
              <>
                <ReviewBadge status={a.review_status} />
                <span class={`badge wrap ${a.created_by}`}>
                  {a.created_by === 'ai' ? `${a.client ?? 'AI'}${a.model ? ` · ${a.model}` : ''}` : '用户'}
                </span>
              </>
            )}
            {aiStatus.data?.configured && (
              <button class={!a ? 'primary' : ''} disabled={triaging} onClick={runDeepSeekTriage}>
                {triaging ? 'DeepSeek 深度推理分拣中…' : a ? 'DeepSeek 重新分拣' : 'DeepSeek 深度分拣'}
              </button>
            )}
          </div>
        </div>
        {triageErr && (
          <div class="error small" style={{ marginBottom: '8px' }}>
            {triageErr}
          </div>
        )}
        {journalNote && (
          <div class="notice small" style={{ marginBottom: '8px' }}>
            {journalNote}
          </div>
        )}
        {triaging && (
          <div class="notice small" style={{ marginBottom: '8px' }}>
            正在调用 <strong>{aiStatus.data?.model ?? 'deepseek-v4-pro'}</strong>（thinking · max 最高推理档位）通读全文与页下注，约需 30–90 秒…
          </div>
        )}
        {!a ? (
          <div class="muted">
            尚未分拣。{aiStatus.data?.configured ? '可点击右上角「DeepSeek 深度分拣」一键生成草稿，或' : ''}在 AI 客户端中调用 get_reading_guide("triage") 协同处理。
          </div>
        ) : (
          <>
            <div class="kv">
              <div>研究问题</div>
              <div>{a.core_question ?? '—'}</div>
              <div>核心论点</div>
              <div>{a.core_argument ?? '—'}</div>
              <div>研究设计</div>
              <div>{a.research_design ?? '—'}</div>
              <div>贡献</div>
              <div>
                {a.contributions.length ? (
                  <ol style={{ margin: 0, paddingLeft: '18px' }}>
                    {a.contributions.map((c, i) => (
                      <li key={i}>{c}</li>
                    ))}
                  </ol>
                ) : (
                  '—'
                )}
              </div>
              <div>局限</div>
              <div>{a.limitations ?? '—'}</div>
            </div>
            <h3 style={{ marginTop: '14px' }}>章节大纲</h3>
            <TableScroll>
              <table>
                <tbody>
                  {a.section_outline.map((s, i) => (
                    <tr key={i}>
                      <td>{s.heading}</td>
                      <td class="small muted">{s.section_type ? SECTION_LABELS[s.section_type as keyof typeof SECTION_LABELS] : ''}</td>
                      <td class="small">
                        <button class="link" onClick={() => onGoto(s.pdf_page_start)}>
                          PDF {s.pdf_page_start}–{s.pdf_page_end}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
            <div class="row" style={{ marginTop: '12px' }}>
              <button class="primary" disabled={a.review_status === 'approved'} onClick={() => review('approved')}>
                认可
              </button>
              <button class="danger" disabled={a.review_status === 'rejected'} onClick={() => review('rejected')}>
                驳回
              </button>
              {a.review_status !== 'draft' && <button onClick={() => review('draft')}>退回草稿</button>}
              <span class="muted small">更新于 {fmtTime(a.updated_at)}</span>
            </div>
            <div class="small muted" style={{ marginTop: '6px' }}>
              驳回时建议在「笔记」里写明理由，AI 下次处理时会读到。
            </div>
          </>
        )}
      </div>
      <TagsPanel id={id} tags={data.tags} reload={reload} />
    </div>
  );
}

function TagsPanel({ id, tags, reload }: { id: string; tags: PaperTag[]; reload: () => void }) {
  const terms = useAsync(() => api.get<Term[]>('/taxonomy'), []);
  const [sel, setSel] = useState('');
  const add = async () => {
    if (!sel) return;
    await api.post(`/papers/${id}/tags`, { term_ids: [sel] });
    setSel('');
    reload();
  };
  const act = async (termId: string, op: 'approved' | 'rejected' | 'delete') => {
    if (op === 'delete') await api.del(`/papers/${id}/tags/${termId}`);
    else await api.post(`/papers/${id}/tags/${termId}/review`, { status: op });
    reload();
  };
  const active = (terms.data ?? []).filter((t) => t.status === 'active' && !tags.some((x) => x.term_id === t.id));
  const byFacet = active.reduce<Record<string, Term[]>>((m, t) => ((m[t.facet] ??= []).push(t), m), {});
  return (
    <div class="panel">
      <h2>标签</h2>
      <TableScroll>
        <table>
          <tbody>
            {tags.map((t) => (
              <tr key={t.term_id}>
                <td class="small muted">{FACET_LABELS[t.facet as keyof typeof FACET_LABELS]}</td>
                <td>{t.name}</td>
                <td>
                  <span class={`badge ${t.source}`}>{t.source === 'ai' ? 'AI' : '用户'}</span> <ReviewBadge status={t.review_status} />
                </td>
                <td class="row" style={{ justifyContent: 'flex-end' }}>
                  {t.review_status !== 'approved' && (
                    <button class="link" onClick={() => act(t.term_id, 'approved')}>
                      认可
                    </button>
                  )}
                  {t.review_status !== 'rejected' && (
                    <button class="link" onClick={() => act(t.term_id, 'rejected')}>
                      驳回
                    </button>
                  )}
                  <button class="link" onClick={() => act(t.term_id, 'delete')}>
                    删除
                  </button>
                </td>
              </tr>
            ))}
            {!tags.length && (
              <tr>
                <td class="muted">暂无标签</td>
              </tr>
            )}
          </tbody>
        </table>
      </TableScroll>
      <div class="row" style={{ marginTop: '10px' }}>
        <select value={sel} onChange={(e) => setSel(inputValue(e))} style={{ flex: 1 }}>
          <option value="">添加标签…</option>
          {Object.entries(byFacet).map(([facet, ts]) => (
            <optgroup key={facet} label={FACET_LABELS[facet as keyof typeof FACET_LABELS]}>
              {ts.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        <button onClick={add} disabled={!sel}>
          添加
        </button>
      </div>
      {tags.some((t) => t.review_status === 'draft') && (
        <button
          style={{ marginTop: '8px' }}
          onClick={async () => {
            for (const t of tags.filter((x) => x.review_status === 'draft')) {
              await api.post(`/papers/${id}/tags/${t.term_id}/review`, { status: 'approved' });
            }
            reload();
          }}
        >
          全部认可
        </button>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab 2：理论与因果机制模型（P2）
// ---------------------------------------------------------------------------

function PageLinks({ pages, onGoto }: { pages?: number[]; onGoto: (p: number) => void }) {
  if (!pages || !pages.length) return null;
  return (
    <span class="page-links small">
      {pages.map((pg, idx) => (
        <button key={`${pg}-${idx}`} class="link mono" onClick={() => onGoto(pg)} title={`跳转到原文 PDF 第 ${pg} 页`}>
          [p.{pg}]
        </button>
      ))}
    </span>
  );
}

function parsePagesList(raw: string): number[] {
  return raw
    .split(/[^0-9]+/)
    .map((s) => Number(s))
    .filter((n) => Number.isInteger(n) && n >= 1);
}

function TheoryModelEditor({
  paperId,
  initial,
  paradigms,
  onSaved,
  onCancel,
}: {
  paperId: string;
  initial?: TheoryModel | null;
  paradigms: Term[];
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [label, setLabel] = useState(initial?.label ?? '');
  const [paradigmId, setParadigmId] = useState(initial?.paradigm_term_id ?? '');
  const [critique, setCritique] = useState(initial?.literature_critique ?? '');
  const [indepText, setIndepText] = useState(
    (initial?.independent_vars ?? []).map((v) => `${v.name}：${v.description}`).join('\n'),
  );
  const [mechText, setMechText] = useState(
    (initial?.mechanism_chain ?? [])
      .map((m) => `${m.step} | ${m.description}${m.evidence_pages?.length ? ` | ${m.evidence_pages.join(',')}` : ''}`)
      .join('\n'),
  );
  const [depVar, setDepVar] = useState(initial?.dependent_var ?? '');
  const [scope, setScope] = useState(initial?.scope_conditions ?? '');
  const [compText, setCompText] = useState(
    (initial?.competing_explanations ?? [])
      .map(
        (c) =>
          `${c.explanation}${c.proponents ? `（${c.proponents}）` : ''} | ${c.how_ruled_out}${
            c.evidence_pages?.length ? ` | ${c.evidence_pages.join(',')}` : ''
          }`,
      )
      .join('\n'),
  );
  const [casesText, setCasesText] = useState(
    (initial?.empirical_cases ?? []).map((c) => [c.case, c.period ?? '', c.role ?? ''].join(' | ').replace(/(\s*\|\s*)+$/, '')).join('\n'),
  );
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    setErr(null);
    try {
      const independent_vars: IndependentVar[] = indepText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          const idx = l.search(/[:：|]/);
          if (idx < 0) return { name: l.slice(0, 60), description: l };
          return { name: l.slice(0, idx).trim(), description: l.slice(idx + 1).trim() || l };
        });

      const mechanism_chain: MechanismStep[] = mechText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l, i) => {
          const parts = l.split('|').map((x) => x.trim());
          if (parts.length === 1) return { step: `M${i + 1}`, description: parts[0]!, evidence_pages: [] };
          return {
            step: parts[0] || `M${i + 1}`,
            description: parts[1] || parts[0]!,
            evidence_pages: parts[2] ? parsePagesList(parts[2]) : [],
          };
        });

      const competing_explanations: CompetingExplanation[] = compText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          const parts = l.split('|').map((x) => x.trim());
          const head = parts[0] ?? '';
          const m = head.match(/^(.+?)[（(]([^()（）]+)[)）]$/);
          return {
            explanation: m ? m[1]!.trim() : head,
            proponents: m ? m[2]!.trim() : null,
            how_ruled_out: parts[1] || '原文加以排他限定',
            evidence_pages: parts[2] ? parsePagesList(parts[2]) : [],
          };
        });

      const empirical_cases: EmpiricalCase[] = casesText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          const parts = l.split('|').map((x) => x.trim());
          return { case: parts[0]!, period: parts[1] || null, role: parts[2] || null };
        });

      const payload = {
        label: label.trim(),
        paradigm_term_id: paradigmId || null,
        literature_critique: critique.trim() || null,
        independent_vars,
        mechanism_chain,
        dependent_var: depVar.trim() || null,
        scope_conditions: scope.trim() || null,
        competing_explanations,
        empirical_cases,
      };
      if (initial) {
        await api.patch(`/theory-models/${initial.id}`, payload);
      } else {
        await api.post(`/papers/${paperId}/theory-models`, payload);
      }
      onSaved();
    } catch (e) {
      setErr(e instanceof ApiError ? (e.body.error ?? e.message) : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="panel">
      <h2>{initial ? '编辑理论模型' : '新增理论模型'}</h2>
      {err && (
        <div class="error small" style={{ marginBottom: '10px' }}>
          {err}
        </div>
      )}
      <div class="form">
        <label>模型简称 *</label>
        <input
          placeholder="如：结构压力—领导人认知框架—对冲幅度模型"
          value={label}
          onInput={(e) => setLabel(inputValue(e))}
        />
        <label>理论流派</label>
        <select value={paradigmId} onChange={(e) => setParadigmId(inputValue(e))}>
          <option value="">（无特定流派 / 综合分析框架）</option>
          {paradigms.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <label>文献批判策略</label>
        <textarea
          rows={3}
          placeholder="作者如何归类既有文献，并切入机制黑箱或适用边界盲区"
          value={critique}
          onInput={(e) => setCritique(inputValue(e))}
        />
        <label>自变量 X</label>
        <textarea
          rows={3}
          placeholder={'每行一个变量，格式：变量名：内涵与操作化定义\n例如：体系权力转移压力：大国实力差距缩小带来的外部不确定性'}
          value={indepText}
          onInput={(e) => setIndepText(inputValue(e))}
        />
        <label>因果机制链 M</label>
        <textarea
          rows={4}
          placeholder={'每行一步，格式：步骤名 | 微观传导过程 | PDF页码(逗号分隔)\n例如：M1：精英威胁认知过滤 | 决策核心将外部结构信号解码为可控风险 | 6,7'}
          value={mechText}
          onInput={(e) => setMechText(inputValue(e))}
        />
        <label>因变量 Y</label>
        <textarea
          rows={2}
          placeholder="被解释的结果变量及其类型分化"
          value={depVar}
          onInput={(e) => setDepVar(inputValue(e))}
        />
        <label>适用边界条件</label>
        <textarea
          rows={2}
          placeholder="理论成立的行为体、议题或时期前提条件（Scope Conditions）"
          value={scope}
          onInput={(e) => setScope(inputValue(e))}
        />
        <label>竞争性解释</label>
        <textarea
          rows={3}
          placeholder={'每行一条，格式：替代解释（代表学者） | 如何被逻辑或证据排除 | PDF页码\n例如：经济相互依赖抑制论 | 贸易攀升期安全排他仍激增，时序不符 | 14,15'}
          value={compText}
          onInput={(e) => setCompText(inputValue(e))}
        />
        <label>经验案例</label>
        <textarea
          rows={2}
          placeholder={'每行一个案例，格式：案例名 | 时间范围 | 方法论角色\n例如：越南与菲律宾对冲战略比较 | 2010—2023 年 | 最大相似系统比较'}
          value={casesText}
          onInput={(e) => setCasesText(inputValue(e))}
        />
        <div class="full row">
          <button class="primary" disabled={saving || !label.trim()} onClick={save}>
            {saving ? '保存中…' : '保存模型'}
          </button>
          <button type="button" onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}

function TheoryTab({
  paper,
  models,
  reload,
  onGoto,
}: {
  paper: Paper;
  models: TheoryModel[];
  reload: () => void;
  onGoto: (p: number) => void;
}) {
  const terms = useAsync(() => api.get<Term[]>('/taxonomy?facet=paradigm'), []);
  const paradigms = (terms.data ?? []).filter((t) => t.status === 'active');
  const [editing, setEditing] = useState<TheoryModel | 'new' | null>(null);

  const review = async (id: string, status: string) => {
    await api.post(`/theory-models/${id}/review`, { status });
    reload();
  };

  return (
    <>
      <div class="row between" style={{ marginBottom: '12px' }}>
        <div class="small muted">
          解构论文的学术史批判切口、微观因果机制链（X → M1 → M2 → Y）、适用边界与竞争性解释排他逻辑。
        </div>
        {!editing && <button onClick={() => setEditing('new')}>+ 手动新增理论模型</button>}
      </div>

      {editing && (
        <TheoryModelEditor
          paperId={paper.id}
          initial={editing === 'new' ? null : editing}
          paradigms={paradigms}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
          onCancel={() => setEditing(null)}
        />
      )}

      {!models.length && !editing && (
        <div class="panel muted">
          尚未抽取理论与因果机制模型。可在 AI 客户端（Codex / Claude / ChatGPT / Antigravity）中调用{' '}
          <span class="mono">get_reading_guide("theory")</span> 协同精读后通过 <span class="mono">save_theory_model</span> 写入，或点击右上角手动新增。
        </div>
      )}

      {models.map((m) => (
        <div class="panel" key={m.id}>
          <div class="row between" style={{ flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
            <div class="row grow">
              <h2 style={{ margin: 0 }}>{m.label}</h2>
              {m.paradigm_name && <span class="badge wrap active">{m.paradigm_name}</span>}
            </div>
            <div class="row small">
              <ReviewBadge status={m.review_status} />
              <span class={`badge wrap ${m.created_by}`}>
                {m.created_by === 'ai' ? `${m.client ?? 'AI'}${m.model ? ` · ${m.model}` : ''}` : '用户'}
              </span>
            </div>
          </div>

          <div class="kv">
            <div>文献批判切口</div>
            <div style={{ whiteSpace: 'pre-wrap' }}>{m.literature_critique || '—'}</div>

            <div>核心自变量 X</div>
            <div>
              {m.independent_vars.length ? (
                <ul class="list-plain">
                  {m.independent_vars.map((v, i) => (
                    <li key={i} style={{ padding: '3px 0' }}>
                      <strong>{v.name}</strong>：{v.description}
                    </li>
                  ))}
                </ul>
              ) : (
                '—'
              )}
            </div>

            <div>微观传导链 M</div>
            <div>
              {m.mechanism_chain.length ? (
                <div class="chain-list">
                  {m.mechanism_chain.map((step, idx) => (
                    <div class="chain-step" key={idx}>
                      <div class="chain-step-head">
                        <strong>{step.step}</strong>
                        <PageLinks pages={step.evidence_pages} onGoto={onGoto} />
                      </div>
                      <div style={{ marginTop: '2px' }}>{step.description}</div>
                    </div>
                  ))}
                </div>
              ) : (
                '—'
              )}
            </div>

            <div>因变量 Y</div>
            <div style={{ whiteSpace: 'pre-wrap' }}>{m.dependent_var || '—'}</div>

            <div>适用边界条件</div>
            <div style={{ whiteSpace: 'pre-wrap' }}>{m.scope_conditions || '—'}</div>

            <div>竞争性解释排他</div>
            <div>
              {m.competing_explanations.length ? (
                <div class="compete-list">
                  {m.competing_explanations.map((c, idx) => (
                    <div class="compete-item" key={idx}>
                      <div class="compete-meta">
                        <strong>{c.explanation}</strong>
                        <PageLinks pages={c.evidence_pages} onGoto={onGoto} />
                      </div>
                      {c.proponents && <div class="small muted">代表文献 / 学者：{c.proponents}</div>}
                      <div style={{ marginTop: '4px' }}>{c.how_ruled_out}</div>
                    </div>
                  ))}
                </div>
              ) : (
                '—'
              )}
            </div>

            <div>经验检验案例</div>
            <div>
              {m.empirical_cases.length ? (
                <div class="case-list">
                  {m.empirical_cases.map((c, idx) => (
                    <div class="case-item" key={idx}>
                      <strong>{c.case}</strong>
                      {(c.period || c.role) && (
                        <div class="small muted">
                          {c.period ?? ''}
                          {c.period && c.role ? ' · ' : ''}
                          {c.role ?? ''}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                '—'
              )}
            </div>
          </div>

          <div class="row" style={{ marginTop: '14px' }}>
            <button class="primary" disabled={m.review_status === 'approved'} onClick={() => review(m.id, 'approved')}>
              认可
            </button>
            <button class="danger" disabled={m.review_status === 'rejected'} onClick={() => review(m.id, 'rejected')}>
              驳回
            </button>
            {m.review_status !== 'draft' && <button onClick={() => review(m.id, 'draft')}>退回草稿</button>}
            <button onClick={() => setEditing(m)}>编辑</button>
            <button
              class="link"
              onClick={async () => {
                if (confirm(`确定删除理论模型「${m.label}」？`)) {
                  await api.del(`/theory-models/${m.id}`);
                  reload();
                }
              }}
            >
              删除
            </button>
            <span class="spacer" />
            <span class="muted small">更新于 {fmtTime(m.updated_at)}</span>
          </div>
        </div>
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------
// Tab 3：去事实化学术文法与修辞卡片（P2）
// ---------------------------------------------------------------------------

/** 将句法骨架中的 [语义占位符] 渲染为醒目的视觉标签。 */
function SkeletonDisplay({ text }: { text: string }) {
  const parts = text.split(/(\[[^\[\]\n]{1,40}\])/g);
  return (
    <div class="skeleton-box">
      {parts.map((part, idx) =>
        part.startsWith('[') && part.endsWith(']') ? (
          <span key={idx} class="ph-chip">
            {part}
          </span>
        ) : (
          <span key={idx}>{part}</span>
        ),
      )}
    </div>
  );
}

function StyleCardEditor({
  paper,
  initial,
  moves,
  onSaved,
  onCancel,
}: {
  paper: Paper;
  initial?: StyleCard | null;
  moves: Term[];
  onSaved: (warnings?: string[]) => void;
  onCancel: () => void;
}) {
  const [sectionType, setSectionType] = useState<string>(initial?.section_type ?? 'literature_review');
  const [moveId, setMoveId] = useState(initial?.move_term_id ?? '');
  const [skeleton, setSkeleton] = useState(initial?.abstract_skeleton ?? '');
  const [excerpt, setExcerpt] = useState(initial?.original_excerpt ?? '');
  const [pdfPage, setPdfPage] = useState(String(initial?.excerpt_pdf_page ?? 1));
  const [connectors, setConnectors] = useState((initial?.connectors ?? []).join('；'));
  const [notes, setNotes] = useState(initial?.usage_notes ?? '');
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    setErr(null);
    try {
      const payload = {
        section_type: sectionType,
        move_term_id: moveId || null,
        abstract_skeleton: skeleton.trim(),
        original_excerpt: excerpt.trim(),
        excerpt_pdf_page: Number(pdfPage) || 1,
        connectors: connectors
          .split(/[;；\n]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        usage_notes: notes.trim() || null,
        language: initial?.language ?? paper.language,
      };
      if (initial) {
        const r = await api.patch<{ result?: { warnings?: string[] } }>(`/style-cards/${initial.id}`, payload);
        onSaved(r.result?.warnings);
      } else {
        const r = await api.post<{ results?: { warnings?: string[] }[] }>(`/papers/${paper.id}/style-cards`, payload);
        onSaved(r.results?.[0]?.warnings);
      }
    } catch (e) {
      setErr(e instanceof ApiError ? (e.body.error ?? e.message) : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="panel">
      <h2>{initial ? '编辑文法卡片' : '新增去事实化文法卡片'}</h2>
      <div class="small muted" style={{ marginBottom: '10px' }}>
        服务端会自动核验「原文示范句」是否在该页（或相邻页）正文或页下注中连续逐字存在，并校验「句法骨架」是否包含 <span class="mono">[语义占位符]</span>。
      </div>
      {err && (
        <div class="error small" style={{ marginBottom: '10px' }}>
          {err}
        </div>
      )}
      <div class="form">
        <label>所属模块 *</label>
        <select value={sectionType} onChange={(e) => setSectionType(inputValue(e))}>
          {SECTION_TYPES.map((s) => (
            <option key={s} value={s}>
              {SECTION_LABELS[s]}
            </option>
          ))}
        </select>
        <label>修辞动作</label>
        <select value={moveId} onChange={(e) => setMoveId(inputValue(e))}>
          <option value="">（未指定修辞动作）</option>
          {moves.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
        <label>PDF 页码 *</label>
        <div>
          <input
            type="number"
            min={1}
            max={paper.page_count}
            value={pdfPage}
            onInput={(e) => setPdfPage(inputValue(e))}
            style={{ width: '100px' }}
          />
          <span class="small muted"> （共 {paper.page_count} 页）</span>
        </div>
        <label>原文示范句 *</label>
        <textarea
          rows={3}
          placeholder="直接粘贴该页连续原句（勿用省略号删节中间词句）"
          value={excerpt}
          onInput={(e) => setExcerpt(inputValue(e))}
        />
        <label>去事实化骨架 *</label>
        <textarea
          rows={3}
          placeholder="剥离国名/人物/事件/年份，用 [语义占位符] 替代，如：既有解释虽触及[宏观结构压力]，却未能廓清[单元层认知机制]如何塑造[行为分化]。"
          value={skeleton}
          onInput={(e) => setSkeleton(inputValue(e))}
        />
        <label>学术连接词</label>
        <input
          placeholder="以分号分隔，如：既有解释虽触及……却未能廓清……；经由何种……转化为……"
          value={connectors}
          onInput={(e) => setConnectors(inputValue(e))}
        />
        <label>使用与去AI要点</label>
        <textarea
          rows={2}
          placeholder="该句式适用的论证位置、期刊语域分寸及如何避免翻译腔/总分总套话"
          value={notes}
          onInput={(e) => setNotes(inputValue(e))}
        />
        <div class="full row">
          <button class="primary" disabled={saving || !skeleton.trim() || !excerpt.trim()} onClick={save}>
            {saving ? '校验并保存中…' : '校验并保存'}
          </button>
          <button type="button" onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}

function StyleCardsTab({
  paper,
  cards,
  reload,
  onGoto,
}: {
  paper: Paper;
  cards: StyleCard[];
  reload: () => void;
  onGoto: (p: number) => void;
}) {
  const terms = useAsync(() => api.get<Term[]>('/taxonomy?facet=rhetorical_move'), []);
  const moves = (terms.data ?? []).filter((t) => t.status === 'active');
  const [secFilter, setSecFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [kw, setKw] = useState('');
  const [editing, setEditing] = useState<StyleCard | 'new' | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [warnNotice, setWarnNotice] = useState<string[] | null>(null);

  const draftCount = cards.filter((c) => c.review_status === 'draft').length;
  const filtered = cards.filter((c) => {
    if (secFilter && c.section_type !== secFilter) return false;
    if (statusFilter && c.review_status !== statusFilter) return false;
    if (kw.trim()) {
      const q = kw.trim().toLowerCase();
      const hay = `${c.abstract_skeleton} ${c.connectors.join(' ')} ${c.usage_notes ?? ''} ${c.original_excerpt} ${c.move_name ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const review = async (card: StyleCard, status: string) => {
    if (status === 'approved' && (card.validation_warnings ?? []).length > 0) {
      if (!confirm('这张卡片仍有校验警告。批量认可会跳过此类卡片；若你已人工核对原文与骨架，仍要单张认可吗？')) return;
    }
    await api.post(`/style-cards/${card.id}/review`, { status });
    reload();
  };

  return (
    <>
      <div class="panel row between" style={{ flexWrap: 'wrap', gap: '8px' }}>
        <div class="row">
          <select value={secFilter} onChange={(e) => setSecFilter(inputValue(e))}>
            <option value="">全部模块（{cards.length}）</option>
            {SECTION_TYPES.map((s) => {
              const cnt = cards.filter((c) => c.section_type === s).length;
              return cnt > 0 ? (
                <option key={s} value={s}>
                  {SECTION_LABELS[s]}（{cnt}）
                </option>
              ) : null;
            })}
          </select>
          <select value={statusFilter} onChange={(e) => setStatusFilter(inputValue(e))}>
            <option value="">全部状态</option>
            {REVIEW_STATUSES.map((st) => (
              <option key={st} value={st}>
                {REVIEW_LABELS[st]}
              </option>
            ))}
          </select>
          <input
            class="grow"
            placeholder="检索骨架 / 连接词 / 原句"
            value={kw}
            onInput={(e) => setKw(inputValue(e))}
          />
        </div>
        <div class="row">
          {draftCount > 0 && (
            <button
              class="primary"
              onClick={async () => {
                const r = await api.post<{ approved: number; skipped: number }>(`/papers/${paper.id}/style-cards/approve-all`, {});
                setWarnNotice([
                  r.skipped > 0
                    ? `已认可 ${r.approved} 张草稿；另有 ${r.skipped} 张因校验警告未纳入批量认可，请逐张核对后再认可。`
                    : `已认可 ${r.approved} 张无校验警告的草稿。`,
                ]);
                reload();
              }}
            >
              一键认可无警告草稿（{draftCount}）
            </button>
          )}
          {!editing && <button onClick={() => setEditing('new')}>+ 新增卡片</button>}
        </div>
      </div>

      {warnNotice && warnNotice.length > 0 && (
        <div class="notice small">
          <strong>去事实化检查提示：</strong>
          <ul style={{ margin: '4px 0 0', paddingLeft: '18px' }}>
            {warnNotice.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      {editing && (
        <StyleCardEditor
          paper={paper}
          initial={editing === 'new' ? null : editing}
          moves={moves}
          onSaved={(warnings) => {
            setEditing(null);
            setWarnNotice(warnings && warnings.length ? warnings : null);
            reload();
          }}
          onCancel={() => setEditing(null)}
        />
      )}

      {!filtered.length && !editing && (
        <div class="panel muted">
          {cards.length === 0 ? (
            <>
              尚未抽取文法卡片。可在 AI 客户端中调用 <span class="mono">get_reading_guide("style")</span> 精读各章节与页下注，通过{' '}
              <span class="mono">save_style_cards</span> 批量提交（服务端自动做逐字原文防幻觉核验），或点击右上角手动添加。
            </>
          ) : (
            '当前筛选条件下没有匹配的卡片。'
          )}
        </div>
      )}

      {filtered.map((card) => (
        <div class="panel" key={card.id}>
          <div class="row between" style={{ flexWrap: 'wrap', gap: '8px' }}>
            <div class="row small">
              <span class="badge triaged">
                {SECTION_LABELS[card.section_type as keyof typeof SECTION_LABELS] ?? card.section_type}
              </span>
              {card.move_name && <span class="badge wrap">{card.move_name}</span>}
              <button class="link mono" onClick={() => onGoto(card.excerpt_pdf_page)}>
                PDF 第 {card.excerpt_pdf_page} 页{card.printed_page ? `（印刷第 ${card.printed_page} 页）` : ''}
              </button>
            </div>
            <div class="row small">
              <ReviewBadge status={card.review_status} />
              <span class={`badge wrap ${card.created_by}`}>
                {card.created_by === 'ai' ? `${card.client ?? 'AI'}${card.model ? ` · ${card.model}` : ''}` : '用户'}
              </span>
            </div>
          </div>

          <SkeletonDisplay text={card.abstract_skeleton} />

          {card.connectors.length > 0 && (
            <div class="row" style={{ margin: '6px 0' }}>
              <span class="small muted">高频搭配：</span>
              {card.connectors.map((c, idx) => (
                <span class="connector-chip" key={idx}>
                  {c}
                </span>
              ))}
            </div>
          )}

          <div class="snippet">
            <span class="small muted">原文参照：</span>
            {card.original_excerpt}
          </div>

          {card.usage_notes && (
            <div class="small muted" style={{ marginTop: '6px' }}>
              <strong>语域与去 AI 要点：</strong>
              {card.usage_notes}
            </div>
          )}

          {(card.validation_warnings ?? []).length > 0 && (
            <div class="notice small" style={{ marginTop: '8px' }}>
              <strong>校验提示（批量认可将跳过）：</strong>
              <ul style={{ margin: '4px 0 0', paddingLeft: '18px' }}>
                {card.validation_warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          <div class="row small" style={{ marginTop: '10px' }}>
            {card.review_status !== 'approved' && (
              <button class="primary" onClick={() => review(card, 'approved')}>
                认可
              </button>
            )}
            {card.review_status !== 'rejected' && (
              <button class="danger" onClick={() => review(card, 'rejected')}>
                驳回
              </button>
            )}
            {card.review_status !== 'draft' && <button onClick={() => review(card, 'draft')}>退回草稿</button>}
            <button
              onClick={async () => {
                await copyText(card.abstract_skeleton);
                setCopiedId(card.id);
                setTimeout(() => setCopiedId(null), 1500);
              }}
            >
              {copiedId === card.id ? '已复制骨架' : '复制句法骨架'}
            </button>
            <button onClick={() => setEditing(card)}>编辑</button>
            <button
              class="link"
              onClick={async () => {
                if (confirm('删除这张文法卡片？')) {
                  await api.del(`/style-cards/${card.id}`);
                  reload();
                }
              }}
            >
              删除
            </button>
          </div>
        </div>
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------
// Tab 4：原文（含一键重提取正文与分离页下注）
// ---------------------------------------------------------------------------

function PagesTab({
  paper,
  quality,
  initial,
  reloadDossier,
}: {
  paper: Paper;
  quality: Dossier['page_quality'];
  initial: number;
  reloadDossier: () => void;
}) {
  const [page, setPage] = useState(Math.min(Math.max(1, initial || 1), Math.max(1, paper.page_count)));
  const [reextracting, setReextracting] = useState(false);
  const [reMsg, setReMsg] = useState<string | null>(null);
  const [overwriteManual, setOverwriteManual] = useState(false);
  const pages = useAsync(() => api.get<PageRow[]>(`/papers/${paper.id}/pages?from=${page}&to=${page}`), [paper.id, page]);
  const p = pages.data?.[0];
  const hasManualPages = quality.some((q) => q.text_source === 'manual' && q.n > 0);

  const runPageReextract = async () => {
    if (overwriteManual && !confirm('将覆盖已人工修订的页面文本，此操作不可撤销。确定继续？')) return;
    setReextracting(true);
    setReMsg('准备重提取…');
    try {
      const r = await reextractAndRepairPaper(paper.id, {
        autoOcr: false,
        fixMetaWithAi: false,
        preserveOffset: paper.printed_page_offset !== null,
        printedPageOffset: paper.printed_page_offset,
        overwriteManual,
        onStep: (s) => setReMsg(s),
      });
      setReMsg(summarizeReextract(r, '正文与页下注已重新提取'));
      pages.reload();
      reloadDossier();
    } catch (e) {
      setReMsg(e instanceof ApiError ? `失败：${e.body.error}` : String(e));
    } finally {
      setReextracting(false);
    }
  };

  return (
    <div class="panel">
      <div class="row small" style={{ marginBottom: '8px' }}>
        <button disabled={page <= 1} onClick={() => setPage(page - 1)}>
          ‹ 上一页
        </button>
        <span>
          PDF 第
          <input
            style={{ width: '56px', margin: '0 4px' }}
            value={page}
            onChange={(e) => {
              const n = Number(inputValue(e));
              if (n >= 1 && n <= paper.page_count) setPage(n);
            }}
          />
          / {paper.page_count} 页 {p?.printed_page ? `· 印刷第 ${p.printed_page} 页` : ''}
        </span>
        <button disabled={page >= paper.page_count} onClick={() => setPage(page + 1)}>
          下一页 ›
        </button>
        {p && (
          <>
            <span class="badge">{p.text_source === 'manual' ? '人工修订' : p.text_source}</span>
            <span class={`badge ${p.quality === 'ok' ? 'ok' : 'bad'}`}>{p.quality}</span>
          </>
        )}
        <span class="spacer" />
        {reMsg && <span class="muted">{reMsg}</span>}
        {paper.r2_key && (
          <>
            {hasManualPages && (
              <label class="check-row small" title="默认保留 text_source=manual 的页面；勾选后才会用机器重提取结果覆盖">
                <input
                  type="checkbox"
                  checked={overwriteManual}
                  disabled={reextracting}
                  onChange={(e) => setOverwriteManual((e.currentTarget as HTMLInputElement).checked)}
                />
                覆盖人工修订页
              </label>
            )}
            <button disabled={reextracting} onClick={runPageReextract} title="从原 PDF 重新提取全文并分离页下注（不改动题录；默认保留人工修订页）">
              {reextracting ? '重提取中…' : '重提取正文与页下注'}
            </button>
          </>
        )}
        <span class="muted">{quality.map((q) => `${q.text_source}/${q.quality}: ${q.n}`).join(' · ')}</span>
      </div>
      <Loading error={pages.error} loading={pages.loading}>
        {p ? (
          <>
            <div class="pagetext">{p.body_text || <span class="muted">（无正文）</span>}</div>
            {p.footnote_text && (
              <>
                <div class="small muted" style={{ margin: '8px 0 2px' }}>
                  页下注
                </div>
                <div class="pagetext fn">{p.footnote_text}</div>
              </>
            )}
          </>
        ) : (
          <div class="muted">该页无文本。</div>
        )}
      </Loading>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab 5：题录 / Tab 6：笔记 / Tab 7：管理
// ---------------------------------------------------------------------------

function paperToBibForm(paper: Paper) {
  return {
    title: paper.title,
    subtitle: paper.subtitle ?? '',
    title_en: paper.title_en ?? '',
    authors: paper.authors.map((a) => (a.affiliation ? `${a.name}（${a.affiliation}）` : a.name)).join('、'),
    journal_id: paper.journal_id ?? '',
    pub_year: paper.pub_year ? String(paper.pub_year) : '',
    volume: paper.volume ?? '',
    issue: paper.issue ?? '',
    page_start: paper.page_start ?? '',
    page_end: paper.page_end ?? '',
    doi: paper.doi ?? '',
    clc_code: paper.clc_code ?? '',
    fund: paper.fund ?? '',
    keywords: paper.keywords.join('；'),
    abstract: paper.abstract ?? '',
    language: paper.language,
    printed_page_offset: paper.printed_page_offset === null ? '' : String(paper.printed_page_offset),
  };
}

function BibTab({ paper, reload }: { paper: Paper; reload: () => Promise<unknown> | void }) {
  const journals = useAsync(() => api.get<Journal[]>('/journals'), []);
  const aiStatus = useAsync(() => api.get<AiStatus>('/ai/status'), []);
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState(() => paperToBibForm(paper));
  useEffect(() => {
    setF(paperToBibForm(paper));
  }, [paper.id, paper.updated_at]);
  const [msg, setMsg] = useState<string | null>(null);
  const [overwriteManual, setOverwriteManual] = useState(false);
  const set = (k: keyof typeof f) => (e: Event) => setF({ ...f, [k]: inputValue(e) });
  const save = async () => {
    try {
      await api.patch(`/papers/${paper.id}`, {
        title: f.title.trim(),
        subtitle: f.subtitle.trim() || null,
        title_en: f.title_en.trim() || null,
        authors: f.authors
          .split(/[、;；\n]+/)
          .map((x) => x.trim())
          .filter(Boolean)
          .map((x) => {
            const m = x.match(/^(.+?)\s*[（(](.+)[)）]$/);
            return m ? { name: m[1]!.trim(), affiliation: m[2]!.trim() } : { name: x };
          }),
        journal_id: f.journal_id || null,
        pub_year: f.pub_year ? Number(f.pub_year) : null,
        volume: f.volume || null,
        issue: f.issue || null,
        page_start: f.page_start || null,
        page_end: f.page_end || null,
        doi: f.doi || null,
        clc_code: f.clc_code || null,
        fund: f.fund || null,
        keywords: f.keywords
          .split(/[;；,，、]/)
          .map((k) => k.trim())
          .filter(Boolean),
        abstract: f.abstract.trim() || null,
        language: f.language,
        printed_page_offset: f.printed_page_offset.trim() === '' ? null : Number(f.printed_page_offset),
      });
      setMsg('已保存');
      await reload();
    } catch (e) {
      setMsg(e instanceof ApiError ? `保存失败：${e.body.error}` : String(e));
    }
  };
  const input = (k: keyof typeof f, label: string) => (
    <>
      <label>{label}</label>
      <input value={f[k]} onInput={set(k)} />
    </>
  );
  const journalsByTier = (journals.data ?? []).reduce<Record<string, Journal[]>>((m, j) => ((m[j.tier] ??= []).push(j), m), {});
  const tierOrder = [...JOURNAL_TIERS, ...Object.keys(journalsByTier).filter((t) => !(JOURNAL_TIERS as readonly string[]).includes(t))];

  return (
    <div class="panel" style={{ maxWidth: '820px' }}>
      <div class="form">
        {input('title', '标题')}
        {input('subtitle', '副标题')}
        {input('title_en', '英文标题')}
        {input('authors', '作者')}
        <label>期刊</label>
        <select value={f.journal_id} onChange={set('journal_id')}>
          <option value="" selected={!f.journal_id}>
            （未归属）
          </option>
          {f.journal_id && !(journals.data ?? []).some((j) => j.id === f.journal_id) && (
            <option value={f.journal_id} selected>
              {paper.journal_name || f.journal_id}
            </option>
          )}
          {tierOrder.map((tier) => {
            const js = journalsByTier[tier];
            if (!js?.length) return null;
            return (
              <optgroup key={tier} label={TIER_LABELS[tier as keyof typeof TIER_LABELS] ?? tier}>
                {js.map((j) => (
                  <option key={j.id} value={j.id} selected={f.journal_id === j.id}>
                    {j.name_zh}
                    {j.journal_group ? ` · ${GROUP_LABELS[j.journal_group as keyof typeof GROUP_LABELS] ?? ''}` : ''}
                  </option>
                ))}
              </optgroup>
            );
          })}
        </select>
        {input('pub_year', '年份')}
        {input('volume', '卷')}
        {input('issue', '期')}
        {input('page_start', '起始页')}
        {input('page_end', '结束页')}
        <label>页码偏移</label>
        <div>
          <input value={f.printed_page_offset} onInput={set('printed_page_offset')} style={{ width: '100px' }} />
          <span class="small muted"> 印刷页码 = PDF 页码 + 偏移；修改后所有页的印刷页码会重算</span>
        </div>
        {input('doi', 'DOI')}
        {input('clc_code', '中图分类号')}
        {input('fund', '基金项目')}
        {input('keywords', '关键词')}
        <label>语言</label>
        <select value={f.language} onChange={set('language')}>
          <option value="zh">中文</option>
          <option value="en">英文</option>
        </select>
        <label>摘要</label>
        <textarea rows={5} value={f.abstract} onInput={set('abstract')} />
        <div class="full row" style={{ flexWrap: 'wrap', gap: '8px' }}>
          <button class="primary" disabled={busy} onClick={save}>
            保存
          </button>
          <button
            type="button"
            disabled={busy || !paper.r2_key}
            onClick={async () => {
              if (overwriteManual && !confirm('将覆盖已人工修订的页面文本，此操作不可撤销。确定继续？')) return;
              setBusy(true);
              try {
                const r = await reextractAndRepairPaper(paper.id, {
                  fixMetaWithAi: Boolean(aiStatus.data?.configured),
                  printedPageOffset: paper.printed_page_offset,
                  overwriteManual,
                  onStep: (s) => setMsg(s),
                });
                await Promise.all([journals.reload(), reload()]);
                setMsg(summarizeReextract(r, '重提取与题录修复完成'));
              } catch (e) {
                setMsg(e instanceof ApiError ? `失败：${e.body.error}` : String(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            {aiStatus.data?.configured ? '重提取正文 + DeepSeek 修正题录' : '从 PDF 重新提取正文'}
          </button>
          <label class="check-row small" title="默认保留人工修订页；勾选后才会覆盖">
            <input
              type="checkbox"
              checked={overwriteManual}
              disabled={busy}
              onChange={(e) => setOverwriteManual((e.currentTarget as HTMLInputElement).checked)}
            />
            覆盖人工修订页
          </label>
          {aiStatus.data?.configured && (
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setMsg('DeepSeek (v4-pro · max) 核对题录中…');
                try {
                  const r = await api.post<{ journal_id?: string | null; journal_created?: boolean; journal_name?: string | null }>(
                    `/papers/${paper.id}/ai-fix-meta`,
                    {},
                  );
                  await Promise.all([journals.reload(), reload()]);
                  if (r.journal_id) setF((prev) => ({ ...prev, journal_id: r.journal_id! }));
                  setMsg(
                    r.journal_created && r.journal_name
                      ? `DeepSeek 题录修正完成，已自动录入新期刊「${r.journal_name}」并选中`
                      : 'DeepSeek 题录修正完成',
                  );
                } catch (e) {
                  setMsg(e instanceof ApiError ? `失败：${e.body.error}` : String(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              仅用 DeepSeek 修正题录
            </button>
          )}
          {msg && <span class="small muted">{msg}</span>}
        </div>
      </div>
      <div class="small muted" style={{ marginTop: '12px' }}>
        文件：{fmtSize(paper.file_size)} · SHA-256 <span class="mono">{paper.file_sha256.slice(0, 16)}…</span> · 入库于 {fmtTime(paper.created_at)}
      </div>
    </div>
  );
}

export function NotesTab({ id, notes, reload, targetType = 'paper' }: { id: string; notes: Note[]; reload: () => void; targetType?: string }) {
  const [content, setContent] = useState('');
  const [kind, setKind] = useState<string>('opinion');
  const add = async () => {
    if (!content.trim()) return;
    await api.post('/notes', { target_type: targetType, target_id: id, kind, content });
    setContent('');
    reload();
  };
  return (
    <div class="panel" style={{ maxWidth: '820px' }}>
      <div class="row" style={{ alignItems: 'flex-start' }}>
        <textarea placeholder="写下你的意见、更正或疑问（AI 读取档案时会看到）" value={content} onInput={(e) => setContent(inputValue(e))} />
      </div>
      <div class="row" style={{ margin: '8px 0 14px' }}>
        <select value={kind} onChange={(e) => setKind(inputValue(e))}>
          {NOTE_KINDS.map((k) => (
            <option key={k} value={k}>
              {NOTE_KIND_LABELS[k]}
            </option>
          ))}
        </select>
        <button class="primary" onClick={add} disabled={!content.trim()}>
          添加笔记
        </button>
      </div>
      <ul class="list-plain">
        {notes.map((n) => (
          <li key={n.id}>
            <div class="row small">
              <span class={`badge wrap ${n.author}`}>{n.author === 'user' ? '用户' : (n.client ?? 'AI')}</span>
              <span class="badge">{NOTE_KIND_LABELS[n.kind as keyof typeof NOTE_KIND_LABELS] ?? n.kind}</span>
              <span class="muted">{fmtTime(n.created_at)}</span>
              {n.author === 'user' && n.client && n.client !== 'web' && <span class="muted">经 {n.client} 记录</span>}
              <span class="spacer" />
              <button
                class="link"
                onClick={async () => {
                  if (confirm('删除这条笔记？')) {
                    await api.del(`/notes/${n.id}`);
                    reload();
                  }
                }}
              >
                删除
              </button>
            </div>
            <div style={{ whiteSpace: 'pre-wrap' }}>{n.content}</div>
          </li>
        ))}
        {!notes.length && <li class="muted">暂无笔记</li>}
      </ul>
    </div>
  );
}

function AdminTab({ paper, reload }: { paper: Paper; reload: () => void }) {
  const [status, setStatus] = useState(paper.status);
  return (
    <div class="panel" style={{ maxWidth: '820px' }}>
      <h2>处理状态</h2>
      <div class="row">
        <select value={status} onChange={(e) => setStatus(inputValue(e))}>
          {PAPER_STATUSES.map((s) => (
            <option key={s} value={s}>
              {PAPER_STATUS_LABELS[s]}
            </option>
          ))}
        </select>
        <button
          disabled={status === paper.status}
          onClick={async () => {
            await api.patch(`/papers/${paper.id}`, { status });
            reload();
          }}
        >
          修改状态
        </button>
        <span class="small muted">用于让 AI 重做某一阶段（如退回“已分拣”重新抽取理论模型）。</span>
      </div>
      <h2 style={{ marginTop: '24px' }}>删除论文</h2>
      <p class="small muted">将删除 PDF 文件、分页文本、分析、理论模型、文法卡片、标签与笔记，不可恢复。</p>
      <button
        class="danger"
        onClick={async () => {
          if (confirm(`确定删除《${paper.title}》？此操作不可恢复。`)) {
            await api.del(`/papers/${paper.id}`);
            navigate('/papers');
          }
        }}
      >
        删除这篇论文
      </button>
    </div>
  );
}
