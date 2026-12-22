import { useState } from 'preact/hooks';
import type { AiStatus, Analysis, Journal, Note, PageRow, Paper, PaperTag, Term } from '../api';
import { api, ApiError } from '../api';
import { fmtSize, fmtTime, inputValue, Loading, navigate, ReviewBadge, StatusBadge, useAsync } from '../components/ui';
import { reextractAndRepairPaper } from '../lib/reprocess';
import {
  FACET_LABELS,
  NOTE_KIND_LABELS,
  NOTE_KINDS,
  PAPER_STATUSES,
  PAPER_STATUS_LABELS,
  SECTION_LABELS,
} from '../../../src/shared/constants';

interface Dossier {
  paper: Paper;
  analysis: Analysis | null;
  tags: PaperTag[];
  notes: Note[];
  page_quality: { text_source: string; quality: string; n: number; pages: string }[];
}

const TABS = [
  ['overview', '分拣与标签'],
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
            {d.data.paper.subtitle && <span class="muted" style={{ fontWeight: 400 }}>——{d.data.paper.subtitle}</span>}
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
          </div>
          <div class="tabs">
            {TABS.map(([k, label]) => (
              <button key={k} class={tab === k ? 'active' : ''} onClick={() => setTab(k)}>
                {label}
                {k === 'notes' && d.data!.notes.length ? `（${d.data!.notes.length}）` : ''}
              </button>
            ))}
          </div>
          {tab === 'overview' && <OverviewTab id={id} data={d.data} reload={d.reload} onGoto={(p) => setTab('pages', `&page=${p}`)} />}
          {tab === 'pages' && <PagesTab key={query.get('page') ?? '1'} paper={d.data.paper} quality={d.data.page_quality} initial={Number(query.get('page') ?? 1)} />}
          {tab === 'bib' && (
            <BibTab
              key={`${d.data.paper.title}|${d.data.paper.doi}|${d.data.paper.printed_page_offset}|${d.data.paper.journal_id}`}
              paper={d.data.paper}
              reload={d.reload}
            />
          )}
          {tab === 'notes' && <NotesTab id={id} notes={d.data.notes} reload={d.reload} />}
          {tab === 'admin' && <AdminTab paper={d.data.paper} reload={d.reload} />}
        </>
      )}
    </Loading>
  );
}

function OverviewTab({ id, data, reload, onGoto }: { id: string; data: Dossier; reload: () => void; onGoto: (p: number) => void }) {
  const a = data.analysis;
  const aiStatus = useAsync(() => api.get<AiStatus>('/ai/status'), []);
  const [triaging, setTriaging] = useState(false);
  const [triageErr, setTriageErr] = useState<string | null>(null);

  const review = async (status: string) => {
    await api.post(`/papers/${id}/review`, { status });
    reload();
  };

  const runDeepSeekTriage = async () => {
    if (a?.review_status === 'approved' && !confirm('当前分拣结果已人工认可，确定让 DeepSeek 重新生成草稿覆盖吗？')) return;
    setTriaging(true);
    setTriageErr(null);
    try {
      await api.post(`/papers/${id}/ai-triage`, { overwrite_approved: a?.review_status === 'approved' });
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
                <span class={`badge ${a.created_by}`}>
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
        {triageErr && <div class="error small" style={{ marginBottom: '8px' }}>{triageErr}</div>}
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
            for (const t of tags.filter((x) => x.review_status === 'draft')) await api.post(`/papers/${id}/tags/${t.term_id}/review`, { status: 'approved' });
            reload();
          }}
        >
          全部认可
        </button>
      )}
    </div>
  );
}

function PagesTab({ paper, quality, initial }: { paper: Paper; quality: Dossier['page_quality']; initial: number }) {
  const [page, setPage] = useState(Math.min(Math.max(1, initial || 1), Math.max(1, paper.page_count)));
  const pages = useAsync(() => api.get<PageRow[]>(`/papers/${paper.id}/pages?from=${page}&to=${page}`), [paper.id, page]);
  const p = pages.data?.[0];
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
            <span class="badge">{p.text_source}</span>
            <span class={`badge ${p.quality === 'ok' ? 'ok' : 'bad'}`}>{p.quality}</span>
          </>
        )}
        <span class="spacer" />
        <span class="muted">
          {quality.map((q) => `${q.text_source}/${q.quality}: ${q.n}`).join(' · ')}
        </span>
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

function BibTab({ paper, reload }: { paper: Paper; reload: () => void }) {
  const journals = useAsync(() => api.get<Journal[]>('/journals'), []);
  const aiStatus = useAsync(() => api.get<AiStatus>('/ai/status'), []);
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState({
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
  });
  const [msg, setMsg] = useState<string | null>(null);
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
      reload();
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
  return (
    <div class="panel" style={{ maxWidth: '820px' }}>
      <div class="form">
        {input('title', '标题')}
        {input('subtitle', '副标题')}
        {input('title_en', '英文标题')}
        {input('authors', '作者')}
        <label>期刊</label>
        <select value={f.journal_id} onChange={set('journal_id')}>
          <option value="">（未归属）</option>
          {(journals.data ?? []).map((j) => (
            <option key={j.id} value={j.id}>
              {j.name_zh}
            </option>
          ))}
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
              setBusy(true);
              try {
                await reextractAndRepairPaper(paper.id, {
                  fixMetaWithAi: Boolean(aiStatus.data?.configured),
                  onStep: (s) => setMsg(s),
                });
                setMsg('重提取与题录修复完成');
                reload();
              } catch (e) {
                setMsg(e instanceof ApiError ? `失败：${e.body.error}` : String(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            {aiStatus.data?.configured ? '重提取正文 + DeepSeek 修正题录' : '从 PDF 重新提取正文'}
          </button>
          {aiStatus.data?.configured && (
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setMsg('DeepSeek (v4-pro · max) 核对题录中…');
                try {
                  await api.post(`/papers/${paper.id}/ai-fix-meta`, {});
                  setMsg('DeepSeek 题录修正完成');
                  reload();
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
              <span class={`badge ${n.author}`}>{n.author === 'user' ? '用户' : (n.client ?? 'AI')}</span>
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
        <span class="small muted">用于让 AI 重做某一阶段（如退回“文本就绪”重新分拣）。</span>
      </div>
      <h2 style={{ marginTop: '24px' }}>删除论文</h2>
      <p class="small muted">将删除 PDF 文件、分页文本、分析、标签与笔记，不可恢复。</p>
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
