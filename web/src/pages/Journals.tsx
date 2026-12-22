import { useState } from 'preact/hooks';
import type {
  Journal,
  JournalComparisonResult,
  JournalProfile,
  JournalProfileBundle,
  StyleCard,
} from '../api';
import { api, ApiError, qs } from '../api';
import { copyText, fmtTime, inputValue, Loading, ReviewBadge, StatusBadge, TableScroll, useAsync } from '../components/ui';
import {
  GROUP_LABELS,
  JOURNAL_GROUPS,
  JOURNAL_TIERS,
  SECTION_LABELS,
  SECTION_TYPES,
  TIER_LABELS,
} from '../../../src/shared/constants';

type Draft = {
  name_zh: string;
  name_en: string;
  language: 'zh' | 'en';
  tier: string;
  tier_list_version: string;
  journal_group: string;
  sponsor: string;
  citation_style: string;
  submission_notes: string;
};

const empty: Draft = {
  name_zh: '',
  name_en: '',
  language: 'zh',
  tier: 'CSSCI',
  tier_list_version: '',
  journal_group: '',
  sponsor: '',
  citation_style: '',
  submission_notes: '',
};

const toDraft = (j: Journal): Draft => ({
  name_zh: j.name_zh,
  name_en: j.name_en ?? '',
  language: j.language,
  tier: j.tier,
  tier_list_version: j.tier_list_version ?? '',
  journal_group: j.journal_group ?? '',
  sponsor: j.sponsor ?? '',
  citation_style: j.citation_style ?? '',
  submission_notes: j.submission_notes ?? '',
});

const toPayload = (d: Draft) => ({
  name_zh: d.name_zh.trim(),
  name_en: d.name_en.trim() || null,
  language: d.language,
  tier: d.tier,
  tier_list_version: d.tier_list_version.trim() || null,
  journal_group: d.journal_group || null,
  sponsor: d.sponsor.trim() || null,
  citation_style: d.citation_style.trim() || null,
  submission_notes: d.submission_notes.trim() || null,
});

function SkeletonPreview({ text }: { text: string }) {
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

function JournalForm({ initial, onSave, onCancel }: { initial: Draft; onSave: (d: Draft) => Promise<void>; onCancel: () => void }) {
  const [d, setD] = useState(initial);
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof Draft) => (e: Event) => setD({ ...d, [k]: inputValue(e) });
  return (
    <div class="form" style={{ marginTop: '10px' }}>
      <label>中文名 *</label>
      <input value={d.name_zh} onInput={set('name_zh')} />
      <label>英文名</label>
      <input value={d.name_en} onInput={set('name_en')} />
      <label>语言</label>
      <select value={d.language} onChange={set('language')}>
        <option value="zh">中文</option>
        <option value="en">英文</option>
      </select>
      <label>级别</label>
      <select value={d.tier} onChange={set('tier')}>
        {JOURNAL_TIERS.map((t) => (
          <option key={t} value={t}>
            {TIER_LABELS[t]}
          </option>
        ))}
      </select>
      <label>目录版本</label>
      <input value={d.tier_list_version} onInput={set('tier_list_version')} placeholder="如 CSSCI 2025-2026" />
      <label>分组</label>
      <select value={d.journal_group} onChange={set('journal_group')}>
        <option value="">（无）</option>
        {JOURNAL_GROUPS.map((g) => (
          <option key={g} value={g}>
            {GROUP_LABELS[g]}
          </option>
        ))}
      </select>
      <label>主办单位</label>
      <input value={d.sponsor} onInput={set('sponsor')} />
      <label>引注格式</label>
      <textarea value={d.citation_style} onInput={set('citation_style')} placeholder="该刊注释体例要点（页下注/参考文献、文献著录格式等）" />
      <label>投稿备注</label>
      <textarea value={d.submission_notes} onInput={set('submission_notes')} placeholder="字数要求、审稿周期、偏好选题等" />
      <div class="full row">
        <button
          class="primary"
          disabled={!d.name_zh.trim()}
          onClick={async () => {
            try {
              await onSave(d);
            } catch (e) {
              setErr(e instanceof ApiError ? String(e.body.error) : String(e));
            }
          }}
        >
          保存
        </button>
        <button onClick={onCancel}>取消</button>
        {err && <span class="error small">{err}</span>}
      </div>
    </div>
  );
}

function ProfileEditor({
  journalId,
  initial,
  mode,
  onSaved,
  onCancel,
}: {
  journalId: string;
  initial?: JournalProfile | null;
  mode: 'new_version' | 'edit_in_place';
  onSaved: () => void;
  onCancel: () => void;
}) {
  const [summary, setSummary] = useState(initial?.summary ?? '');
  const [structure, setStructure] = useState(initial?.structure_patterns ?? '');
  const [moves, setMoves] = useState(initial?.preferred_moves ?? '');
  const [traits, setTraits] = useState(initial?.stylistic_traits ?? '');
  const [taboos, setTaboos] = useState(initial?.taboos ?? '');
  const [citation, setCitation] = useState(initial?.citation_format ?? '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const save = async () => {
    setSaving(true);
    setErr(null);
    try {
      const payload = {
        based_on_paper_ids: initial?.based_on_paper_ids ?? [],
        summary: summary.trim(),
        structure_patterns: structure.trim() || null,
        preferred_moves: moves.trim() || null,
        stylistic_traits: traits.trim() || null,
        taboos: taboos.trim() || null,
        citation_format: citation.trim() || null,
      };
      if (mode === 'edit_in_place' && initial) {
        await api.patch(`/journal-profiles/${initial.id}`, payload);
      } else {
        await api.post(`/journals/${journalId}/profiles`, payload);
      }
      onSaved();
    } catch (e) {
      setErr(e instanceof ApiError ? String(e.body.error) : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="panel" style={{ background: '#fcfbf9' }}>
      <h3>{mode === 'edit_in_place' && initial ? `修订风格档案 v${initial.version}` : '新建风格档案版本'}</h3>
      {err && <div class="error small" style={{ marginBottom: '8px' }}>{err}</div>}
      <div class="form">
        <label>总体画像 *</label>
        <textarea rows={3} placeholder="该刊的学术定位、核心问题意识与整体行文语域概括" value={summary} onInput={(e) => setSummary(inputValue(e))} />
        <label>篇章结构模式</label>
        <textarea rows={3} placeholder="常见分节结构、各节篇幅占比、小标题命名风格" value={structure} onInput={(e) => setStructure(inputValue(e))} />
        <label>偏好修辞动作</label>
        <textarea rows={3} placeholder="破题切口、文献批判方式、因果递进与页下注商榷偏好" value={moves} onInput={(e) => setMoves(inputValue(e))} />
        <label>句法语域特征</label>
        <textarea rows={3} placeholder="理论抽象度与经验史料平衡、句式节奏与高频连接词" value={traits} onInput={(e) => setTraits(inputValue(e))} />
        <label>该刊忌讳红线</label>
        <textarea rows={2} placeholder="如：忌空泛政策口号、忌教材式按人名罗列综述、忌生硬翻译腔" value={taboos} onInput={(e) => setTaboos(inputValue(e))} />
        <label>注释引文体例</label>
        <textarea rows={2} placeholder="页下注编号方式、首次/再次引用体例、中英文与网络文献著录规范" value={citation} onInput={(e) => setCitation(inputValue(e))} />
        <div class="full row">
          <button class="primary" disabled={saving || !summary.trim()} onClick={save}>
            {saving ? '保存中…' : mode === 'edit_in_place' ? '保存修改' : '发布新版本'}
          </button>
          <button type="button" onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}

function JournalDetailDrawer({
  journalId,
  onClose,
  onChanged,
}: {
  journalId: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [selectedVer, setSelectedVer] = useState<number | null>(null);
  const [secFilter, setSecFilter] = useState('');
  const [editorMode, setEditorMode] = useState<'new_version' | 'edit_in_place' | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const bundle = useAsync(
    () => api.get<JournalProfileBundle>(`/journals/${journalId}/profile${qs({ version: selectedVer })}`),
    [journalId, selectedVer],
  );
  const cards = useAsync(
    () => api.get<{ total: number; items: StyleCard[] }>(`/style-cards${qs({ journal_id: journalId, section_type: secFilter, limit: 30 })}`),
    [journalId, secFilter],
  );

  const b = bundle.data;
  const activeView = b ? (selectedVer ? b.requested_profile : b.current_profile) : null;
  const stats = b?.corpus_stats;

  const reviewProfile = async (profileId: string, status: string, setCurrent?: boolean) => {
    await api.post(`/journal-profiles/${profileId}/review`, { status, set_current: setCurrent });
    bundle.reload();
    onChanged();
  };

  return (
    <div class="panel" style={{ borderColor: 'var(--accent)', borderWidth: '1.5px' }}>
      <Loading error={bundle.error} loading={bundle.loading}>
        {b && (
          <>
            <div class="row between" style={{ marginBottom: '12px' }}>
              <div>
                <h2 style={{ margin: 0 }}>
                  《{b.journal.name_zh}》风格档案与语料库
                  {b.journal.name_en && <span class="muted small" style={{ fontWeight: 400 }}> · {b.journal.name_en}</span>}
                </h2>
                <div class="small muted">
                  {TIER_LABELS[b.journal.tier as keyof typeof TIER_LABELS] ?? b.journal.tier}
                  {b.journal.journal_group ? ` · ${GROUP_LABELS[b.journal.journal_group as keyof typeof GROUP_LABELS]}` : ''}
                  {b.journal.sponsor ? ` · ${b.journal.sponsor}` : ''}
                </div>
              </div>
              <div class="row">
                {!editorMode && (
                  <button onClick={() => setEditorMode('new_version')}>
                    {b.versions.length ? '+ 新建档案版本' : '+ 创建首版风格档案'}
                  </button>
                )}
                <button onClick={onClose}>收起面板</button>
              </div>
            </div>

            {stats && (
              <div class="grid cols-4" style={{ marginBottom: '14px' }}>
                <div class="stat">
                  <div class="n">{stats.paper_count}</div>
                  <div class="l">库内论文（均长 {stats.avg_page_count ?? '—'} 页）</div>
                </div>
                <div class="stat">
                  <div class="n">{stats.deep_read_paper_count}</div>
                  <div class="l">已完成深度解构（已审 {stats.reviewed_paper_count}）</div>
                </div>
                <div class="stat">
                  <div class="n">{stats.theory_model_count}</div>
                  <div class="l">理论因果模型</div>
                </div>
                <div class="stat">
                  <div class="n">{stats.style_card_count}</div>
                  <div class="l">去事实化句法卡（已认可 {stats.approved_card_count}）</div>
                </div>
              </div>
            )}

            {stats && (stats.top_rhetorical_moves.length > 0 || stats.top_paradigms.length > 0) && (
              <div class="panel" style={{ background: '#fcfbf9', marginBottom: '14px' }}>
                <div class="small">
                  {stats.top_rhetorical_moves.length > 0 && (
                    <div class="row" style={{ marginBottom: '6px' }}>
                      <strong class="muted">高频修辞动作：</strong>
                      {stats.top_rhetorical_moves.slice(0, 8).map((m) => (
                        <span class="badge wrap" key={m.move_name}>
                          {m.move_name} · {m.count}（{m.share_pct}%）
                        </span>
                      ))}
                    </div>
                  )}
                  {(stats.top_paradigms.length > 0 || stats.top_methodologies.length > 0) && (
                    <div class="row">
                      <strong class="muted">常见流派与方法：</strong>
                      {stats.top_paradigms.slice(0, 5).map((p) => (
                        <span class="badge wrap active" key={`p-${p.name}`}>
                          {p.name} · {p.count}
                        </span>
                      ))}
                      {stats.top_methodologies.slice(0, 5).map((m) => (
                        <span class="badge wrap triaged" key={`m-${m.name}`}>
                          {m.name} · {m.count}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {b.pending_draft && (
              <div class="notice small">
                <div class="row between">
                  <span>
                    AI 提交了待审核的新版本草稿 <strong>v{b.pending_draft.version}</strong>（{b.pending_draft.client ?? 'AI'}
                    {b.pending_draft.model ? ` · ${b.pending_draft.model}` : ''}），当前生效版本仍为 v{b.current_profile?.version}。
                  </span>
                  <div class="row">
                    <button class="link" onClick={() => setSelectedVer(b.pending_draft!.version)}>
                      查看 v{b.pending_draft.version} 草稿
                    </button>
                    <button
                      class="primary"
                      onClick={() => reviewProfile(b.pending_draft!.id, 'approved', true)}
                    >
                      认可并切换为 v{b.pending_draft.version}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {editorMode && (
              <ProfileEditor
                journalId={journalId}
                initial={activeView ?? b.current_profile}
                mode={editorMode}
                onSaved={() => {
                  setEditorMode(null);
                  setSelectedVer(null);
                  bundle.reload();
                  onChanged();
                }}
                onCancel={() => setEditorMode(null)}
              />
            )}

            {b.versions.length > 0 && (
              <div class="row small" style={{ marginBottom: '10px' }}>
                <span class="muted">档案版本：</span>
                {b.versions.map((v) => {
                  const isSel = activeView?.id === v.id;
                  return (
                    <button
                      key={v.id}
                      class={isSel ? 'primary' : ''}
                      onClick={() => setSelectedVer(v.version)}
                    >
                      v{v.version}
                      {v.is_current ? '（当前）' : ''} · {v.review_status === 'approved' ? '已认可' : v.review_status === 'rejected' ? '已驳回' : '草稿'}
                    </button>
                  );
                })}
              </div>
            )}

            {activeView ? (
              <div class="panel" style={{ marginBottom: '14px' }}>
                <div class="row between small" style={{ marginBottom: '10px' }}>
                  <div class="row">
                    <strong>版本 v{activeView.version}</strong>
                    {activeView.is_current && <span class="badge ok">当前生效</span>}
                    <ReviewBadge status={activeView.review_status} />
                    <span class={`badge wrap ${activeView.created_by}`}>
                      {activeView.created_by === 'ai'
                        ? `${activeView.client ?? 'AI'}${activeView.model ? ` · ${activeView.model}` : ''}`
                        : '用户'}
                    </span>
                    <span class="muted">基于 {activeView.based_on_paper_ids.length} 篇论文</span>
                  </div>
                  <span class="muted">更新于 {fmtTime(activeView.updated_at)}</span>
                </div>
                <div class="kv">
                  <div>总体画像</div>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{activeView.summary || '—'}</div>
                  <div>篇章结构模式</div>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{activeView.structure_patterns || '—'}</div>
                  <div>偏好修辞动作</div>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{activeView.preferred_moves || '—'}</div>
                  <div>句法语域特征</div>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{activeView.stylistic_traits || '—'}</div>
                  <div>忌讳红线</div>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{activeView.taboos || '—'}</div>
                  <div>引注体例细则</div>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{activeView.citation_format || '—'}</div>
                </div>
                <div class="row small" style={{ marginTop: '12px' }}>
                  {activeView.review_status !== 'approved' && (
                    <button class="primary" onClick={() => reviewProfile(activeView.id, 'approved', true)}>
                      认可并设为当前版本
                    </button>
                  )}
                  {activeView.review_status === 'approved' && !activeView.is_current && (
                    <button class="primary" onClick={() => reviewProfile(activeView.id, 'approved', true)}>
                      切换此版本为当前生效
                    </button>
                  )}
                  {activeView.review_status !== 'rejected' && (
                    <button class="danger" onClick={() => reviewProfile(activeView.id, 'rejected', false)}>
                      驳回
                    </button>
                  )}
                  <button onClick={() => setEditorMode('edit_in_place')}>编辑此版本</button>
                </div>
              </div>
            ) : (
              !editorMode && (
                <div class="panel muted">
                  尚未建立该刊的风格档案。在 AI 客户端中直接说「归纳一下《{b.journal.name_zh}》的期刊风格档案」，或点击右上角手动创建。
                </div>
              )
            )}

            <div class="row between" style={{ margin: '14px 0 8px' }}>
              <h3 style={{ margin: 0 }}>该刊去事实化文法卡片（{cards.data?.total ?? 0}）</h3>
              <select value={secFilter} onChange={(e) => setSecFilter(inputValue(e))}>
                <option value="">全部模块</option>
                {SECTION_TYPES.map((s) => (
                  <option key={s} value={s}>
                    {SECTION_LABELS[s]}
                  </option>
                ))}
              </select>
            </div>
            <Loading error={cards.error} loading={cards.loading}>
              {(cards.data?.items ?? []).length ? (
                <div>
                  {(cards.data?.items ?? []).map((c) => (
                    <div class="panel" key={c.id} style={{ padding: '12px 14px', marginBottom: '10px' }}>
                      <div class="row between small">
                        <div class="row">
                          <span class="badge triaged">
                            {SECTION_LABELS[c.section_type as keyof typeof SECTION_LABELS] ?? c.section_type}
                          </span>
                          {c.move_name && <span class="badge wrap">{c.move_name}</span>}
                          <a href={`#/papers/${c.paper_id}?tab=style`} class="muted">
                            《{c.paper_title}》{c.pub_year ?? ''}
                          </a>
                        </div>
                        <div class="row">
                          <ReviewBadge status={c.review_status} />
                          <button
                            class="link"
                            onClick={async () => {
                              await copyText(c.abstract_skeleton);
                              setCopiedId(c.id);
                              setTimeout(() => setCopiedId(null), 1500);
                            }}
                          >
                            {copiedId === c.id ? '已复制' : '复制骨架'}
                          </button>
                        </div>
                      </div>
                      <SkeletonPreview text={c.abstract_skeleton} />
                      {c.connectors.length > 0 && (
                        <div class="row small">
                          {c.connectors.map((cn, idx) => (
                            <span class="connector-chip" key={idx}>
                              {cn}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <div class="muted small">该刊当前筛选条件下暂无文法卡片。</div>
              )}
            </Loading>

            {stats && stats.papers.length > 0 && (
              <div style={{ marginTop: '14px' }}>
                <h3>该刊已入库论文（{stats.papers.length}）</h3>
                <ul class="list-plain small">
                  {stats.papers.slice(0, 15).map((p) => (
                    <li key={p.id} class="row between">
                      <a href={`#/papers/${p.id}`}>
                        {p.title}
                        {p.pub_year ? `（${p.pub_year}${p.issue ? `/${p.issue}` : ''}）` : ''}
                      </a>
                      <StatusBadge status={p.status} />
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </Loading>
    </div>
  );
}

function CompareJournalsPanel({ journals }: { journals: Journal[] }) {
  const withPapers = journals.filter((j) => (j.paper_count ?? 0) > 0);
  const defaultA = withPapers[0]?.id ?? journals[0]?.id ?? '';
  const defaultB = withPapers[1]?.id ?? journals[1]?.id ?? '';
  const [j1, setJ1] = useState(defaultA);
  const [j2, setJ2] = useState(defaultB);
  const [j3, setJ3] = useState('');
  const [section, setSection] = useState('');
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [res, setRes] = useState<JournalComparisonResult | null>(null);

  const runCompare = async () => {
    const picked = [...new Set([j1, j2, j3].filter(Boolean))];
    if (picked.length < 2) {
      setErr('请至少选择 2 本不同的期刊进行对比。');
      return;
    }
    setLoading(true);
    setErr(null);
    try {
      const r = await api.post<JournalComparisonResult>('/journals/compare', {
        journals: picked,
        ...(section ? { section_type: section } : {}),
      });
      setRes(r);
    } catch (e) {
      setErr(e instanceof ApiError ? String(e.body.error) : String(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <>
      <div class="panel">
        <h2>跨刊风格与语料对比工作台</h2>
        <p class="small muted">
          基于库内各刊真实精读论文、修辞动作分布、代表性去事实化句法骨架与已沉淀的期刊风格档案，横向对比不同期刊在结构与行文偏好上的差异。
        </p>
        <div class="row" style={{ flexWrap: 'wrap' }}>
          <select value={j1} onChange={(e) => setJ1(inputValue(e))}>
            <option value="">选择期刊 A…</option>
            {journals.map((j) => (
              <option key={j.id} value={j.id}>
                {j.name_zh}（{j.paper_count ?? 0}篇 / {j.card_count ?? 0}卡）
              </option>
            ))}
          </select>
          <select value={j2} onChange={(e) => setJ2(inputValue(e))}>
            <option value="">选择期刊 B…</option>
            {journals.map((j) => (
              <option key={j.id} value={j.id}>
                {j.name_zh}（{j.paper_count ?? 0}篇 / {j.card_count ?? 0}卡）
              </option>
            ))}
          </select>
          <select value={j3} onChange={(e) => setJ3(inputValue(e))}>
            <option value="">（可选）期刊 C…</option>
            {journals.map((j) => (
              <option key={j.id} value={j.id}>
                {j.name_zh}（{j.paper_count ?? 0}篇 / {j.card_count ?? 0}卡）
              </option>
            ))}
          </select>
          <select value={section} onChange={(e) => setSection(inputValue(e))}>
            <option value="">全部章节模块</option>
            {SECTION_TYPES.map((s) => (
              <option key={s} value={s}>
                聚焦：{SECTION_LABELS[s]}
              </option>
            ))}
          </select>
          <button class="primary" disabled={loading} onClick={runCompare}>
            {loading ? '对比分析中…' : '对比期刊差异'}
          </button>
        </div>
        {err && <div class="error small" style={{ marginTop: '8px' }}>{err}</div>}
      </div>

      {res && (
        <div class="grid cols-2">
          {res.journals.map((item) => (
            <div class="panel" key={item.journal.id}>
              <div class="row between">
                <h2 style={{ margin: 0 }}>《{item.journal.name_zh}》</h2>
                <span class="badge wrap">
                  {TIER_LABELS[item.journal.tier as keyof typeof TIER_LABELS] ?? item.journal.tier}
                  {item.journal.group ? ` · ${GROUP_LABELS[item.journal.group as keyof typeof GROUP_LABELS]}` : ''}
                </span>
              </div>
              <div class="small muted" style={{ margin: '4px 0 10px' }}>
                库内 {item.corpus_metrics.paper_count} 篇（均长 {item.corpus_metrics.avg_page_count ?? '—'} 页） ·{' '}
                {item.corpus_metrics.theory_model_count} 个理论模型 · {item.corpus_metrics.style_card_count} 张句法卡
              </div>

              {item.profile ? (
                <div class="kv" style={{ marginBottom: '12px' }}>
                  <div>档案画像 (v{item.profile.version})</div>
                  <div class="small" style={{ whiteSpace: 'pre-wrap' }}>{item.profile.summary || '—'}</div>
                  <div>结构偏好</div>
                  <div class="small" style={{ whiteSpace: 'pre-wrap' }}>{item.profile.structure_patterns || '—'}</div>
                  <div>语域特征</div>
                  <div class="small" style={{ whiteSpace: 'pre-wrap' }}>{item.profile.stylistic_traits || '—'}</div>
                  <div>忌讳红线</div>
                  <div class="small" style={{ whiteSpace: 'pre-wrap' }}>{item.profile.taboos || '—'}</div>
                </div>
              ) : (
                <div class="muted small" style={{ marginBottom: '10px' }}>
                  （尚未建立文字版风格档案，以下展示实时语料统计与卡片样本）
                </div>
              )}

              {item.corpus_metrics.focused_moves.length > 0 && (
                <div style={{ marginBottom: '10px' }}>
                  <div class="small muted" style={{ marginBottom: '4px' }}>
                    {res.focus.section_label ? `「${res.focus.section_label}」高频修辞动作：` : '全篇高频修辞动作：'}
                  </div>
                  <div class="row">
                    {item.corpus_metrics.focused_moves.map((m) => (
                      <span class="badge wrap" key={m.move_name}>
                        {m.move_name} · {m.count}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {item.representative_skeletons.length > 0 && (
                <div>
                  <div class="small muted">代表性去事实化句法骨架：</div>
                  {item.representative_skeletons.map((sk) => (
                    <div key={sk.id} style={{ marginTop: '6px' }}>
                      <div class="small muted">
                        [{SECTION_LABELS[sk.section_type as keyof typeof SECTION_LABELS] ?? sk.section_type}] {sk.rhetorical_move ?? ''}
                      </div>
                      <SkeletonPreview text={sk.abstract_skeleton} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

export function Journals() {
  const list = useAsync(() => api.get<Journal[]>('/journals'), []);
  const [viewMode, setViewMode] = useState<'list' | 'compare'>('list');
  const [editing, setEditing] = useState<string | null>(null);
  const [selectedJournalId, setSelectedJournalId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const groups = (list.data ?? []).reduce<Record<string, Journal[]>>((m, j) => ((m[j.tier] ??= []).push(j), m), {});

  return (
    <>
      <div class="row between">
        <h1>期刊与风格档案</h1>
        <div class="row">
          {viewMode === 'list' && (
            <button class="primary" onClick={() => setAdding(true)}>
              新增期刊
            </button>
          )}
        </div>
      </div>

      <div class="tabs">
        <button class={viewMode === 'list' ? 'active' : ''} onClick={() => setViewMode('list')}>
          期刊目录与风格档案
        </button>
        <button class={viewMode === 'compare' ? 'active' : ''} onClick={() => setViewMode('compare')}>
          跨刊风格对比工作台
        </button>
      </div>

      {viewMode === 'compare' ? (
        <Loading error={list.error} loading={list.loading}>
          <CompareJournalsPanel journals={list.data ?? []} />
        </Loading>
      ) : (
        <>
          <div class="notice small">
            期刊是一级分类：不同期刊在篇章结构、因果机制颗粒度、文法修辞与引注体例上的偏好不同。点击任意期刊右侧「风格档案与卡片」可浏览或审核多版本风格档案。
          </div>

          {selectedJournalId && (
            <JournalDetailDrawer
              key={selectedJournalId}
              journalId={selectedJournalId}
              onClose={() => setSelectedJournalId(null)}
              onChanged={() => list.reload()}
            />
          )}

          {adding && (
            <div class="panel">
              <h2>新增期刊</h2>
              <JournalForm
                initial={empty}
                onCancel={() => setAdding(false)}
                onSave={async (d) => {
                  await api.post('/journals', toPayload(d));
                  setAdding(false);
                  list.reload();
                }}
              />
            </div>
          )}

          <Loading error={list.error} loading={list.loading}>
            {JOURNAL_TIERS.filter((t) => groups[t]?.length).map((tier) => (
              <div class="panel" key={tier}>
                <h2>
                  {TIER_LABELS[tier]}（{groups[tier]!.length}）
                </h2>
                <TableScroll>
                <table>
                  <thead>
                    <tr>
                      <th>名称</th>
                      <th>分组</th>
                      <th>主办单位</th>
                      <th>论文数</th>
                      <th>文法卡</th>
                      <th>风格档案</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {groups[tier]!.map((j) =>
                      editing === j.id ? (
                        <tr key={j.id}>
                          <td colSpan={7}>
                            <JournalForm
                              initial={toDraft(j)}
                              onCancel={() => setEditing(null)}
                              onSave={async (d) => {
                                await api.patch(`/journals/${j.id}`, toPayload(d));
                                setEditing(null);
                                list.reload();
                              }}
                            />
                          </td>
                        </tr>
                      ) : (
                        <tr key={j.id}>
                          <td>
                            <strong>{j.name_zh}</strong>
                            {j.name_en && <div class="small muted">{j.name_en}</div>}
                          </td>
                          <td class="small">{j.journal_group ? GROUP_LABELS[j.journal_group as keyof typeof GROUP_LABELS] : ''}</td>
                          <td class="small muted">{j.sponsor}</td>
                          <td>{j.paper_count ? <a href={`#/papers?journal_id=${j.id}`}>{j.paper_count}</a> : <span class="muted">0</span>}</td>
                          <td>{j.card_count ? <span>{j.card_count}</span> : <span class="muted">0</span>}</td>
                          <td class="small">
                            {j.current_profile_version ? (
                              <span class="row small">
                                <span class="mono">v{j.current_profile_version}</span>
                                {j.current_profile_status && <ReviewBadge status={j.current_profile_status} />}
                              </span>
                            ) : (
                              <span class="muted">未建档</span>
                            )}
                          </td>
                          <td class="row small" style={{ justifyContent: 'flex-end' }}>
                            <button
                              class="link"
                              onClick={() => {
                                setSelectedJournalId(j.id);
                                window.scrollTo({ top: 0, behavior: 'smooth' });
                              }}
                            >
                              风格档案与卡片
                            </button>
                            <span class="muted">·</span>
                            <button class="link" onClick={() => setEditing(j.id)}>
                              编辑信息
                            </button>
                          </td>
                        </tr>
                      ),
                    )}
                  </tbody>
                </table>
                </TableScroll>
              </div>
            ))}
          </Loading>
        </>
      )}
    </>
  );
}
