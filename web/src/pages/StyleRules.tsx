import { useEffect, useState } from 'preact/hooks';
import {
  BUILTIN_DETECTOR_IDS,
  BUILTIN_DETECTOR_META,
  compileKeywordsToRegexDetector,
  inferDetectorFromStatement,
  validateRegexDetector,
  type BuiltinDetectorId,
} from '../../../src/domain/style-detectors';
import { SECTION_LABELS, SECTION_TYPES, type SectionType } from '../../../src/shared/constants';
import {
  api,
  styleApi,
  type Journal,
  type StyleAdjudication,
  type StyleConflictCase,
  type StyleConsolidateResult,
  type StyleDetectorSpec,
  type StyleExemplar,
  type StyleReviewAction,
  type StyleRuleCreateInput,
  type StyleRuleKind,
  type StyleRuleListItem,
  type StyleRuleStatus,
  type StyleScopeLevel,
  type StyleSeverity,
  type StyleVerdict,
  type WritingProjectListItem,
} from '../api';
import { fmtTime, inputValue, Loading, useAsync } from '../components/ui';

// ---------------------------------------------------------------------------
// 标签与小工具
// ---------------------------------------------------------------------------

const SCOPE_ORDER: StyleScopeLevel[] = ['global', 'language', 'section_type', 'journal', 'journal_section', 'project'];
const SCOPE_GROUP_LABELS: Record<StyleScopeLevel, string> = {
  global: '全部写作',
  language: '中文写作',
  section_type: '章节',
  journal: '期刊',
  journal_section: '期刊·章节',
  project: '项目',
};
const STATUS_ORDER: StyleRuleStatus[] = ['candidate', 'active', 'narrowed', 'retired', 'rejected'];
const STATUS_LABELS: Record<StyleRuleStatus, string> = {
  candidate: '候选',
  active: '生效',
  narrowed: '已收窄',
  retired: '已停用',
  rejected: '已驳回',
};
const STATUS_BADGE: Record<StyleRuleStatus, string> = {
  candidate: 'draft',
  active: 'active',
  narrowed: 'triaged',
  retired: '',
  rejected: 'rejected',
};
const KIND_LABELS: Record<StyleRuleKind, string> = { avoid: '避免', prefer: '偏好', structure: '章法', lexicon: '术语' };
const SEVERITY_LABELS: Record<StyleSeverity, string> = { hint: '提示级', warn: '告警级' };
const SUPPRESSION_LABELS = ['0 情境提示', '1 告警', '2 强抑制·你已多次否定'] as const;
const SUPPRESSION_BADGE = ['', 'warn', 'bad'] as const;
const VERDICT_LABELS: Record<StyleVerdict, string> = {
  allowed_here: '这里可以写',
  disallowed_here: '这里不能写',
  never: '任何情况都不能写',
};
const VERDICT_BADGE: Record<StyleVerdict, string> = { allowed_here: 'ok', disallowed_here: 'warn', never: 'bad' };
const ORIGIN_LABELS: Record<string, string> = {
  user_correction: 'Jasmine 纠偏',
  user_edit: 'Jasmine 亲手改写',
  user_endorsement: 'Jasmine 认可',
  journal_profile: '期刊档案',
  corpus_mined: '语料挖掘',
  system_builtin: '内置检测',
};
const EXEMPLAR_STATUS_LABELS: Record<StyleExemplar['status'], string> = { candidate: '候选', gold: '范例', rejected: '已驳回' };
const EXEMPLAR_STATUS_BADGE: Record<StyleExemplar['status'], string> = { candidate: 'draft', gold: 'ok', rejected: 'rejected' };
const AUTHOR_LABELS: Record<StyleExemplar['author_of_after'], string> = {
  user: '你亲手改写',
  ai_approved: 'AI 改写·你已认可',
  ai: 'AI 改写',
};

const secLabel = (s: string | null | undefined) => (s ? (SECTION_LABELS[s as SectionType] ?? s) : '');
const isSectionType = (s: string | null | undefined): s is SectionType => Boolean(s) && (SECTION_TYPES as readonly string[]).includes(s!);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const needsJournal = (l: StyleScopeLevel) => l === 'journal' || l === 'journal_section';
const needsSection = (l: StyleScopeLevel) => l === 'section_type' || l === 'journal_section';
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 原句中把检测命中的片段加粗。 */
export function splitHighlightedParts(text: string, matched: string[]): string[] {
  const terms = [...new Set(matched.map((m) => m.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!terms.length) return [text];
  return text.split(new RegExp(`(${terms.map(escapeRe).join('|')})`, 'g'));
}

function Highlighted({ text, matched }: { text: string; matched: string[] }) {
  const parts = splitHighlightedParts(text, matched);
  if (parts.length === 1) return <>{text}</>;
  return (
    <>
      {parts.map((p, i) =>
        i % 2 === 1 ? (
          <strong key={i} style={{ background: '#fbe3a6', padding: '0 1px' }}>
            {p}
          </strong>
        ) : (
          p
        ),
      )}
    </>
  );
}

function sourceLine(x: { journal?: string | null; paper_title?: string | null; section_label?: string | null; printed_page?: string | null; pdf_page?: number | null }) {
  const page = x.printed_page ? `第 ${x.printed_page} 页` : x.pdf_page ? `PDF 第 ${x.pdf_page} 页` : '';
  const head = `${x.journal ? `《${x.journal}》` : ''}${x.paper_title ?? ''}`;
  return [head, x.section_label, page].filter(Boolean).join(' · ');
}

// ---------------------------------------------------------------------------
// 页面
// ---------------------------------------------------------------------------

export function StyleRules() {
  const [status, setStatus] = useState('live');
  const [origin, setOrigin] = useState('');
  const [q, setQ] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [consolidated, setConsolidated] = useState<StyleConsolidateResult | null>(null);
  const [busy, setBusy] = useState<'consolidate' | 'baselines' | null>(null);

  const listReq = useAsync(
    () => styleApi.listRules({ status, origin: origin || undefined, q: q.trim() || undefined, limit: 300 }),
    [status, origin, q],
  );
  const digestReq = useAsync(() => styleApi.digest(), []);
  const journalsReq = useAsync(() => api.get<Journal[]>('/journals'), []);
  const projectsReq = useAsync(() => api.get<WritingProjectListItem[]>('/projects'), []);
  const candidatesReq = useAsync(() => styleApi.listExemplars({ status: 'candidate', limit: 30 }), []);

  const reloadAll = async () => {
    await Promise.all([listReq.reload(), digestReq.reload(), candidatesReq.reload()]);
  };

  const runConsolidate = async () => {
    setErrMsg(null);
    setBusy('consolidate');
    try {
      setConsolidated(await styleApi.consolidate());
    } catch (e) {
      setErrMsg(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const runBaselines = async () => {
    setErrMsg(null);
    setMsg(null);
    setBusy('baselines');
    try {
      const r = await styleApi.recomputeBaselines();
      setMsg(`已扫描 ${r.papers_scanned} 篇已精读论文，更新 ${r.baselines.length} 组「期刊 × 章节」文风基线。`);
      await listReq.reload();
    } catch (e) {
      setErrMsg(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const rules = listReq.data?.rules ?? [];
  const statementOf = (id: string) => rules.find((r) => r.id === id)?.statement ?? id;
  const digest = digestReq.data;
  const pendingConflicts = (digest?.conflicts_awaiting_adjudication ?? []).reduce((s, c) => s + c.unadjudicated_cards, 0);

  return (
    <div>
      <div class="row between" style={{ marginBottom: '12px', alignItems: 'flex-start' }}>
        <div>
          <h1 style={{ marginBottom: '4px' }}>行文规则</h1>
          <div class="muted small">
            你的纠偏、亲手改写与认可沉淀为“情境 + 用法 + 例外”的行文规则。规则与库内期刊写法冲突时，在「库内冲突样本」里逐条裁决适用情境。
          </div>
        </div>
        <div class="row">
          <button class="primary" onClick={() => setShowNew(!showNew)}>
            {showNew ? '收起新建' : '新建规则'}
          </button>
          <button disabled={busy !== null} onClick={() => void runConsolidate()}>
            {busy === 'consolidate' ? '整理中…' : '整理行文记忆'}
          </button>
          <button disabled={busy !== null} onClick={() => void runBaselines()}>
            {busy === 'baselines' ? '重算中…' : '重算文风基线'}
          </button>
        </div>
      </div>

      {digest && (
        <div class="grid cols-4" style={{ marginBottom: '16px' }}>
          <div class="stat">
            <div class="n">{digest.active_total}</div>
            <div class="l">生效 / 已收窄的个人规则</div>
          </div>
          <div class="stat">
            <div class="n">{digest.pending_candidates.length}</div>
            <div class="l">候选规则（待确认作用域）</div>
          </div>
          <div class="stat alert">
            <div class="n">{digest.suppressed.length}</div>
            <div class="l">强抑制（你已多次否定）</div>
          </div>
          <div class="stat">
            <div class="n">{pendingConflicts}</div>
            <div class="l">待裁决的库内冲突卡片</div>
          </div>
        </div>
      )}

      {msg && <div class="notice small">{msg}</div>}
      {errMsg && (
        <div class="notice small error" style={{ borderColor: '#f0c6c2' }}>
          {errMsg}
        </div>
      )}

      {consolidated && (
        <ConsolidatePanel result={consolidated} statementOf={statementOf} onClose={() => setConsolidated(null)} />
      )}

      {showNew && (
        <NewRuleForm
          journals={journalsReq.data ?? []}
          projects={projectsReq.data ?? []}
          onCancel={() => setShowNew(false)}
          onCreated={async (text) => {
            setShowNew(false);
            setMsg(text);
            await reloadAll();
          }}
        />
      )}

      <div class="panel">
        <div class="row">
          <select value={status} onChange={(e) => setStatus(inputValue(e))}>
            <option value="live">在用（候选 + 生效 + 已收窄）</option>
            {STATUS_ORDER.map((s) => (
              <option key={s} value={s}>
                {STATUS_LABELS[s]}
              </option>
            ))}
            <option value="all">全部状态</option>
          </select>
          <select value={origin} onChange={(e) => setOrigin(inputValue(e))}>
            <option value="">全部来源</option>
            {Object.entries(ORIGIN_LABELS).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </select>
          <input class="grow" placeholder="检索规则表述或你的原话…" value={q} onInput={(e) => setQ(inputValue(e))} />
          <span class="muted small">共 {listReq.data?.count ?? 0} 条</span>
        </div>
      </div>

      <Loading error={listReq.error} loading={listReq.loading && !listReq.data}>
        {rules.length === 0 && <div class="panel muted small">当前筛选下暂无行文规则。</div>}
        {SCOPE_ORDER.map((level) => {
          const group = rules
            .filter((r) => r.scope_level === level)
            .sort((a, b) => STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || b.priority - a.priority);
          if (!group.length) return null;
          return (
            <div key={level} class="panel">
              <h2>
                {SCOPE_GROUP_LABELS[level]} <span class="muted small">（{group.length}）</span>
              </h2>
              <div class="case-list">
                {group.map((r) => (
                  <RuleCard
                    key={r.id}
                    rule={r}
                    journals={journalsReq.data ?? []}
                    onChanged={async (text) => {
                      if (text) setMsg(text);
                      await reloadAll();
                    }}
                  />
                ))}
              </div>
            </div>
          );
        })}
      </Loading>

      <div class="panel">
        <h2>待整理的改写对（候选）</h2>
        <div class="muted small" style={{ marginBottom: '8px' }}>
          由你在线修改分节稿或 AI 修订后自动差分得到。补写病因与去事实化骨架后设为范例，写作时才会作为正反例注入（跨项目只注入骨架）。
        </div>
        <Loading error={candidatesReq.error} loading={candidatesReq.loading && !candidatesReq.data}>
          <ExemplarList items={candidatesReq.data?.items ?? []} onChanged={() => void reloadAll()} empty="暂无候选改写对。" />
        </Loading>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 整理行文记忆
// ---------------------------------------------------------------------------

function ConsolidatePanel({
  result,
  statementOf,
  onClose,
}: {
  result: StyleConsolidateResult;
  statementOf: (id: string) => string;
  onClose: () => void;
}) {
  const empty =
    !result.duplicates.length &&
    !result.kind_conflicts.length &&
    !result.stale_rules.length &&
    !result.narrowing_proposals.length &&
    !result.candidates_awaiting_scope.length;
  return (
    <div class="panel">
      <div class="row between" style={{ marginBottom: '8px' }}>
        <h2 style={{ margin: 0 }}>行文记忆整理结果</h2>
        <button onClick={onClose}>收起</button>
      </div>
      {empty && <div class="muted small">规则库内没有重复、矛盾、长期闲置或需要收窄的条目。</div>}
      {result.duplicates.length > 0 && (
        <>
          <h3>近义重复（{result.duplicates.length}）</h3>
          <ul class="list-plain small">
            {result.duplicates.map((d) => (
              <li key={`${d.a}-${d.b}`}>
                「{d.a_statement}」 ↔ 「{d.b_statement}」 <span class="muted">相似度 {d.similarity}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {result.kind_conflicts.length > 0 && (
        <>
          <h3 style={{ marginTop: '10px' }}>同作用域“避免 / 偏好”可能矛盾（{result.kind_conflicts.length}）</h3>
          <ul class="list-plain small">
            {result.kind_conflicts.map((k) => (
              <li key={`${k.avoid}-${k.prefer}`}>
                避免「{statementOf(k.avoid)}」 ↔ 偏好「{statementOf(k.prefer)}」
                <div class="muted">{k.note}</div>
              </li>
            ))}
          </ul>
        </>
      )}
      {result.narrowing_proposals.length > 0 && (
        <>
          <h3 style={{ marginTop: '10px' }}>建议收窄（{result.narrowing_proposals.length}）</h3>
          <ul class="list-plain small">
            {result.narrowing_proposals.map((n) => (
              <li key={n.id}>
                「{n.statement}」
                <div class="muted">
                  带告警仍获认可 {n.overridden} 次 · 这里可以写 {n.allowed_here} · 坚决不写 {n.firm_never}
                  {n.exempt_section_types.length > 0 && ` · 豁免章节：${n.exempt_section_types.map(secLabel).join('、')}`}
                </div>
                <div class="muted">{n.suggestion}</div>
              </li>
            ))}
          </ul>
        </>
      )}
      {result.stale_rules.length > 0 && (
        <>
          <h3 style={{ marginTop: '10px' }}>60 天未触发（{result.stale_rules.length}）</h3>
          <ul class="list-plain small">
            {result.stale_rules.map((s) => (
              <li key={s.id}>
                「{s.statement}」 <span class="muted">建立于 {fmtTime(s.created_at)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {result.candidates_awaiting_scope.length > 0 && (
        <>
          <h3 style={{ marginTop: '10px' }}>候选规则待确认作用域（{result.candidates_awaiting_scope.length}）</h3>
          <ul class="list-plain small">
            {result.candidates_awaiting_scope.map((c) => (
              <li key={c.id}>
                「{c.statement}」 <span class="muted">{c.scope}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 新建规则
// ---------------------------------------------------------------------------

type UserOrigin = NonNullable<StyleRuleCreateInput['origin']>;

function ScopeFields({
  level,
  journalId,
  sectionType,
  journals,
  onJournal,
  onSection,
}: {
  level: StyleScopeLevel;
  journalId: string;
  sectionType: string;
  journals: Journal[];
  onJournal: (v: string) => void;
  onSection: (v: string) => void;
}) {
  return (
    <>
      {needsJournal(level) && (
        <>
          <label>期刊 *</label>
          <select value={journalId} onChange={(e) => onJournal(inputValue(e))}>
            <option value="">请选择期刊</option>
            {journals.map((j) => (
              <option key={j.id} value={j.id}>
                {j.name_zh}
              </option>
            ))}
          </select>
        </>
      )}
      {needsSection(level) && (
        <>
          <label>章节类型 *</label>
          <select value={sectionType} onChange={(e) => onSection(inputValue(e))}>
            <option value="">请选择章节</option>
            {SECTION_TYPES.map((s) => (
              <option key={s} value={s}>
                {SECTION_LABELS[s]}
              </option>
            ))}
          </select>
        </>
      )}
    </>
  );
}

type DetectorMode = 'auto' | 'keywords' | 'builtin' | 'regex' | 'none';

function describeDetectorBadge(det: StyleDetectorSpec | null | undefined): {
  label: string;
  detail: string;
  badgeClass: string;
} {
  if (!det) {
    return {
      label: '语义/结构规范·写前注入',
      detail: '高阶语义、立场或篇章结构规范，已在分节简报与改写约束中注入生效，不作字面机械扫描',
      badgeClass: '',
    };
  }
  if (det.type === 'builtin') {
    const meta = BUILTIN_DETECTOR_META[det.id as BuiltinDetectorId];
    const minWin = typeof det.params?.min_in_window === 'number' ? det.params.min_in_window : 1;
    const vagueWin = typeof det.params?.vague_min_in_window === 'number' ? det.params.vague_min_in_window : 1;
    const suffix = minWin > 1 ? `·密集≥${minWin}处` : vagueWin > 1 ? `·含混指代密集≥${vagueWin}处` : '';
    return {
      label: `内置检测：${meta?.label ?? det.id}${suffix}`,
      detail: meta?.description ?? det.id,
      badgeClass: 'triaged',
    };
  }
  const shortLabel = det.label?.trim() || (det.pattern.length > 18 ? `${det.pattern.slice(0, 18)}…` : det.pattern);
  const winSuffix = det.min_in_window && det.min_in_window > 1 ? `·密集≥${det.min_in_window}处` : '';
  return {
    label: `词句检测：${shortLabel}${winSuffix}`,
    detail: `匹配模式：${det.pattern}${det.min_in_window && det.min_in_window > 1 ? `（${det.window_chars ?? 320} 字窗口内 ≥${det.min_in_window} 处触发）` : ''}`,
    badgeClass: 'triaged',
  };
}

export function buildDetectorSpecFromForm(args: {
  mode: DetectorMode;
  statement: string;
  kind: StyleRuleKind;
  keywordsText: string;
  builtinId: BuiltinDetectorId;
  regexPattern: string;
  detectorLabel: string;
  minInWindow?: number | null;
  windowChars?: number | null;
  initialDetector?: StyleDetectorSpec | null;
}): { ok: true; spec: StyleDetectorSpec | null | undefined } | { ok: false; error: string } {
  const { mode, statement, kind, keywordsText, builtinId, regexPattern, detectorLabel, initialDetector } = args;
  const minInWindow =
    typeof args.minInWindow === 'number' && Number.isInteger(args.minInWindow) && args.minInWindow >= 1 && args.minInWindow <= 20
      ? args.minInWindow
      : undefined;
  const windowChars =
    typeof args.windowChars === 'number' && Number.isInteger(args.windowChars) && args.windowChars >= 40 && args.windowChars <= 2000
      ? args.windowChars
      : undefined;
  const clearMinWindow = args.minInWindow === null || args.minInWindow === 1;
  const windowPatch =
    minInWindow && minInWindow > 1
      ? { min_in_window: minInWindow, window_chars: windowChars ?? 320 }
      : {};
  if (mode === 'none') return { ok: true, spec: null };
  if (mode === 'auto') {
    const inferred = inferDetectorFromStatement(statement.trim(), kind) as StyleDetectorSpec | null;
    return { ok: true, spec: inferred };
  }
  if (mode === 'builtin') {
    const keepParams =
      initialDetector?.type === 'builtin' && initialDetector.id === builtinId && initialDetector.params
        ? { ...initialDetector.params }
        : {};
    if (clearMinWindow) {
      delete keepParams.min_in_window;
      delete keepParams.window_chars;
    }
    const params = {
      ...keepParams,
      ...(minInWindow && minInWindow > 1 ? { min_in_window: minInWindow } : {}),
      ...(windowChars && !clearMinWindow ? { window_chars: windowChars } : {}),
    };
    return {
      ok: true,
      spec: Object.keys(params).length ? { type: 'builtin', id: builtinId, params } : { type: 'builtin', id: builtinId },
    };
  }
  if (mode === 'keywords') {
    const compiled = compileKeywordsToRegexDetector(keywordsText, detectorLabel.trim() || '词句匹配检测');
    if (!compiled) {
      return {
        ok: false,
        error: '请填写至少一个禁用词（2 字以上）或带“……”的句式模板（编译总长 ≤200 字符），多项用顿号“、”分隔。',
      };
    }
    return { ok: true, spec: compiled.type === 'regex' ? { ...compiled, ...windowPatch } : compiled };
  }
  const pat = regexPattern.trim();
  if (!pat) return { ok: false, error: '请填写正则表达式模式。' };
  const why = validateRegexDetector(pat);
  if (why) return { ok: false, error: `正则校验未通过：${why}` };
  const sameInitialRegex = initialDetector?.type === 'regex' && initialDetector.pattern === pat;
  const keepFlags = sameInitialRegex && initialDetector.flags ? initialDetector.flags : undefined;
  const keepMinWin = clearMinWindow
    ? undefined
    : (minInWindow ?? (initialDetector?.type === 'regex' && initialDetector.min_in_window ? initialDetector.min_in_window : undefined));
  const keepWinChars = clearMinWindow
    ? undefined
    : (windowChars ?? (initialDetector?.type === 'regex' && initialDetector.window_chars ? initialDetector.window_chars : undefined));
  return {
    ok: true,
    spec: {
      type: 'regex',
      pattern: pat,
      ...(keepFlags ? { flags: keepFlags } : {}),
      ...(detectorLabel.trim() ? { label: detectorLabel.trim() } : {}),
      ...(keepMinWin && keepMinWin > 1 ? { min_in_window: keepMinWin } : {}),
      ...(keepWinChars && keepMinWin && keepMinWin > 1 ? { window_chars: keepWinChars } : {}),
    },
  };
}

function DetectorFields({
  mode,
  onMode,
  statement,
  kind,
  keywordsText,
  onKeywordsText,
  builtinId,
  onBuiltinId,
  regexPattern,
  onRegexPattern,
  detectorLabel,
  onDetectorLabel,
  minInWindow,
  onMinInWindow,
  windowChars,
  onWindowChars,
}: {
  mode: DetectorMode;
  onMode: (m: DetectorMode) => void;
  statement: string;
  kind: StyleRuleKind;
  keywordsText: string;
  onKeywordsText: (v: string) => void;
  builtinId: BuiltinDetectorId;
  onBuiltinId: (v: BuiltinDetectorId) => void;
  regexPattern: string;
  onRegexPattern: (v: string) => void;
  detectorLabel: string;
  onDetectorLabel: (v: string) => void;
  minInWindow: string;
  onMinInWindow: (v: string) => void;
  windowChars: string;
  onWindowChars: (v: string) => void;
}) {
  const autoPreview = inferDetectorFromStatement(statement.trim(), kind) as StyleDetectorSpec | null;
  const autoBadge = describeDetectorBadge(autoPreview);
  const compiledPreview =
    mode === 'keywords' && keywordsText.trim()
      ? compileKeywordsToRegexDetector(keywordsText, detectorLabel.trim() || '词句匹配检测')
      : null;

  return (
    <>
      <label>检测方式</label>
      <div>
        <select value={mode} onChange={(e) => onMode(inputValue(e) as DetectorMode)}>
          <option value="auto">自动识别（推荐：从规则表述自动匹配检测器；高阶原则不作字面扫描）</option>
          <option value="keywords">禁用词表 / 句式模板（顿号分隔，免写正则，支持“……”占位）</option>
          <option value="builtin">内置专用检测器（首都借代 / 双引号抽象词 / 排比并列等）</option>
          <option value="regex">自定义安全正则（高级）</option>
          <option value="none">高阶语义 / 结构规范（仅写前简报与改写注入，不作字面扫描）</option>
        </select>
        {mode === 'auto' && (
          <div class="muted small" style={{ marginTop: '4px' }}>
            当前识别结果：<strong>{autoBadge.label}</strong>
            {autoPreview?.type === 'regex' ? `（${autoPreview.pattern}）` : ` — ${autoBadge.detail}`}
          </div>
        )}
        {mode === 'none' && autoPreview && (
          <div class="small" style={{ marginTop: '4px' }}>
            <span class="muted">提示：该表述可自动匹配「{autoBadge.label}」扫描库内卡片。</span>{' '}
            <button type="button" class="link" onClick={() => onMode('auto')}>
              一键启用自动检测
            </button>
          </div>
        )}
        {mode === 'none' && !autoPreview && (
          <div class="muted small" style={{ marginTop: '4px' }}>
            该规则将作为高阶语义/结构规范注入分节写作简报与改写保深约束，不作字面机械告警。
          </div>
        )}
      </div>

      {mode === 'keywords' && (
        <>
          <label>匹配词表 / 句式 *</label>
          <div>
            <input
              value={keywordsText}
              onInput={(e) => onKeywordsText(inputValue(e))}
              placeholder="如：张力、底盘、基本盘 或 不在于……而在于……、不是……而是……、向……延伸"
            />
            {compiledPreview?.type === 'regex' && (
              <div class="muted small mono" style={{ marginTop: '4px' }}>
                已编译模式：{compiledPreview.pattern}
              </div>
            )}
          </div>
          <label>检测提示简称</label>
          <input
            value={detectorLabel}
            onInput={(e) => onDetectorLabel(inputValue(e))}
            placeholder="可选，如：复核比喻术语 / 复核禁用模板句型"
          />
        </>
      )}

      {mode === 'builtin' && (
        <>
          <label>内置检测器 *</label>
          <div>
            <select value={builtinId} onChange={(e) => onBuiltinId(inputValue(e) as BuiltinDetectorId)}>
              {BUILTIN_DETECTOR_IDS.map((id) => (
                <option key={id} value={id}>
                  {BUILTIN_DETECTOR_META[id].label}（{id}）
                </option>
              ))}
            </select>
            <div class="muted small" style={{ marginTop: '4px' }}>
              {BUILTIN_DETECTOR_META[builtinId]?.description}
            </div>
          </div>
        </>
      )}

      {mode === 'regex' && (
        <>
          <label>正则表达式 *</label>
          <input
            class="mono"
            value={regexPattern}
            onInput={(e) => onRegexPattern(inputValue(e))}
            placeholder="如：张力|底盘|基本盘（最长 200 字符，禁止嵌套量词回溯）"
          />
          <label>检测提示简称</label>
          <input
            value={detectorLabel}
            onInput={(e) => onDetectorLabel(inputValue(e))}
            placeholder="可选，如：复核术语必要性"
          />
        </>
      )}

      {(mode === 'regex' || mode === 'keywords' || mode === 'builtin') && (
        <>
          <label>窗口最少命中</label>
          <input
            value={minInWindow}
            onInput={(e) => onMinInWindow(inputValue(e))}
            placeholder="可选，≥2 时启用滑动窗口密度阈值"
          />
          <label>窗口字数</label>
          <input
            value={windowChars}
            onInput={(e) => onWindowChars(inputValue(e))}
            placeholder="可选，40–2000，默认 320"
          />
        </>
      )}
    </>
  );
}

function NewRuleForm({
  journals,
  projects,
  onCancel,
  onCreated,
}: {
  journals: Journal[];
  projects: WritingProjectListItem[];
  onCancel: () => void;
  onCreated: (msg: string) => Promise<void>;
}) {
  const [statement, setStatement] = useState('');
  const [kind, setKind] = useState<StyleRuleKind>('avoid');
  const [level, setLevel] = useState<StyleScopeLevel>('global');
  const [journalId, setJournalId] = useState('');
  const [sectionType, setSectionType] = useState('');
  const [language, setLanguage] = useState<'zh' | 'en'>('zh');
  const [projectId, setProjectId] = useState('');
  const [appliesWhen, setAppliesWhen] = useState('');
  const [exceptions, setExceptions] = useState('');
  const [rationale, setRationale] = useState('');
  const [quote, setQuote] = useState('');
  const [severity, setSeverity] = useState<StyleSeverity>('warn');
  const [origin, setOrigin] = useState<UserOrigin>('user_correction');
  const [detectorMode, setDetectorMode] = useState<DetectorMode>('auto');
  const [keywordsText, setKeywordsText] = useState('');
  const [builtinId, setBuiltinId] = useState<BuiltinDetectorId>('capital_metonymy');
  const [regexPattern, setRegexPattern] = useState('');
  const [detectorLabel, setDetectorLabel] = useState('');
  const [minInWindow, setMinInWindow] = useState('');
  const [windowChars, setWindowChars] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async (e: Event) => {
    e.preventDefault();
    setErr(null);
    if (statement.trim().length < 6) return setErr('规则表述至少 6 个字，写成“在什么情境下、避免 / 偏好怎样的推进方式”。');
    if (needsJournal(level) && !journalId) return setErr('期刊级规则须选择期刊。');
    if (needsSection(level) && !sectionType) return setErr('章节级规则须选择章节类型。');
    if (level === 'project' && !projectId) return setErr('项目级规则须选择写作项目。');
    const detBuilt = buildDetectorSpecFromForm({
      mode: detectorMode,
      statement,
      kind,
      keywordsText,
      builtinId,
      regexPattern,
      detectorLabel,
      minInWindow: minInWindow.trim() ? Number(minInWindow) : undefined,
      windowChars: windowChars.trim() ? Number(windowChars) : undefined,
    });
    if (!detBuilt.ok) return setErr(detBuilt.error);
    setSaving(true);
    try {
      const res = await styleApi.createRule({
        statement: statement.trim(),
        rule_kind: kind,
        scope_level: level,
        journal_id: needsJournal(level) ? journalId : null,
        section_type: needsSection(level) ? sectionType : null,
        language: level === 'language' ? language : 'zh',
        project_id: level === 'project' ? projectId : null,
        applies_when: appliesWhen.trim() || null,
        exceptions: exceptions.trim() || null,
        rationale: rationale.trim() || null,
        user_quote: quote.trim() || null,
        detector: detectorMode === 'auto' ? undefined : detBuilt.spec,
        severity,
        origin,
      });
      const ev = res.corpus_evidence;
      await onCreated(
        `已新建并生效：${res.rule.scope}｜${res.rule.statement}。${ev.assessment ?? ''}${
          res.conflict_cases.length ? ` 库内有 ${res.conflict_cases.length} 处冲突样本，可在该规则的「库内冲突样本」中裁决。` : ''
        }`,
      );
    } catch (e2) {
      setErr(errText(e2));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="panel">
      <h2>新建行文规则</h2>
      <div class="muted small" style={{ marginBottom: '10px' }}>
        你在后台新建的规则直接生效。词句类规则可自动识别或用顿号词表生成检测器并扫描库内文法卡；高阶语义/结构规范则直接注入写作简报与改写保深约束。
      </div>
      <form class="form" onSubmit={(e) => void submit(e)}>
        <label>规则表述 *</label>
        <textarea
          value={statement}
          onInput={(e) => setStatement(inputValue(e))}
          placeholder="如：能写出具体机构行动时，不用抽象名词并列代替主语"
        />
        <label>规则类型</label>
        <select value={kind} onChange={(e) => setKind(inputValue(e) as StyleRuleKind)}>
          {(Object.keys(KIND_LABELS) as StyleRuleKind[]).map((k) => (
            <option key={k} value={k}>
              {KIND_LABELS[k]}
            </option>
          ))}
        </select>
        <DetectorFields
          mode={detectorMode}
          onMode={setDetectorMode}
          statement={statement}
          kind={kind}
          keywordsText={keywordsText}
          onKeywordsText={setKeywordsText}
          builtinId={builtinId}
          onBuiltinId={setBuiltinId}
          regexPattern={regexPattern}
          onRegexPattern={setRegexPattern}
          detectorLabel={detectorLabel}
          onDetectorLabel={setDetectorLabel}
          minInWindow={minInWindow}
          onMinInWindow={setMinInWindow}
          windowChars={windowChars}
          onWindowChars={setWindowChars}
        />
        <label>作用域</label>
        <select value={level} onChange={(e) => setLevel(inputValue(e) as StyleScopeLevel)}>
          {SCOPE_ORDER.map((l) => (
            <option key={l} value={l}>
              {l === 'language' ? '语言' : SCOPE_GROUP_LABELS[l]}
            </option>
          ))}
        </select>
        {level === 'language' && (
          <>
            <label>语言</label>
            <select value={language} onChange={(e) => setLanguage(inputValue(e) as 'zh' | 'en')}>
              <option value="zh">中文写作</option>
              <option value="en">英文写作</option>
            </select>
          </>
        )}
        <ScopeFields
          level={level}
          journalId={journalId}
          sectionType={sectionType}
          journals={journals}
          onJournal={setJournalId}
          onSection={setSectionType}
        />
        {level === 'project' && (
          <>
            <label>写作项目 *</label>
            <select value={projectId} onChange={(e) => setProjectId(inputValue(e))}>
              <option value="">请选择项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </select>
          </>
        )}
        <label>适用情境</label>
        <input value={appliesWhen} onInput={(e) => setAppliesWhen(inputValue(e))} placeholder="可选：在什么情况下适用" />
        <label>例外</label>
        <input
          value={exceptions}
          onInput={(e) => setExceptions(inputValue(e))}
          placeholder="可选：如“并列用于实质比较或概念分类时不受限”"
        />
        <label>理由</label>
        <textarea value={rationale} onInput={(e) => setRationale(inputValue(e))} placeholder="可选：为什么这样要求" />
        <label>你的原话</label>
        <textarea value={quote} onInput={(e) => setQuote(inputValue(e))} placeholder="可选：留存你当时的说法" />
        <label>严重度</label>
        <select value={severity} onChange={(e) => setSeverity(inputValue(e) as StyleSeverity)}>
          <option value="warn">告警级</option>
          <option value="hint">提示级</option>
        </select>
        <label>来源</label>
        <select value={origin} onChange={(e) => setOrigin(inputValue(e) as UserOrigin)}>
          <option value="user_correction">纠偏</option>
          <option value="user_edit">亲手改写</option>
          <option value="user_endorsement">认可</option>
          <option value="journal_profile">期刊档案</option>
        </select>
        {err && <div class="full error small">{err}</div>}
        <div class="full row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" onClick={onCancel}>
            取消
          </button>
          <button type="submit" class="primary" disabled={saving}>
            {saving ? '保存中…' : '保存并生效'}
          </button>
        </div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 单条规则
// ---------------------------------------------------------------------------

function RuleCard({
  rule,
  journals,
  onChanged,
}: {
  rule: StyleRuleListItem;
  journals: Journal[];
  onChanged: (msg?: string) => Promise<void>;
}) {
  const [note, setNote] = useState('');
  const [editMode, setEditMode] = useState<'update' | 'narrow' | null>(null);
  const [panel, setPanel] = useState<'conflicts' | 'history' | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [historyKey, setHistoryKey] = useState(0);

  const act = async (action: StyleReviewAction) => {
    if ((action === 'retire' || action === 'reject') && !confirm(`确定${action === 'retire' ? '停用' : '驳回'}「${rule.statement}」？`)) return;
    setErr(null);
    setBusy(true);
    try {
      const res = await styleApi.reviewRule(rule.id, { action, note: note.trim() || undefined });
      setNote('');
      await onChanged(`「${res.rule.statement}」已设为「${STATUS_LABELS[res.rule.status]}」。`);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const ev = rule.corpus_evidence ?? {};
  const s = rule.stats;
  const isBuiltin = rule.origin === 'system_builtin';
  const detBadge = describeDetectorBadge(rule.detector);

  return (
    <div class="case-item" style={{ opacity: rule.status === 'retired' || rule.status === 'rejected' ? 0.65 : 1 }}>
      <div class="row" style={{ marginBottom: '4px' }}>
        <span class={`badge ${STATUS_BADGE[rule.status]}`}>{STATUS_LABELS[rule.status]}</span>
        <span class={`badge ${rule.origin.startsWith('user_') ? 'user' : isBuiltin ? '' : 'ai'}`}>{rule.origin_label}</span>
        <span class="badge">{KIND_LABELS[rule.rule_kind]}</span>
        <span class={`badge ${rule.severity === 'warn' ? 'warn' : ''}`}>{SEVERITY_LABELS[rule.severity]}</span>
        <span class={`badge ${SUPPRESSION_BADGE[rule.suppression_level]}`}>{SUPPRESSION_LABELS[rule.suppression_level]}</span>
        <span class={`badge ${detBadge.badgeClass}`} title={detBadge.detail}>
          {detBadge.label}
        </span>
        <span class="muted small">{rule.scope}</span>
        <span class="spacer" />
        <span class="muted small mono">
          {rule.id} · v{rule.version}
        </span>
      </div>
      <div style={{ fontWeight: 600, margin: '4px 0' }}>{rule.statement}</div>
      {(rule.applies_when || rule.exceptions || rule.exempt_section_types.length > 0) && (
        <div class="small" style={{ marginBottom: '4px' }}>
          {rule.applies_when && (
            <div>
              <span class="muted">适用情境：</span>
              {rule.applies_when}
            </div>
          )}
          {rule.exceptions && (
            <div>
              <span class="muted">例外：</span>
              {rule.exceptions}
            </div>
          )}
          {rule.exempt_section_types.length > 0 && (
            <div>
              <span class="muted">豁免章节：</span>
              {rule.exempt_section_types.map(secLabel).join('、')}
            </div>
          )}
        </div>
      )}
      {rule.user_quote && (
        <div class="snippet small">
          <span class="muted">你的原话：</span>
          {rule.user_quote}
        </div>
      )}
      <div class="small muted" style={{ margin: '4px 0' }}>
        触发 {s.triggered} · 修正 {s.fixed} · 豁免 {s.overridden} · 可写 {s.allowed_here} · 不可写 {s.disallowed_here} · 坚决不写 {s.firm_never}
        {' ｜ '}
        库内卡片：张力 {rule.card_links.tension} · 例证 {rule.card_links.exemplifies} · 已豁免 {rule.card_links.exception}
        {' ｜ '}裁决 {rule.adjudications} 条
      </div>
      {(ev.assessment || ev.in_scope) && (
        <div class="small" style={{ marginBottom: '6px' }}>
          <span class="muted">库内证据：</span>
          {ev.assessment}
          {ev.in_scope && (
            <span class="muted">
              {' '}
              （{ev.in_scope.label}：{ev.in_scope.triggered}/{ev.in_scope.scanned} 张命中
              {typeof ev.scanned_cards === 'number' && `；全库 ${ev.triggered_cards ?? 0}/${ev.scanned_cards}`}）
            </span>
          )}
        </div>
      )}

      <div class="row" style={{ marginTop: '6px' }}>
        <input class="grow" placeholder="备注（可选，记入审定记录）" value={note} onInput={(e) => setNote(inputValue(e))} />
        {rule.status !== 'active' && (
          <button class="primary" disabled={busy} onClick={() => void act('activate')}>
            确认生效
          </button>
        )}
        <button disabled={busy} onClick={() => setEditMode(editMode === 'narrow' ? null : 'narrow')}>
          收窄
        </button>
        {rule.status !== 'retired' && (
          <button disabled={busy} onClick={() => void act('retire')}>
            停用
          </button>
        )}
        {!isBuiltin && rule.status !== 'rejected' && (
          <button class="danger" disabled={busy} onClick={() => void act('reject')}>
            驳回
          </button>
        )}
        <button disabled={busy} onClick={() => setEditMode(editMode === 'update' ? null : 'update')}>
          编辑
        </button>
      </div>
      <div class="row" style={{ marginTop: '6px' }}>
        <button class="link" onClick={() => setPanel(panel === 'conflicts' ? null : 'conflicts')}>
          {panel === 'conflicts' ? '收起库内冲突样本' : '库内冲突样本'}
        </button>
        <button class="link" onClick={() => setPanel(panel === 'history' ? null : 'history')}>
          {panel === 'history' ? '收起裁决与改写例' : `裁决记录与改写例（${rule.adjudications}）`}
        </button>
      </div>
      {err && <div class="error small">{err}</div>}

      {editMode && (
        <RuleEditForm
          key={`${rule.id}-${rule.version}-${rule.updated_at}-${editMode}`}
          rule={rule}
          mode={editMode}
          note={note}
          journals={journals}
          onCancel={() => setEditMode(null)}
          onSaved={async (text) => {
            setEditMode(null);
            setNote('');
            await onChanged(text);
          }}
        />
      )}
      {panel === 'conflicts' && (
        <ConflictPanel
          rule={rule}
          onAdjudicated={async () => {
            setHistoryKey((k) => k + 1);
            await onChanged();
          }}
        />
      )}
      {panel === 'history' && <HistoryPanel ruleId={rule.id} refreshKey={historyKey} />}
    </div>
  );
}

function initialDetectorFormState(det: StyleDetectorSpec | null | undefined): {
  mode: DetectorMode;
  builtinId: BuiltinDetectorId;
  regexPattern: string;
  detectorLabel: string;
  minInWindow: string;
  windowChars: string;
} {
  if (!det) {
    return { mode: 'none', builtinId: 'capital_metonymy', regexPattern: '', detectorLabel: '', minInWindow: '', windowChars: '' };
  }
  if (det.type === 'builtin') {
    const id = (BUILTIN_DETECTOR_IDS as readonly string[]).includes(det.id)
      ? (det.id as BuiltinDetectorId)
      : 'capital_metonymy';
    const minWin = typeof det.params?.min_in_window === 'number' ? String(det.params.min_in_window) : '';
    const winChars = typeof det.params?.window_chars === 'number' ? String(det.params.window_chars) : '';
    return { mode: 'builtin', builtinId: id, regexPattern: '', detectorLabel: '', minInWindow: minWin, windowChars: winChars };
  }
  return {
    mode: 'regex',
    builtinId: 'capital_metonymy',
    regexPattern: det.pattern,
    detectorLabel: det.label ?? '',
    minInWindow: det.min_in_window ? String(det.min_in_window) : '',
    windowChars: det.window_chars ? String(det.window_chars) : '',
  };
}

function RuleEditForm({
  rule,
  mode,
  note,
  journals,
  onCancel,
  onSaved,
}: {
  rule: StyleRuleListItem;
  mode: 'update' | 'narrow';
  note: string;
  journals: Journal[];
  onCancel: () => void;
  onSaved: (msg: string) => Promise<void>;
}) {
  const initDet = initialDetectorFormState(rule.detector);
  const [statement, setStatement] = useState(rule.statement);
  const [kind, setKind] = useState<StyleRuleKind>(rule.rule_kind);
  const [appliesWhen, setAppliesWhen] = useState(rule.applies_when ?? '');
  const [exceptions, setExceptions] = useState(rule.exceptions ?? '');
  const [level, setLevel] = useState<StyleScopeLevel>(rule.scope_level);
  const [journalId, setJournalId] = useState(rule.journal_id ?? '');
  const [sectionType, setSectionType] = useState(rule.section_type ?? '');
  const [severity, setSeverity] = useState<StyleSeverity>(rule.severity);
  const [exempt, setExempt] = useState<string[]>(rule.exempt_section_types);
  const [detectorMode, setDetectorMode] = useState<DetectorMode>(initDet.mode);
  const [keywordsText, setKeywordsText] = useState('');
  const [builtinId, setBuiltinId] = useState<BuiltinDetectorId>(initDet.builtinId);
  const [regexPattern, setRegexPattern] = useState(initDet.regexPattern);
  const [detectorLabel, setDetectorLabel] = useState(initDet.detectorLabel);
  const [minInWindow, setMinInWindow] = useState(initDet.minInWindow);
  const [windowChars, setWindowChars] = useState(initDet.windowChars);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    const nextDet = initialDetectorFormState(rule.detector);
    setStatement(rule.statement);
    setKind(rule.rule_kind);
    setAppliesWhen(rule.applies_when ?? '');
    setExceptions(rule.exceptions ?? '');
    setLevel(rule.scope_level);
    setJournalId(rule.journal_id ?? '');
    setSectionType(rule.section_type ?? '');
    setSeverity(rule.severity);
    setExempt(rule.exempt_section_types);
    setDetectorMode(nextDet.mode);
    setKeywordsText('');
    setBuiltinId(nextDet.builtinId);
    setRegexPattern(nextDet.regexPattern);
    setDetectorLabel(nextDet.detectorLabel);
    setMinInWindow(nextDet.minInWindow);
    setWindowChars(nextDet.windowChars);
  }, [mode, rule.id, rule.version, rule.updated_at, rule.statement, rule.rule_kind, rule.applies_when, rule.exceptions, rule.scope_level, rule.journal_id, rule.section_type, rule.severity, rule.exempt_section_types, rule.detector]);

  const levels = SCOPE_ORDER.filter((l) => l !== 'project' || Boolean(rule.project_id));

  const save = async (e: Event) => {
    e.preventDefault();
    setErr(null);
    if (statement.trim().length < 6) return setErr('规则表述至少 6 个字。');
    if (needsJournal(level) && !journalId) return setErr('期刊级规则须选择期刊。');
    if (needsSection(level) && !sectionType) return setErr('章节级规则须选择章节类型。');
    const detBuilt =
      mode === 'update'
        ? buildDetectorSpecFromForm({
            mode: detectorMode,
            statement,
            kind,
            keywordsText,
            builtinId,
            regexPattern,
            detectorLabel,
            minInWindow: minInWindow.trim() ? Number(minInWindow) : null,
            windowChars: windowChars.trim() ? Number(windowChars) : null,
            initialDetector: rule.detector,
          })
        : { ok: true as const, spec: undefined };
    if (!detBuilt.ok) return setErr(detBuilt.error);
    setSaving(true);
    try {
      const res = await styleApi.reviewRule(rule.id, {
        action: mode,
        note: note.trim() || undefined,
        patch: {
          statement: statement.trim(),
          ...(mode === 'update' ? { rule_kind: kind, detector: detBuilt.spec ?? null } : {}),
          applies_when: appliesWhen.trim() || null,
          exceptions: exceptions.trim() || null,
          scope_level: level,
          journal_id: needsJournal(level) ? journalId : null,
          section_type: needsSection(level) ? sectionType : null,
          severity,
          exempt_section_types: exempt,
        },
      });
      await onSaved(`「${res.rule.statement}」已${mode === 'narrow' ? '收窄' : '修订'}（${res.rule.scope}，v${res.rule.version}）。`);
    } catch (e2) {
      setErr(errText(e2));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ borderTop: '1px dashed var(--line)', marginTop: '10px', paddingTop: '10px' }}>
      <h3>{mode === 'narrow' ? '收窄规则：补写例外或缩小作用域' : '编辑规则'}</h3>
      <form class="form" onSubmit={(e) => void save(e)}>
        <label>规则表述</label>
        <textarea value={statement} onInput={(e) => setStatement(inputValue(e))} />
        {mode === 'update' && (
          <>
            <label>规则类型</label>
            <select value={kind} onChange={(e) => setKind(inputValue(e) as StyleRuleKind)}>
              {(Object.keys(KIND_LABELS) as StyleRuleKind[]).map((k) => (
                <option key={k} value={k}>
                  {KIND_LABELS[k]}
                </option>
              ))}
            </select>
            <DetectorFields
              mode={detectorMode}
              onMode={setDetectorMode}
              statement={statement}
              kind={kind}
              keywordsText={keywordsText}
              onKeywordsText={setKeywordsText}
              builtinId={builtinId}
              onBuiltinId={setBuiltinId}
              regexPattern={regexPattern}
              onRegexPattern={setRegexPattern}
              detectorLabel={detectorLabel}
              onDetectorLabel={setDetectorLabel}
              minInWindow={minInWindow}
              onMinInWindow={setMinInWindow}
              windowChars={windowChars}
              onWindowChars={setWindowChars}
            />
          </>
        )}
        <label>适用情境</label>
        <input value={appliesWhen} onInput={(e) => setAppliesWhen(inputValue(e))} />
        <label>例外</label>
        <textarea value={exceptions} onInput={(e) => setExceptions(inputValue(e))} style={{ minHeight: '50px' }} />
        <label>作用域</label>
        <select value={level} onChange={(e) => setLevel(inputValue(e) as StyleScopeLevel)}>
          {levels.map((l) => (
            <option key={l} value={l}>
              {l === 'language' ? '语言' : SCOPE_GROUP_LABELS[l]}
            </option>
          ))}
        </select>
        <ScopeFields
          level={level}
          journalId={journalId}
          sectionType={sectionType}
          journals={journals}
          onJournal={setJournalId}
          onSection={setSectionType}
        />
        <label>严重度</label>
        <select value={severity} onChange={(e) => setSeverity(inputValue(e) as StyleSeverity)}>
          <option value="warn">告警级</option>
          <option value="hint">提示级</option>
        </select>
        <label>豁免章节</label>
        <div class="row">
          {SECTION_TYPES.map((st) => (
            <label key={st} class="check-row small" style={{ color: 'var(--ink)', paddingTop: 0 }}>
              <input
                type="checkbox"
                checked={exempt.includes(st)}
                onChange={(e) => {
                  const on = (e.currentTarget as HTMLInputElement).checked;
                  setExempt(on ? [...exempt, st] : exempt.filter((x) => x !== st));
                }}
              />
              {SECTION_LABELS[st]}
            </label>
          ))}
        </div>
        {err && <div class="full error small">{err}</div>}
        <div class="full row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" onClick={onCancel}>
            取消
          </button>
          <button type="submit" class="primary" disabled={saving}>
            {saving ? '保存中…' : mode === 'narrow' ? '保存并收窄' : '保存修订'}
          </button>
        </div>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 库内冲突样本与裁决
// ---------------------------------------------------------------------------

function ConflictPanel({ rule, onAdjudicated }: { rule: StyleRuleListItem; onAdjudicated: () => Promise<void> }) {
  const [includeAdjudicated, setIncludeAdjudicated] = useState(false);
  const req = useAsync(() => styleApi.conflicts(rule.id, { limit: 8, include_adjudicated: includeAdjudicated }), [rule.id, includeAdjudicated]);

  return (
    <div style={{ borderTop: '1px dashed var(--line)', marginTop: '10px', paddingTop: '10px' }}>
      <div class="row between" style={{ marginBottom: '6px' }}>
        <h3 style={{ margin: 0 }}>库内冲突样本</h3>
        <div class="row">
          <label class="check-row small">
            <input
              type="checkbox"
              checked={includeAdjudicated}
              onChange={(e) => setIncludeAdjudicated((e.currentTarget as HTMLInputElement).checked)}
            />
            含已裁决样本
          </label>
          <button class="small" onClick={() => void req.reload()}>
            换一批
          </button>
        </div>
      </div>
      <Loading error={req.error} loading={req.loading}>
        {req.data && (
          <>
            <div class="muted small" style={{ marginBottom: '6px' }}>
              {req.data.cases.length
                ? `共 ${req.data.cases.length} 个样本，已有裁决 ${req.data.adjudicated} 条。逐条判断这种写法在该情境下是否成立。`
                : req.data.note}
            </div>
            <div class="case-list">
              {req.data.cases.map((c, i) => (
                <ConflictCaseItem key={`${c.card_id ?? c.paper_id}-${c.pdf_page}-${i}`} ruleId={rule.id} item={c} onDone={onAdjudicated} />
              ))}
            </div>
          </>
        )}
      </Loading>
    </div>
  );
}

function ConflictCaseItem({ ruleId, item, onDone }: { ruleId: string; item: StyleConflictCase; onDone: () => Promise<void> }) {
  const [verdict, setVerdict] = useState<StyleVerdict | null>(null);
  const [reason, setReason] = useState('');
  const [condition, setCondition] = useState('');
  const [exemptSection, setExemptSection] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<{ verdict: StyleVerdict; hints: string[] } | null>(null);

  const submit = async () => {
    if (!verdict) return;
    if (reason.trim().length < 2) return setErr('请写下理由（你的原话）。');
    setErr(null);
    setBusy(true);
    try {
      const res = await styleApi.adjudicate(ruleId, {
        case_kind: item.case_kind,
        card_id: item.card_id,
        paper_id: item.paper_id,
        pdf_page: item.pdf_page,
        printed_page: item.printed_page,
        section_type: isSectionType(item.section_type) ? item.section_type : null,
        excerpt: item.excerpt.slice(0, 1200),
        context_before: item.context_before ? item.context_before.slice(-600) : null,
        context_after: item.context_after ? item.context_after.slice(0, 600) : null,
        verdict,
        user_reason: reason.trim(),
        learned_condition: condition.trim() || null,
        applies_to_section_type: verdict === 'allowed_here' && exemptSection ? exemptSection : null,
      });
      setResult({ verdict, hints: res.hints });
      await onDone();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="case-item" style={{ background: '#fff' }}>
      <div class="row small" style={{ marginBottom: '4px' }}>
        <span class="muted">{sourceLine(item)}</span>
        {!item.in_rule_scope && <span class="badge">作用域外</span>}
        {item.case_kind === 'corpus_passage' && <span class="badge">正文段落</span>}
      </div>
      <div class="skeleton-box" style={{ fontSize: '14px' }}>
        {item.context_before && <span class="muted">…{item.context_before}</span>}
        <span>
          <Highlighted text={item.excerpt} matched={item.matched} />
        </span>
        {item.context_after && <span class="muted">{item.context_after}…</span>}
      </div>
      {result ? (
        <div class="notice small" style={{ marginBottom: 0 }}>
          已记录裁决：<span class={`badge ${VERDICT_BADGE[result.verdict]}`}>{VERDICT_LABELS[result.verdict]}</span>
          {result.hints.length > 0 && (
            <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
              {result.hints.map((h, i) => (
                <li key={i}>{h}</li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <>
          <div class="row">
            {(Object.keys(VERDICT_LABELS) as StyleVerdict[]).map((v) => (
              <button key={v} class={verdict === v ? 'primary' : ''} onClick={() => setVerdict(verdict === v ? null : v)}>
                {VERDICT_LABELS[v]}
              </button>
            ))}
          </div>
          {verdict && (
            <div class="form" style={{ marginTop: '8px' }}>
              <label>理由 *</label>
              <textarea
                value={reason}
                onInput={(e) => setReason(inputValue(e))}
                placeholder="用你自己的话写下判断依据，原样留存"
              />
              <label>{verdict === 'allowed_here' ? '可写条件' : '不可写条件'}</label>
              <input
                value={condition}
                onInput={(e) => setCondition(inputValue(e))}
                placeholder="可选：如“并列项是实质比较的对象时可以写”"
              />
              {verdict === 'allowed_here' && (
                <>
                  <label>章节整体豁免</label>
                  <select value={exemptSection} onChange={(e) => setExemptSection(inputValue(e))}>
                    <option value="">不整体豁免，只记这一处</option>
                    {SECTION_TYPES.map((s) => (
                      <option key={s} value={s}>
                        该规则在「{SECTION_LABELS[s]}」整体豁免
                      </option>
                    ))}
                  </select>
                </>
              )}
              {err && <div class="full error small">{err}</div>}
              <div class="full row" style={{ justifyContent: 'flex-end' }}>
                <button onClick={() => setVerdict(null)}>取消</button>
                <button class="primary" disabled={busy || reason.trim().length < 2} onClick={() => void submit()}>
                  {busy ? '记录中…' : '记录裁决'}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// 裁决记录与改写正反例
// ---------------------------------------------------------------------------

function HistoryPanel({ ruleId, refreshKey }: { ruleId: string; refreshKey: number }) {
  const req = useAsync(() => styleApi.getRule(ruleId), [ruleId, refreshKey]);
  const d = req.data;
  return (
    <div style={{ borderTop: '1px dashed var(--line)', marginTop: '10px', paddingTop: '10px' }}>
      <Loading error={req.error} loading={req.loading && !d}>
        {d && (
          <>
            {(d.rationale || d.review_note) && (
              <div class="small" style={{ marginBottom: '8px' }}>
                {d.rationale && (
                  <div>
                    <span class="muted">理由：</span>
                    {d.rationale}
                  </div>
                )}
                {d.review_note && (
                  <div>
                    <span class="muted">最近审定：</span>
                    {d.review_note}
                  </div>
                )}
              </div>
            )}
            <h3>裁决记录（{d.adjudications.length}）</h3>
            {d.adjudications.length === 0 ? (
              <div class="muted small" style={{ marginBottom: '8px' }}>
                暂无裁决。
              </div>
            ) : (
              <ul class="list-plain small" style={{ marginBottom: '10px' }}>
                {d.adjudications.map((a) => (
                  <AdjudicationRow key={a.id} a={a} />
                ))}
              </ul>
            )}
            <h3>关联的改写正反例（{d.exemplars.length}）</h3>
            <ExemplarList items={d.exemplars} onChanged={() => void req.reload()} empty="暂无关联的改写例。" />
          </>
        )}
      </Loading>
    </div>
  );
}

function AdjudicationRow({ a }: { a: StyleAdjudication }) {
  return (
    <li>
      <div class="row">
        <span class={`badge ${VERDICT_BADGE[a.verdict]}`}>{VERDICT_LABELS[a.verdict]}</span>
        <span class="muted">
          {sourceLine({ paper_title: a.paper_title, section_label: secLabel(a.section_type) || null, printed_page: a.printed_page, pdf_page: a.pdf_page })}
        </span>
        <span class="spacer" />
        <span class="muted">{fmtTime(a.created_at)}</span>
      </div>
      <div style={{ margin: '2px 0' }}>「{a.excerpt}」</div>
      <div>
        <span class="muted">你的理由：</span>
        {a.user_reason}
      </div>
      {a.learned_condition && (
        <div>
          <span class="muted">条件：</span>
          {a.learned_condition}
        </div>
      )}
      {a.applies_to_section_type && (
        <div>
          <span class="muted">整体豁免章节：</span>
          {secLabel(a.applies_to_section_type)}
        </div>
      )}
    </li>
  );
}

function ExemplarList({ items, onChanged, empty }: { items: StyleExemplar[]; onChanged: () => void; empty: string }) {
  if (!items.length) return <div class="muted small">{empty}</div>;
  return (
    <div class="case-list">
      {items.map((x) => (
        <ExemplarItem key={x.id} x={x} onChanged={onChanged} />
      ))}
    </div>
  );
}

function ExemplarItem({ x, onChanged }: { x: StyleExemplar; onChanged: () => void }) {
  const [editing, setEditing] = useState(false);
  const [diagnosis, setDiagnosis] = useState(x.diagnosis ?? '');
  const [beforeSk, setBeforeSk] = useState(x.before_skeleton ?? '');
  const [afterSk, setAfterSk] = useState(x.after_skeleton ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const curate = async (body: Parameters<typeof styleApi.curateExemplar>[1]) => {
    setErr(null);
    setBusy(true);
    try {
      await styleApi.curateExemplar(x.id, body);
      setEditing(false);
      onChanged();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="case-item" style={{ background: '#fff' }}>
      <div class="row small" style={{ marginBottom: '4px' }}>
        <span class={`badge ${EXEMPLAR_STATUS_BADGE[x.status]}`}>{EXEMPLAR_STATUS_LABELS[x.status]}</span>
        <span class={`badge ${x.author_of_after === 'user' ? 'user' : 'ai'}`}>{AUTHOR_LABELS[x.author_of_after]}</span>
        {x.section_type && <span class="badge">{secLabel(x.section_type)}</span>}
        <span class="spacer" />
        <span class="muted">{fmtTime(x.created_at)}</span>
      </div>
      <div class="grid cols-2" style={{ gap: '8px' }}>
        <div>
          <div class="muted small">改写前</div>
          <div class="snippet" style={{ borderLeftColor: '#e8b4ae' }}>
            {x.before_text}
          </div>
          {x.before_skeleton && <div class="small muted">骨架：{x.before_skeleton}</div>}
        </div>
        <div>
          <div class="muted small">改写后</div>
          <div class="snippet" style={{ borderLeftColor: '#9fd1b2' }}>
            {x.after_text}
          </div>
          {x.after_skeleton && <div class="small muted">骨架：{x.after_skeleton}</div>}
        </div>
      </div>
      {x.diagnosis && !editing && (
        <div class="small" style={{ marginTop: '4px' }}>
          <span class="muted">病因：</span>
          {x.diagnosis}
        </div>
      )}
      {editing && (
        <div class="form" style={{ marginTop: '8px' }}>
          <label>病因诊断</label>
          <input value={diagnosis} onInput={(e) => setDiagnosis(inputValue(e))} placeholder="一句话说明改了什么毛病" />
          <label>改写前骨架</label>
          <input value={beforeSk} onInput={(e) => setBeforeSk(inputValue(e))} placeholder="以……代替具体事实，不含年份、机构缩写、书名" />
          <label>改写后骨架</label>
          <input value={afterSk} onInput={(e) => setAfterSk(inputValue(e))} placeholder="以……代替具体事实" />
          <div class="full row" style={{ justifyContent: 'flex-end' }}>
            <button onClick={() => setEditing(false)}>取消</button>
            <button
              class="primary"
              disabled={busy}
              onClick={() =>
                void curate({
                  diagnosis: diagnosis.trim() || undefined,
                  before_skeleton: beforeSk.trim() || undefined,
                  after_skeleton: afterSk.trim() || undefined,
                })
              }
            >
              保存
            </button>
          </div>
        </div>
      )}
      {err && <div class="error small">{err}</div>}
      {!editing && (
        <div class="row" style={{ marginTop: '6px' }}>
          {x.status !== 'gold' && (
            <button class="primary small" disabled={busy} onClick={() => void curate({ status: 'gold' })}>
              设为范例
            </button>
          )}
          {x.status !== 'rejected' && (
            <button class="small danger" disabled={busy} onClick={() => void curate({ status: 'rejected' })}>
              驳回
            </button>
          )}
          <button class="small" onClick={() => setEditing(true)}>
            补写病因与骨架
          </button>
        </div>
      )}
    </div>
  );
}
