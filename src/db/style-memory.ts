/**
 * P5 作者行文记忆 × 库内文法协同（仲裁层）。
 *
 * 三源分工：
 * - 文法卡片：期刊真实写法的描述性证据（只标注张力、调权重，从不改审核状态）；
 * - 语料基线：已精读论文正文按章节统计的文风指标（体检阈值以此校准）；
 * - 行文规则：Jasmine 的规定性偏好（带作用域、适用条件与例外），以及迁移来的内置检测。
 *
 * 冲突裁决（机制 7）：规则与库内写法冲突时，把库内原句连同上下文交给 Jasmine 判断；
 * 她“这里可以写”的裁决收窄规则，多次“任何情况都不能写”的裁决只提高抑制分，绝不硬性阻断。
 */
import type { Actor } from '../env';
import { diagnoseWeakVerbFrames } from '../domain/discourse-topology';
import {
  checkLocalPassageAgainstManuscript,
  detectMultiRoundImplicitPreferences,
  type LocalPassageCoherenceCheck,
  type RevisionPairForAttribution,
} from '../domain/manuscript-coherence';
import { clip, d1LikePattern, newId, nowIso, parseJson } from '../lib/util';
import { SECTION_LABELS, SECTION_TYPES, type SectionType } from '../shared/constants';
import { fetchDiscourseUnitsForWriting } from './discourse-units';
import { searchSemanticIsomorphism, type SemanticIsomorphismHit } from './semantic-index';
import {
  aggregateStyleMetrics,
  bigramJaccard,
  computeStyleMetrics,
  countChars,
  diffSentences,
  diffSubstantiveDepth,
  extractAnchorTermsFromTexts,
  extractSubstantiveMarkers,
  inferDetectorFromStatement,
  measureSyntacticAndCausalDensity,
  normalizeForStyle,
  parseDetector,
  runDetector,
  validateRegexDetector,
  type DetectorSpec,
  type StyleBaseline,
  type StyleMetricSample,
  type SubstantiveDepthDiff,
  type SubstantiveMarkers,
} from '../domain/style-detectors';
import { detectSkeletonFactLeaks } from '../domain/excerpt';
import { activityStmt } from './activity';
import { findJournalByName, isWepJournal } from './journals';
import { buildSectionArchitectureBlueprint } from './section-architecture';
import { DomainValidationError } from './theory';

// ---------------------------------------------------------------------------
// 常量与类型
// ---------------------------------------------------------------------------

export const STYLE_SCOPE_LEVELS = ['global', 'language', 'section_type', 'journal', 'journal_section', 'project'] as const;
export type StyleScopeLevel = (typeof STYLE_SCOPE_LEVELS)[number];
export const STYLE_RULE_KINDS = ['avoid', 'prefer', 'structure', 'lexicon'] as const;
export type StyleRuleKind = (typeof STYLE_RULE_KINDS)[number];
export const STYLE_RULE_ORIGINS = ['user_correction', 'user_edit', 'user_endorsement', 'journal_profile', 'corpus_mined', 'system_builtin'] as const;
export type StyleRuleOrigin = (typeof STYLE_RULE_ORIGINS)[number];
export const STYLE_RULE_STATUSES = ['candidate', 'active', 'narrowed', 'retired', 'rejected'] as const;
export type StyleRuleStatus = (typeof STYLE_RULE_STATUSES)[number];
export const STYLE_VERDICTS = ['allowed_here', 'disallowed_here', 'never'] as const;
export type StyleVerdict = (typeof STYLE_VERDICTS)[number];
export const STYLE_REVIEW_ACTIONS = ['activate', 'narrow', 'retire', 'reject', 'update'] as const;
export type StyleReviewAction = (typeof STYLE_REVIEW_ACTIONS)[number];

export const SCOPE_WEIGHTS: Record<StyleScopeLevel, number> = {
  project: 1.0,
  journal_section: 0.9,
  journal: 0.8,
  section_type: 0.7,
  language: 0.6,
  global: 0.5,
};
export const ORIGIN_WEIGHTS: Record<StyleRuleOrigin, number> = {
  user_edit: 1.0,
  user_correction: 0.9,
  user_endorsement: 0.85,
  journal_profile: 0.7,
  corpus_mined: 0.5,
  system_builtin: 0.4,
};
/** “斩钉截铁不能写”累计达到此数后进入最高抑制等级（仍非硬性阻断）。 */
export const FIRM_NEVER_THRESHOLD = 3;
/** 同一规则累计被豁免后仍获认可的次数，达到后生成收窄提案。 */
export const NARROWING_OVERRIDE_THRESHOLD = 3;

const ORIGIN_LABELS: Record<StyleRuleOrigin, string> = {
  user_correction: 'Jasmine 纠偏',
  user_edit: 'Jasmine 亲手改写',
  user_endorsement: 'Jasmine 认可',
  journal_profile: '期刊档案',
  corpus_mined: '语料挖掘',
  system_builtin: '内置检测',
};

const CARD_SIGNAL_WEIGHTS: Record<string, number> = {
  user_endorsed: 3,
  in_approved_draft: 1,
  referenced: 0,
  in_rejected_draft: -1,
  rewritten_away: -2,
};

/** D1 单语句最多 100 个绑定参数；动态 IN 列表按 80 切片。 */
export const D1_IN_CHUNK = 80;
const STYLE_OVERRIDE_REASON_MIN = 8;
const STYLE_OVERRIDE_FIRM_REASON_MIN = 16;
const PERFUNCTORY_OVERRIDE_RE = /^(ok|okay|yes|y|好|可以|行|嗯|哦|是|通过|同意)[.!。！]?$/i;

function chunkIds(ids: string[], size = D1_IN_CHUNK): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

async function queryInChunks<T>(db: D1Database, ids: string[], sqlForPh: (ph: string) => string): Promise<T[]> {
  const out: T[] = [];
  for (const chunk of chunkIds(ids)) {
    const ph = chunk.map(() => '?').join(',');
    const { results } = await db.prepare(sqlForPh(ph)).bind(...chunk).all<T>();
    out.push(...results);
  }
  return out;
}

export function isPerfunctoryOverrideReason(reason: string): boolean {
  const t = reason.trim();
  return t.length < STYLE_OVERRIDE_REASON_MIN || PERFUNCTORY_OVERRIDE_RE.test(t);
}

function requireSafeDetector(spec: DetectorSpec | null | undefined): DetectorSpec | null {
  if (!spec) return null;
  const parsed = parseDetector(spec);
  if (!parsed) {
    const why = spec.type === 'regex' ? validateRegexDetector(spec.pattern, spec.flags) : null;
    throw new DomainValidationError('invalid_detector', why || '检测器格式不合法：应为 {type:"builtin", id} 或安全的 {type:"regex", pattern}。');
  }
  return parsed;
}

export interface StyleRuleRow {
  id: string;
  version: number;
  supersedes_id: string | null;
  scope_level: StyleScopeLevel;
  journal_id: string | null;
  journal_name: string | null;
  section_type: string | null;
  language: 'zh' | 'en' | null;
  project_id: string | null;
  proposed_scope: Record<string, unknown>;
  rule_kind: StyleRuleKind;
  statement: string;
  rationale: string | null;
  applies_when: string | null;
  exceptions: string | null;
  exempt_section_types: string[];
  detector: DetectorSpec | null;
  severity: 'hint' | 'warn';
  origin: StyleRuleOrigin;
  user_quote: string | null;
  source_note_ids: string[];
  source_artifact_ids: string[];
  corpus_evidence: Record<string, unknown>;
  triggered_count: number;
  fixed_count: number;
  overridden_count: number;
  allowed_count: number;
  disallowed_count: number;
  firm_never_count: number;
  suppression_level: 0 | 1 | 2;
  last_triggered_at: string | null;
  status: StyleRuleStatus;
  created_by: string;
  client: string | null;
  model: string | null;
  session_id: string | null;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
  review_note: string | null;
}

type RawRule = Omit<
  StyleRuleRow,
  'proposed_scope' | 'exempt_section_types' | 'detector' | 'source_note_ids' | 'source_artifact_ids' | 'corpus_evidence'
> & {
  proposed_scope_json: string;
  exempt_section_types: string;
  detector: string | null;
  source_note_ids: string;
  source_artifact_ids: string;
  corpus_evidence: string;
};

export interface StyleContext {
  journal_id?: string | null;
  section_type?: string | null;
  language?: 'zh' | 'en' | null;
  project_id?: string | null;
}

export interface WriteMeta {
  session_id?: string | null;
}

const RULE_SELECT = `SELECT r.*, j.name_zh AS journal_name FROM style_rules r LEFT JOIN journals j ON j.id = r.journal_id`;

function hydrateRule(r: RawRule): StyleRuleRow {
  return {
    ...r,
    proposed_scope: parseJson(r.proposed_scope_json, {}),
    exempt_section_types: parseJson<string[]>(r.exempt_section_types, []),
    detector: parseDetector(r.detector),
    source_note_ids: parseJson<string[]>(r.source_note_ids, []),
    source_artifact_ids: parseJson<string[]>(r.source_artifact_ids, []),
    corpus_evidence: parseJson(r.corpus_evidence, {}),
    suppression_level: (Number(r.suppression_level) || 0) as 0 | 1 | 2,
  };
}

export async function getStyleRule(db: D1Database, id: string): Promise<StyleRuleRow | null> {
  const r = await db.prepare(`${RULE_SELECT} WHERE r.id = ?`).bind(id).first<RawRule>();
  return r ? hydrateRule(r) : null;
}

async function requireRule(db: D1Database, id: string): Promise<StyleRuleRow> {
  const r = await getStyleRule(db, id);
  if (!r) throw new DomainValidationError('not_found', `行文规则 ${id} 不存在。`);
  return r;
}

export function scopeLabel(r: Pick<StyleRuleRow, 'scope_level' | 'journal_name' | 'section_type' | 'language' | 'project_id'>): string {
  const sec = r.section_type ? SECTION_LABELS[r.section_type as SectionType] ?? r.section_type : '';
  switch (r.scope_level) {
    case 'global':
      return '全部写作';
    case 'language':
      return r.language === 'en' ? '英文写作' : '中文写作';
    case 'section_type':
      return `所有期刊·${sec}`;
    case 'journal':
      return `《${r.journal_name ?? '?'}》全文`;
    case 'journal_section':
      return `《${r.journal_name ?? '?'}》·${sec}`;
    case 'project':
      return `仅限项目 ${r.project_id ?? '?'}`;
  }
}

function strengthOf(r: Pick<StyleRuleRow, 'fixed_count' | 'overridden_count'>): number {
  const s = (1 + r.fixed_count) / (1 + r.fixed_count + 2 * r.overridden_count);
  return Math.min(1, Math.max(0.3, s));
}

export function rulePriority(r: StyleRuleRow): number {
  return Math.round(SCOPE_WEIGHTS[r.scope_level] * ORIGIN_WEIGHTS[r.origin] * strengthOf(r) * 1000) / 1000;
}

/** 规则是否适用于当前写作情境（不考虑豁免章节）。 */
function scopeMatches(r: StyleRuleRow, ctx: StyleContext): boolean {
  const lang = ctx.language ?? 'zh';
  if (r.language && r.language !== lang) return false;
  switch (r.scope_level) {
    case 'global':
      return true;
    case 'language':
      return (r.language ?? 'zh') === lang;
    case 'section_type':
      return Boolean(ctx.section_type) && r.section_type === ctx.section_type;
    case 'journal':
      return Boolean(ctx.journal_id) && r.journal_id === ctx.journal_id;
    case 'journal_section':
      return Boolean(ctx.journal_id && ctx.section_type) && r.journal_id === ctx.journal_id && r.section_type === ctx.section_type;
    case 'project':
      return Boolean(ctx.project_id) && r.project_id === ctx.project_id;
  }
}

export interface ApplicableRule {
  rule: StyleRuleRow;
  priority: number;
  effective_severity: 'hint' | 'warn';
  exempt_here: boolean;
  candidate_local: boolean;
}

/**
 * 解析当前情境下生效的规则：
 * - active / narrowed 按作用域生效；
 * - candidate 只在其来源项目内按 hint 生效（Jasmine 决策 1）；
 * - 抑制等级 ≥ 1 的规则至少 warn。
 */
export async function resolveApplicableRules(db: D1Database, ctx: StyleContext): Promise<ApplicableRule[]> {
  const { results } = await db
    .prepare(`${RULE_SELECT} WHERE r.status IN ('active', 'narrowed', 'candidate')`)
    .all<RawRule>();
  const out: ApplicableRule[] = [];
  for (const raw of results) {
    const r = hydrateRule(raw);
    const candidate = r.status === 'candidate';
    if (candidate && (!ctx.project_id || r.project_id !== ctx.project_id)) continue;
    if (!scopeMatches(r, ctx)) continue;
    const exempt = Boolean(ctx.section_type && r.exempt_section_types.includes(ctx.section_type));
    let sev: 'hint' | 'warn' = candidate ? 'hint' : r.severity;
    if (r.suppression_level >= 1) sev = 'warn';
    out.push({ rule: r, priority: rulePriority(r), effective_severity: sev, exempt_here: exempt, candidate_local: candidate });
  }
  // Jasmine 已固化 user_* 规则优先于期刊档案/内置检测，避免 40 条上限把她的习惯挤掉；
  // 同组内再按抑制等级、作用域权重与新近排序。候选试行殿后。
  out.sort((a, b) => compareApplicableRules(a, b));
  return out;
}

function originPackRank(origin: StyleRuleOrigin, candidateLocal: boolean): number {
  if (candidateLocal) return 0;
  if (origin.startsWith('user_')) return 3;
  if (origin === 'journal_profile' || origin === 'corpus_mined') return 2;
  return 1;
}

function compareApplicableRules(a: ApplicableRule, b: ApplicableRule): number {
  return (
    originPackRank(b.rule.origin, b.candidate_local) - originPackRank(a.rule.origin, a.candidate_local) ||
    b.rule.suppression_level - a.rule.suppression_level ||
    b.priority - a.priority ||
    (b.rule.updated_at > a.rule.updated_at ? 1 : -1)
  );
}

// ---------------------------------------------------------------------------
// 库内证据与冲突样本（机制 1 + 机制 7）
// ---------------------------------------------------------------------------

interface CardScanRow {
  id: string;
  paper_id: string;
  journal_id: string | null;
  journal_name: string | null;
  paper_title: string;
  section_type: string;
  original_excerpt: string;
  abstract_skeleton: string;
  excerpt_pdf_page: number;
  printed_page: string | null;
  review_status: string;
}

async function loadCardsForScan(db: D1Database, language: string): Promise<CardScanRow[]> {
  const { results } = await db
    .prepare(
      `SELECT sc.id, sc.paper_id, sc.journal_id, j.name_zh AS journal_name, p.title AS paper_title, sc.section_type,
              sc.original_excerpt, sc.abstract_skeleton, sc.excerpt_pdf_page, pg.printed_page, sc.review_status
       FROM style_cards sc
       JOIN papers p ON p.id = sc.paper_id
       LEFT JOIN journals j ON j.id = sc.journal_id
       LEFT JOIN paper_pages pg ON pg.paper_id = sc.paper_id AND pg.pdf_page = sc.excerpt_pdf_page
       WHERE sc.review_status != 'rejected' AND sc.language = ?`,
    )
    .bind(language)
    .all<CardScanRow>();
  return results;
}

/** 规则检测器命中卡片原句（卡片的 original_excerpt 即期刊真实写法）。 */
function cardTriggers(spec: DetectorSpec, card: Pick<CardScanRow, 'original_excerpt'>): boolean {
  // 枚举类内置检测在卡片短句上用宽松版本（两项即算）
  const s: DetectorSpec =
    spec.type === 'builtin' && spec.id === 'numbered_enumeration' ? { ...spec, params: { ...(spec.params ?? {}), loose: true, min_items: 2 } } : spec;
  return runDetector(s, card.original_excerpt).hits.length > 0;
}

function compact(s: string): string {
  return s.replace(/\s+/g, '');
}

export interface PassageContext {
  context_before: string;
  context_after: string;
  printed_page: string | null;
  located: boolean;
}

/** 取库内原句在其所在页正文中的前后上下文（各约 120 字）。 */
export async function getPassageContext(db: D1Database, paperId: string, pdfPage: number, excerpt: string, span = 120): Promise<PassageContext> {
  const { results } = await db
    .prepare('SELECT pdf_page, printed_page, body_text FROM paper_pages WHERE paper_id = ? AND pdf_page BETWEEN ? AND ? ORDER BY pdf_page')
    .bind(paperId, pdfPage - 1, pdfPage + 1)
    .all<{ pdf_page: number; printed_page: string | null; body_text: string }>();
  const page = results.find((r) => r.pdf_page === pdfPage);
  const printed = page?.printed_page ?? null;
  const joined = results.map((r) => compact(r.body_text)).join('');
  const ex = compact(excerpt);
  const probes = [ex.slice(0, 16), ex.slice(Math.max(0, Math.floor(ex.length / 2) - 8), Math.floor(ex.length / 2) + 8), ex.slice(-16)].filter((p) => p.length >= 8);
  for (const probe of probes) {
    const i = joined.indexOf(probe);
    if (i < 0) continue;
    const startGuess = probe === probes[0] ? i : probe === probes[probes.length - 1] ? i + probe.length - ex.length : i - Math.floor(ex.length / 2) + 8;
    const start = Math.max(0, startGuess);
    const end = Math.min(joined.length, start + ex.length);
    return {
      context_before: joined.slice(Math.max(0, start - span), start),
      context_after: joined.slice(end, end + span),
      printed_page: printed,
      located: true,
    };
  }
  return { context_before: '', context_after: '', printed_page: printed, located: false };
}

export interface CorpusEvidence {
  scanned_cards: number;
  triggered_cards: number;
  in_scope: { scanned: number; triggered: number; label: string } | null;
  by_journal_section: { journal: string | null; journal_id: string | null; section_type: string; total: number; triggered: number }[];
  baseline: { journal: string | null; section_type: string; metric: string; p50: number; p90: number; samples: number }[];
  assessment: string;
  computed_at: string;
}

const DETECTOR_METRIC: Partial<Record<string, string>> = {
  meta_narration: 'meta_narration',
  abstract_parallel: 'abstract_parallel',
  dense_enumeration: 'dense_enumeration',
  cliche_phrases: 'cliche_phrases',
};

async function computeCorpusEvidence(
  db: D1Database,
  rule: Pick<StyleRuleRow, 'detector' | 'journal_id' | 'section_type' | 'language' | 'scope_level' | 'journal_name'>,
  cards: CardScanRow[],
): Promise<{ evidence: CorpusEvidence; triggered: CardScanRow[] }> {
  const now = nowIso();
  if (!rule.detector) {
    return {
      evidence: {
        scanned_cards: cards.length,
        triggered_cards: 0,
        in_scope: null,
        by_journal_section: [],
        baseline: [],
        assessment:
          '高阶语义/结构规范（不作字面机械扫描）：已在分节写作简报、文风包与改写保深中自动注入生效；如需增加字面体检与库内卡片抽样，可点击「编辑」配置检测词句或内置检测器。',
        computed_at: now,
      },
      triggered: [],
    };
  }
  const triggered = cards.filter((c) => cardTriggers(rule.detector!, c));
  const groups = new Map<string, { journal: string | null; journal_id: string | null; section_type: string; total: number; triggered: number }>();
  const trigSet = new Set(triggered.map((c) => c.id));
  for (const c of cards) {
    const k = `${c.journal_id ?? ''}|${c.section_type}`;
    const g = groups.get(k) ?? { journal: c.journal_name, journal_id: c.journal_id, section_type: c.section_type, total: 0, triggered: 0 };
    g.total++;
    if (trigSet.has(c.id)) g.triggered++;
    groups.set(k, g);
  }
  const inScopeCards = cards.filter(
    (c) => (!rule.journal_id || c.journal_id === rule.journal_id) && (!rule.section_type || c.section_type === rule.section_type),
  );
  const inScopeTrig = inScopeCards.filter((c) => trigSet.has(c.id)).length;
  const scopeName = [rule.journal_name ? `《${rule.journal_name}》` : '全库', rule.section_type ? SECTION_LABELS[rule.section_type as SectionType] ?? rule.section_type : ''].join('');
  const byJS = [...groups.values()]
    .filter((g) => g.triggered > 0)
    .sort((a, b) => b.triggered / b.total - a.triggered / a.total || b.triggered - a.triggered)
    .slice(0, 12);

  const baseline: CorpusEvidence['baseline'] = [];
  const metric = rule.detector.type === 'builtin' ? DETECTOR_METRIC[rule.detector.id] : undefined;
  if (metric) {
    const where: string[] = [];
    const binds: unknown[] = [];
    if (rule.journal_id) (where.push('m.journal_id = ?'), binds.push(rule.journal_id));
    if (rule.section_type) (where.push('m.section_type = ?'), binds.push(rule.section_type));
    const { results } = await db
      .prepare(
        `SELECT m.journal_id, j.name_zh AS journal, m.section_type, m.metrics_json FROM journal_style_metrics m
         LEFT JOIN journals j ON j.id = m.journal_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} LIMIT 40`,
      )
      .bind(...binds)
      .all<{ journal_id: string; journal: string | null; section_type: string; metrics_json: string }>();
    for (const row of results) {
      const b = parseJson<StyleBaseline | null>(row.metrics_json, null);
      const d = b?.densities?.[metric];
      if (b && d) baseline.push({ journal: row.journal, section_type: row.section_type, metric, p50: d.p50, p90: d.p90, samples: b.samples });
    }
  }

  const ratio = inScopeCards.length ? inScopeTrig / inScopeCards.length : 0;
  let assessment: string;
  if (!inScopeCards.length) assessment = `${scopeName}暂无可比对的文法卡，建议先在你的项目内按提示生效。`;
  else if (ratio >= 0.3)
    assessment = `${scopeName}文法卡中 ${inScopeTrig}/${inScopeCards.length} 张（${Math.round(ratio * 100)}%）使用了该写法，库内写法与此规则明显冲突，需把冲突样本交 Jasmine 裁决适用情境。`;
  else if (inScopeTrig > 0)
    assessment = `${scopeName}文法卡中 ${inScopeTrig}/${inScopeCards.length} 张使用了该写法，属少数用法；建议把这几处样本交 Jasmine 判断是否构成例外。`;
  else assessment = `${scopeName}文法卡（${inScopeCards.length} 张）无一使用该写法，规则与库内写法一致。`;

  return {
    evidence: {
      scanned_cards: cards.length,
      triggered_cards: triggered.length,
      in_scope: { scanned: inScopeCards.length, triggered: inScopeTrig, label: scopeName },
      by_journal_section: byJS,
      baseline,
      assessment,
      computed_at: now,
    },
    triggered,
  };
}

async function refreshRuleCardLinks(db: D1Database, rule: StyleRuleRow, triggered: CardScanRow[]): Promise<number> {
  if (!rule.detector) {
    // 改为高阶语义规范后必须清掉旧的 tension/exemplifies，否则卡片仍被降权、后台仍显示历史张力计数
    await db.prepare(`DELETE FROM style_rule_card_links WHERE rule_id = ? AND relation != 'exception'`).bind(rule.id).run();
    return 0;
  }
  const relation = rule.rule_kind === 'prefer' ? 'exemplifies' : 'tension';
  const now = nowIso();
  // 保留 Jasmine 裁决产生的 exception 关系，其余按最新扫描重建
  await db.prepare(`DELETE FROM style_rule_card_links WHERE rule_id = ? AND relation != 'exception'`).bind(rule.id).run();
  const ids = triggered.map((c) => c.id);
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    await db.batch(
      chunk.map((cid) =>
        db.prepare(`INSERT OR IGNORE INTO style_rule_card_links (rule_id, card_id, relation, created_at) VALUES (?, ?, ?, ?)`).bind(rule.id, cid, relation, now),
      ),
    );
  }
  return ids.length;
}

export interface ConflictCase {
  case_kind: 'card' | 'corpus_passage';
  card_id: string | null;
  paper_id: string;
  paper_title: string;
  journal: string | null;
  section_type: string | null;
  section_label: string | null;
  pdf_page: number;
  printed_page: string | null;
  excerpt: string;
  abstract_skeleton: string | null;
  matched: string[];
  context_before: string;
  context_after: string;
  in_rule_scope: boolean;
}

/**
 * 机制 7：取规则的库内冲突样本（原句 + 前后文 + 出处页码），优先作用域内、已认可、未裁决的卡片。
 */
export async function getStyleConflictCases(
  db: D1Database,
  ruleId: string,
  opts: { limit?: number; include_adjudicated?: boolean; journal_id?: string | null; section_type?: string | null } = {},
): Promise<{ rule: ReturnType<typeof summarizeRule>; cases: ConflictCase[]; adjudicated: number; note: string }> {
  const rule = await requireRule(db, ruleId);
  const limit = Math.min(Math.max(opts.limit ?? 6, 1), 15);
  if (!rule.detector) {
    return {
      rule: summarizeRule(rule),
      cases: [],
      adjudicated: 0,
      note: '该规则属于高阶语义/结构规范（未绑定字面检测器），已在分节写作简报与改写保深中自动注入生效，无需机械抽取字面冲突样本；若需按具体禁用词句扫描库内卡片，可点击「编辑」配置检测器。',
    };
  }
  const { results: adjRows } = await db
    .prepare('SELECT card_id, excerpt FROM style_rule_adjudications WHERE rule_id = ?')
    .bind(rule.id)
    .all<{ card_id: string | null; excerpt: string }>();
  const adjudicatedCards = new Set(adjRows.map((a) => a.card_id).filter(Boolean) as string[]);
  const adjudicatedExcerpts = new Set(adjRows.map((a) => compact(a.excerpt).slice(0, 30)));

  const cards = await loadCardsForScan(db, rule.language ?? 'zh');
  const jFocus = opts.journal_id ?? rule.journal_id;
  const sFocus = opts.section_type ?? rule.section_type;
  const hits = cards
    .filter((c) => (!jFocus || c.journal_id === jFocus) && (!sFocus || c.section_type === sFocus))
    .filter((c) => cardTriggers(rule.detector!, c))
    .filter((c) => opts.include_adjudicated || !adjudicatedCards.has(c.id));
  const score = (c: CardScanRow) =>
    (jFocus && c.journal_id === jFocus ? 4 : 0) + (sFocus && c.section_type === sFocus ? 2 : 0) + (c.review_status === 'approved' ? 1 : 0);
  hits.sort((a, b) => score(b) - score(a));
  // 同一篇论文最多取 2 张，保证样本覆盖面
  const perPaper = new Map<string, number>();
  const picked: CardScanRow[] = [];
  for (const c of hits) {
    const n = perPaper.get(c.paper_id) ?? 0;
    if (n >= 2) continue;
    perPaper.set(c.paper_id, n + 1);
    picked.push(c);
    if (picked.length >= limit) break;
  }
  const cases: ConflictCase[] = [];
  for (const c of picked) {
    const ctx = await getPassageContext(db, c.paper_id, c.excerpt_pdf_page, c.original_excerpt);
    const det = runDetector(
      rule.detector.type === 'builtin' && rule.detector.id === 'numbered_enumeration'
        ? { ...rule.detector, params: { loose: true, min_items: 2 } }
        : rule.detector,
      c.original_excerpt,
    );
    cases.push({
      case_kind: 'card',
      card_id: c.id,
      paper_id: c.paper_id,
      paper_title: c.paper_title,
      journal: c.journal_name,
      section_type: c.section_type,
      section_label: SECTION_LABELS[c.section_type as SectionType] ?? c.section_type,
      pdf_page: c.excerpt_pdf_page,
      printed_page: ctx.printed_page ?? c.printed_page,
      excerpt: c.original_excerpt,
      abstract_skeleton: c.abstract_skeleton,
      matched: [...new Set(det.hits.map((h) => h.match))].slice(0, 4),
      context_before: ctx.context_before,
      context_after: ctx.context_after,
      in_rule_scope: (!rule.journal_id || c.journal_id === rule.journal_id) && (!rule.section_type || c.section_type === rule.section_type),
    });
  }

  // 卡片样本不足时，从作用域期刊的已精读正文补正文段落样本（若限定了章节则严格按 section_outline 页码范围抽取）
  if (cases.length < limit && jFocus) {
    const { results: pages } = await db
      .prepare(
        `SELECT pg.paper_id, pg.pdf_page, pg.printed_page, pg.body_text, p.title, j.name_zh AS journal, pa.section_outline
         FROM paper_pages pg
         JOIN papers p ON p.id = pg.paper_id
         LEFT JOIN journals j ON j.id = p.journal_id
         LEFT JOIN paper_analysis pa ON pa.paper_id = p.id
         WHERE p.journal_id = ? AND p.status IN ('theory_done', 'style_done', 'reviewed') AND pg.quality = 'ok'
         ORDER BY p.id, pg.pdf_page LIMIT 400`,
      )
      .bind(jFocus)
      .all<{
        paper_id: string;
        pdf_page: number;
        printed_page: string | null;
        body_text: string;
        title: string;
        journal: string | null;
        section_outline: string | null;
      }>();
    const usedPapers = new Set(cases.map((c) => c.paper_id));
    for (const pg of pages) {
      if (cases.length >= limit) break;
      if (usedPapers.has(pg.paper_id)) continue;
      if (sFocus) {
        const outline = parseJson<{ heading: string; section_type?: string; pdf_page_start: number; pdf_page_end: number }[]>(
          pg.section_outline ?? '[]',
          [],
        );
        if (outline.length > 0) {
          const matchedSec = outline.some(
            (sec) =>
              guessSectionType(sec.heading ?? '', sec.section_type) === sFocus &&
              typeof sec.pdf_page_start === 'number' &&
              pg.pdf_page >= sec.pdf_page_start &&
              pg.pdf_page <= (sec.pdf_page_end ?? sec.pdf_page_start),
          );
          if (!matchedSec) continue;
        } else if (sFocus === 'introduction' && pg.pdf_page > 2) {
          continue;
        }
      }
      const body = compact(pg.body_text);
      const det = runDetector(rule.detector, body);
      const h = det.hits.find((hit) => !/^表\s*\d/.test(hit.excerpt.trim()));
      if (!h) continue;
      if (adjudicatedExcerpts.has(compact(h.excerpt).slice(0, 30)) && !opts.include_adjudicated) continue;
      const i = body.indexOf(compact(h.excerpt));
      const start = i >= 0 ? i : h.index;
      usedPapers.add(pg.paper_id);
      cases.push({
        case_kind: 'corpus_passage',
        card_id: null,
        paper_id: pg.paper_id,
        paper_title: pg.title,
        journal: pg.journal,
        section_type: sFocus ?? null,
        section_label: sFocus ? (SECTION_LABELS[sFocus as SectionType] ?? sFocus) : null,
        pdf_page: pg.pdf_page,
        printed_page: pg.printed_page,
        excerpt: h.excerpt,
        abstract_skeleton: null,
        matched: [h.match],
        context_before: body.slice(Math.max(0, start - 120), start),
        context_after: body.slice(start + compact(h.excerpt).length, start + compact(h.excerpt).length + 120),
        in_rule_scope: true,
      });
    }
  }

  return {
    rule: summarizeRule(rule),
    cases,
    adjudicated: adjRows.length,
    note:
      cases.length > 0
        ? '请把每个样本的原句与上下文、篇名和印刷页码摆给 Jasmine，用一两句话说明它与规则冲突之处，请她裁决“这里可以写 / 这里不能写 / 任何情况都不能写”，并用 record_style_adjudication 记录她的原话。'
        : '库内暂无与该规则冲突的写法。',
  };
}

// ---------------------------------------------------------------------------
// 规则提出、审定、裁决
// ---------------------------------------------------------------------------

export interface ProposeStyleRuleInput {
  statement: string;
  rule_kind: StyleRuleKind;
  scope_level: StyleScopeLevel;
  journal?: string | null;
  journal_id?: string | null;
  section_type?: SectionType | null;
  language?: 'zh' | 'en' | null;
  project_id?: string | null;
  rationale?: string | null;
  applies_when?: string | null;
  exceptions?: string | null;
  detector?: DetectorSpec | null;
  severity?: 'hint' | 'warn';
  origin: StyleRuleOrigin;
  user_quote?: string | null;
  source_note_ids?: string[];
  source_artifact_ids?: string[];
  /** 仅后台由 Jasmine 本人新建时可直接生效 */
  activate?: boolean;
}

export function summarizeRule(r: StyleRuleRow) {
  return {
    id: r.id,
    version: r.version,
    status: r.status,
    statement: r.statement,
    rule_kind: r.rule_kind,
    scope: scopeLabel(r),
    scope_level: r.scope_level,
    journal_id: r.journal_id,
    journal: r.journal_name,
    section_type: r.section_type,
    language: r.language,
    project_id: r.project_id,
    applies_when: r.applies_when,
    exceptions: r.exceptions,
    exempt_section_types: r.exempt_section_types,
    severity: r.severity,
    origin: r.origin,
    origin_label: ORIGIN_LABELS[r.origin],
    user_quote: r.user_quote,
    has_detector: Boolean(r.detector),
    detector: r.detector,
    suppression_level: r.suppression_level,
    stats: {
      triggered: r.triggered_count,
      fixed: r.fixed_count,
      overridden: r.overridden_count,
      allowed_here: r.allowed_count,
      disallowed_here: r.disallowed_count,
      firm_never: r.firm_never_count,
    },
    priority: rulePriority(r),
    corpus_evidence: r.corpus_evidence,
    updated_at: r.updated_at,
  };
}

async function resolveJournalId(db: D1Database, journal?: string | null, journalId?: string | null): Promise<{ id: string | null; name: string | null }> {
  if (journalId) {
    const j = await db.prepare('SELECT id, name_zh FROM journals WHERE id = ?').bind(journalId).first<{ id: string; name_zh: string }>();
    if (!j) throw new DomainValidationError('journal_not_found', `期刊 ${journalId} 不存在。`);
    return { id: j.id, name: j.name_zh };
  }
  if (journal) {
    const j = await findJournalByName(db, journal);
    if (!j) throw new DomainValidationError('journal_not_found', `未找到期刊“${journal}”。`);
    return { id: j.id, name: j.name_zh };
  }
  return { id: null, name: null };
}

function validateScope(level: StyleScopeLevel, f: { journal_id: string | null; section_type: string | null; project_id: string | null }): void {
  if ((level === 'journal' || level === 'journal_section') && !f.journal_id) {
    throw new DomainValidationError('invalid_scope', '期刊级规则必须指定期刊。');
  }
  if ((level === 'section_type' || level === 'journal_section') && !f.section_type) {
    throw new DomainValidationError('invalid_scope', '章节级规则必须指定 section_type。');
  }
  if (level === 'project' && !f.project_id) throw new DomainValidationError('invalid_scope', '项目级规则必须指定 project_id。');
  if (f.section_type && !(SECTION_TYPES as readonly string[]).includes(f.section_type)) {
    throw new DomainValidationError('invalid_scope', `未知章节类型 ${f.section_type}。`);
  }
}

export async function proposeStyleRule(db: D1Database, actor: Actor, input: ProposeStyleRuleInput, meta: WriteMeta = {}) {
  const statement = input.statement.trim();
  if (statement.length < 6) throw new DomainValidationError('invalid_content', '规则表述过短，请写成“在什么情境下、避免/偏好怎样的推进方式”。');
  const isUserOrigin = input.origin.startsWith('user_');
  if (actor.actor === 'ai' && isUserOrigin && !input.user_quote?.trim() && !(input.source_note_ids ?? []).length) {
    throw new DomainValidationError('quote_required', '来源为 Jasmine 的规则必须附她的原话（user_quote）或原话笔记编号（source_note_ids）。');
  }
  if (actor.actor === 'ai' && input.origin === 'system_builtin') {
    throw new DomainValidationError('invalid_origin', 'system_builtin 只用于迁移内置检测，AI 不得以此来源新建规则。');
  }
  const j = await resolveJournalId(db, input.journal, input.journal_id);
  const sectionType = input.section_type ?? null;
  const projectId = input.project_id ?? null;
  validateScope(input.scope_level, { journal_id: j.id, section_type: sectionType, project_id: projectId });
  if (projectId) {
    const p = await db.prepare('SELECT id FROM writing_projects WHERE id = ?').bind(projectId).first();
    if (!p) throw new DomainValidationError('not_found', `写作项目 ${projectId} 不存在。`);
  }
  // 候选规则只在来源项目内生效：AI 提出的规则若无项目，只能等 Jasmine 确认后才生效
  const status: StyleRuleStatus = actor.actor === 'user' && input.activate !== false ? 'active' : 'candidate';
  const id = newId('sr');
  const now = nowIso();
  const draftRule: StyleRuleRow = {
    id,
    version: 1,
    supersedes_id: null,
    scope_level: input.scope_level,
    journal_id: j.id,
    journal_name: j.name,
    section_type: sectionType,
    language: input.language ?? 'zh',
    project_id: projectId,
    proposed_scope: {},
    rule_kind: input.rule_kind,
    statement,
    rationale: input.rationale ?? null,
    applies_when: input.applies_when ?? null,
    exceptions: input.exceptions ?? null,
    exempt_section_types: [],
    detector:
      input.detector === undefined
        ? inferDetectorFromStatement(statement, input.rule_kind)
        : input.detector
          ? requireSafeDetector(input.detector)
          : null,
    severity: input.severity ?? 'warn',
    origin: input.origin,
    user_quote: input.user_quote ?? null,
    source_note_ids: input.source_note_ids ?? [],
    source_artifact_ids: input.source_artifact_ids ?? [],
    corpus_evidence: {},
    triggered_count: 0,
    fixed_count: 0,
    overridden_count: 0,
    allowed_count: 0,
    disallowed_count: 0,
    firm_never_count: 0,
    suppression_level: 0,
    last_triggered_at: null,
    status,
    created_by: actor.actor,
    client: actor.client,
    model: actor.model ?? null,
    session_id: meta.session_id ?? null,
    created_at: now,
    updated_at: now,
    reviewed_at: status === 'active' ? now : null,
    review_note: null,
  };
  if (input.detector && !draftRule.detector) {
    throw new DomainValidationError('invalid_detector', '检测器格式不合法：应为 {type:"builtin", id} 或安全的 {type:"regex", pattern}。');
  }
  const cards = await loadCardsForScan(db, draftRule.language ?? 'zh');
  const { evidence, triggered } = await computeCorpusEvidence(db, draftRule, cards);
  await db.batch([
    db
      .prepare(
        `INSERT INTO style_rules (id, version, scope_level, journal_id, section_type, language, project_id, proposed_scope_json, rule_kind, statement,
           rationale, applies_when, exceptions, exempt_section_types, detector, severity, origin, user_quote, source_note_ids, source_artifact_ids,
           corpus_evidence, status, created_by, client, model, session_id, created_at, updated_at, reviewed_at)
         VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        draftRule.scope_level,
        draftRule.journal_id,
        draftRule.section_type,
        draftRule.language,
        draftRule.project_id,
        JSON.stringify({ scope_level: draftRule.scope_level, journal_id: draftRule.journal_id, section_type: draftRule.section_type }),
        draftRule.rule_kind,
        statement,
        draftRule.rationale,
        draftRule.applies_when,
        draftRule.exceptions,
        draftRule.detector ? JSON.stringify(draftRule.detector) : null,
        draftRule.severity,
        draftRule.origin,
        draftRule.user_quote,
        JSON.stringify(draftRule.source_note_ids),
        JSON.stringify(draftRule.source_artifact_ids),
        JSON.stringify(evidence),
        status,
        actor.actor,
        actor.client,
        actor.model ?? null,
        meta.session_id ?? null,
        now,
        now,
        draftRule.reviewed_at,
      ),
    activityStmt(db, actor, { action: 'create', entity_type: 'style_rule', entity_id: id, summary: `行文规则（${status}）：${clip(statement, 120)}` }),
  ]);
  const saved = (await getStyleRule(db, id))!;
  await refreshRuleCardLinks(db, saved, triggered);
  const conflicts = triggered.length ? await getStyleConflictCases(db, id, { limit: 4 }) : null;
  return {
    rule: summarizeRule(saved),
    corpus_evidence: evidence,
    conflict_cases: conflicts?.cases ?? [],
    next_step:
      status === 'candidate'
        ? `规则已作为候选入库${projectId ? `，即刻在项目 ${projectId} 内按提示生效` : '（未挂项目，确认前不生效）'}。请把库内核验结论${triggered.length ? '与冲突样本（原句 + 上下文 + 出处页码）' : ''}告诉 Jasmine，请她确认作用域；跨项目生效须她一句话确认后调用 review_style_rule(action="activate")。`
        : '规则已生效。',
  };
}

export interface ReviewStyleRuleInput {
  rule_id: string;
  action: StyleReviewAction;
  user_confirmation?: string | null;
  patch?: {
    statement?: string;
    rule_kind?: StyleRuleKind;
    rationale?: string | null;
    applies_when?: string | null;
    exceptions?: string | null;
    scope_level?: StyleScopeLevel;
    journal?: string | null;
    journal_id?: string | null;
    section_type?: SectionType | null;
    language?: 'zh' | 'en' | null;
    severity?: 'hint' | 'warn';
    exempt_section_types?: string[];
    detector?: DetectorSpec | null;
  };
}

export async function reviewStyleRule(db: D1Database, actor: Actor, input: ReviewStyleRuleInput, meta: WriteMeta = {}) {
  const rule = await requireRule(db, input.rule_id);
  const confirmation = input.user_confirmation?.trim() || null;
  if (actor.actor === 'ai' && !confirmation) {
    throw new DomainValidationError('confirmation_required', '审定行文规则须附 Jasmine 的原话（user_confirmation）。');
  }
  if (rule.origin === 'system_builtin' && input.action === 'reject') {
    throw new DomainValidationError('invalid_action', '内置检测规则不可驳回，可改为 retire（停用）或收窄。');
  }
  const p = input.patch ?? {};
  let journalId = rule.journal_id;
  if (p.journal !== undefined || p.journal_id !== undefined) {
    journalId = (await resolveJournalId(db, p.journal ?? null, p.journal_id ?? null)).id;
  }
  const nextStatement = p.statement?.trim() || rule.statement;
  const nextKind = p.rule_kind ?? rule.rule_kind;
  const nextDetector =
    p.detector !== undefined
      ? p.detector
        ? requireSafeDetector(p.detector)
        : null
      : input.action === 'update' && !rule.detector && p.statement !== undefined && nextStatement !== rule.statement
        ? inferDetectorFromStatement(nextStatement, nextKind)
        : rule.detector;
  const next = {
    statement: nextStatement,
    rule_kind: nextKind,
    rationale: p.rationale !== undefined ? p.rationale : rule.rationale,
    applies_when: p.applies_when !== undefined ? p.applies_when : rule.applies_when,
    exceptions: p.exceptions !== undefined ? p.exceptions : rule.exceptions,
    scope_level: p.scope_level ?? rule.scope_level,
    journal_id: journalId,
    section_type: p.section_type !== undefined ? p.section_type : rule.section_type,
    language: p.language !== undefined ? p.language : rule.language,
    severity: p.severity ?? rule.severity,
    exempt_section_types: p.exempt_section_types ?? rule.exempt_section_types,
    detector: nextDetector,
  };
  validateScope(next.scope_level, { journal_id: next.journal_id, section_type: next.section_type, project_id: rule.project_id });
  const statusMap: Record<StyleReviewAction, StyleRuleStatus> = {
    activate: 'active',
    narrow: 'narrowed',
    retire: 'retired',
    reject: 'rejected',
    update: rule.status,
  };
  const status = statusMap[input.action];
  const now = nowIso();
  const changedContent =
    next.statement !== rule.statement ||
    next.rule_kind !== rule.rule_kind ||
    next.scope_level !== rule.scope_level ||
    next.journal_id !== rule.journal_id ||
    next.section_type !== rule.section_type ||
    next.exceptions !== rule.exceptions ||
    next.applies_when !== rule.applies_when ||
    next.language !== rule.language ||
    next.severity !== rule.severity ||
    next.rationale !== rule.rationale ||
    JSON.stringify(next.exempt_section_types) !== JSON.stringify(rule.exempt_section_types) ||
    JSON.stringify(next.detector) !== JSON.stringify(rule.detector);
  await db.batch([
    db
      .prepare(
        `UPDATE style_rules SET statement = ?, rule_kind = ?, rationale = ?, applies_when = ?, exceptions = ?, scope_level = ?, journal_id = ?, section_type = ?,
           language = ?, severity = ?, exempt_section_types = ?, detector = ?, status = ?, version = version + ?, reviewed_at = ?, review_note = ?,
           updated_at = ? WHERE id = ?`,
      )
      .bind(
        next.statement,
        next.rule_kind,
        next.rationale,
        next.applies_when,
        next.exceptions,
        next.scope_level,
        next.journal_id,
        next.section_type,
        next.language,
        next.severity,
        JSON.stringify([...new Set(next.exempt_section_types)]),
        next.detector ? JSON.stringify(next.detector) : null,
        status,
        changedContent ? 1 : 0,
        now,
        confirmation ?? (actor.actor === 'user' ? `后台操作（${actor.client}）` : null),
        now,
        rule.id,
      ),
    activityStmt(db, actor, {
      action: `style_rule_${input.action}`,
      entity_type: 'style_rule',
      entity_id: rule.id,
      summary: `${clip(next.statement, 80)}｜${input.action}${confirmation ? `｜${clip(confirmation, 120)}` : ''}`,
      diff: { before: summarizeRule(rule), session_id: meta.session_id ?? null },
    }),
  ]);
  let saved = (await getStyleRule(db, rule.id))!;
  if (status === 'rejected' || status === 'retired') {
    await db.prepare('DELETE FROM style_rule_card_links WHERE rule_id = ?').bind(rule.id).run();
  } else if (changedContent || p.detector !== undefined) {
    const cards = await loadCardsForScan(db, saved.language ?? 'zh');
    const { evidence, triggered } = await computeCorpusEvidence(db, saved, cards);
    await db.prepare('UPDATE style_rules SET corpus_evidence = ? WHERE id = ?').bind(JSON.stringify(evidence), rule.id).run();
    await refreshRuleCardLinks(db, saved, triggered);
    saved = (await getStyleRule(db, rule.id))!;
  }
  return { rule: summarizeRule(saved) };
}

export interface RecordAdjudicationInput {
  rule_id: string;
  case_kind: 'card' | 'corpus_passage' | 'draft_sentence';
  card_id?: string | null;
  paper_id?: string | null;
  artifact_id?: string | null;
  pdf_page?: number | null;
  printed_page?: string | null;
  section_type?: SectionType | null;
  excerpt: string;
  context_before?: string | null;
  context_after?: string | null;
  verdict: StyleVerdict;
  user_reason: string;
  learned_condition?: string | null;
  /** allowed_here 时可指定该章节类型整体豁免 */
  applies_to_section_type?: SectionType | null;
}

export function suppressionFor(firmNever: number, allowed: number): 0 | 1 | 2 {
  const effective = Math.max(0, firmNever - allowed);
  if (effective >= FIRM_NEVER_THRESHOLD) return 2;
  if (effective >= 1) return 1;
  return 0;
}

async function recountAdjudicationStats(db: D1Database, ruleId: string): Promise<{ allowed: number; disallowed: number; never: number }> {
  const { results } = await db
    .prepare('SELECT card_id, excerpt, verdict FROM style_rule_adjudications WHERE rule_id = ?')
    .bind(ruleId)
    .all<{ card_id: string | null; excerpt: string; verdict: StyleVerdict }>();
  const allowed = new Set<string>();
  const disallowed = new Set<string>();
  const never = new Set<string>();
  for (const row of results) {
    const key = row.card_id || `ex:${row.excerpt}`;
    if (row.verdict === 'allowed_here') allowed.add(key);
    else if (row.verdict === 'disallowed_here') disallowed.add(key);
    else if (row.verdict === 'never') never.add(key);
  }
  return { allowed: allowed.size, disallowed: disallowed.size, never: never.size };
}

/** 机制 7：记录 Jasmine 对一个冲突样本的裁决，更新豁免章节、计数与抑制等级。 */
export async function recordStyleAdjudication(db: D1Database, actor: Actor, input: RecordAdjudicationInput, meta: WriteMeta = {}) {
  const rule = await requireRule(db, input.rule_id);
  const reason = input.user_reason.trim();
  if (reason.length < 2) throw new DomainValidationError('quote_required', '裁决必须记录 Jasmine 的原话（user_reason）。');
  if (input.case_kind === 'card' && !input.card_id) {
    throw new DomainValidationError('invalid_content', '卡片裁决必须提供 card_id。');
  }
  let paperId = input.paper_id ?? null;
  let sectionType = input.section_type ?? null;
  let pdfPage = input.pdf_page ?? null;
  if (input.card_id) {
    const c = await db
      .prepare('SELECT id, paper_id, section_type, excerpt_pdf_page FROM style_cards WHERE id = ?')
      .bind(input.card_id)
      .first<{ id: string; paper_id: string; section_type: string; excerpt_pdf_page: number }>();
    if (!c) throw new DomainValidationError('not_found', `文法卡 ${input.card_id} 不存在。`);
    if (paperId && paperId !== c.paper_id) {
      throw new DomainValidationError('id_mismatch', `card_id 与 paper_id 不一致：卡片属于 ${c.paper_id}。`);
    }
    paperId = c.paper_id;
    sectionType = sectionType ?? (c.section_type as SectionType);
    pdfPage = pdfPage ?? c.excerpt_pdf_page;
  } else if (paperId) {
    const p = await db.prepare('SELECT id FROM papers WHERE id = ?').bind(paperId).first();
    if (!p) throw new DomainValidationError('not_found', `论文 ${paperId} 不存在。`);
  }
  if (input.artifact_id) {
    const art = await db
      .prepare('SELECT id, project_id FROM project_artifacts WHERE id = ?')
      .bind(input.artifact_id)
      .first<{ id: string; project_id: string }>();
    if (!art) throw new DomainValidationError('not_found', `产物 ${input.artifact_id} 不存在。`);
    if (rule.project_id && art.project_id !== rule.project_id) {
      throw new DomainValidationError('id_mismatch', 'artifact_id 不属于该规则的来源项目。');
    }
  }
  const existing = input.card_id
    ? await db
        .prepare('SELECT id, verdict FROM style_rule_adjudications WHERE rule_id = ? AND card_id = ? ORDER BY created_at DESC LIMIT 1')
        .bind(rule.id, input.card_id)
        .first<{ id: string; verdict: string }>()
    : await db
        .prepare('SELECT id, verdict FROM style_rule_adjudications WHERE rule_id = ? AND card_id IS NULL AND excerpt = ? ORDER BY created_at DESC LIMIT 1')
        .bind(rule.id, clip(input.excerpt, 1200))
        .first<{ id: string; verdict: string }>();
  const id = existing?.id ?? newId('sra');
  const now = nowIso();
  const exempt = new Set(rule.exempt_section_types);
  if (input.verdict === 'allowed_here' && input.applies_to_section_type) exempt.add(input.applies_to_section_type);
  const effectiveLearnedCondition =
    input.learned_condition?.trim() ||
    ((input.verdict === 'allowed_here' || input.verdict === 'disallowed_here') && reason.trim() ? clip(reason.trim(), 200) : '') ||
    null;
  const stmts: D1PreparedStatement[] = [
    existing
      ? db
          .prepare(
            `UPDATE style_rule_adjudications SET case_kind = ?, paper_id = ?, artifact_id = ?, pdf_page = ?, printed_page = ?, section_type = ?,
               excerpt = ?, context_before = ?, context_after = ?, verdict = ?, user_reason = ?, learned_condition = ?, applies_to_section_type = ?,
               client = ?, model = ?, session_id = ? WHERE id = ?`,
          )
          .bind(
            input.case_kind,
            paperId,
            input.artifact_id ?? null,
            pdfPage,
            input.printed_page ?? null,
            sectionType,
            clip(input.excerpt, 1200),
            input.context_before ? clip(input.context_before, 600) : null,
            input.context_after ? clip(input.context_after, 600) : null,
            input.verdict,
            reason,
            effectiveLearnedCondition,
            input.applies_to_section_type ?? null,
            actor.client,
            actor.model ?? null,
            meta.session_id ?? null,
            id,
          )
      : db
          .prepare(
            `INSERT INTO style_rule_adjudications (id, rule_id, case_kind, card_id, paper_id, artifact_id, pdf_page, printed_page, section_type, excerpt,
           context_before, context_after, verdict, user_reason, learned_condition, applies_to_section_type, client, model, session_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            id,
            rule.id,
            input.case_kind,
            input.card_id ?? null,
            paperId,
            input.artifact_id ?? null,
            pdfPage,
            input.printed_page ?? null,
            sectionType,
            clip(input.excerpt, 1200),
            input.context_before ? clip(input.context_before, 600) : null,
            input.context_after ? clip(input.context_after, 600) : null,
            input.verdict,
            reason,
            effectiveLearnedCondition,
            input.applies_to_section_type ?? null,
            actor.client,
            actor.model ?? null,
            meta.session_id ?? null,
            now,
          ),
    activityStmt(db, actor, {
      action: 'style_adjudication',
      entity_type: 'style_rule',
      entity_id: rule.id,
      summary: `${clip(rule.statement, 60)}｜${input.verdict}｜${clip(reason, 120)}`,
    }),
  ];
  if (input.card_id) {
    const relation = input.verdict === 'allowed_here' ? 'exception' : rule.rule_kind === 'prefer' ? 'exemplifies' : 'tension';
    stmts.push(
      db
        .prepare(
          `INSERT INTO style_rule_card_links (rule_id, card_id, relation, note, created_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (rule_id, card_id) DO UPDATE SET relation = excluded.relation, note = excluded.note`,
        )
        .bind(rule.id, input.card_id, relation, clip(input.learned_condition || reason, 300), now),
    );
  }
  await db.batch(stmts);
  const counts = await recountAdjudicationStats(db, rule.id);
  const allowed = counts.allowed;
  const never = counts.never;
  const level = suppressionFor(never, allowed);
  await db
    .prepare(
      `UPDATE style_rules SET allowed_count = ?, disallowed_count = ?, firm_never_count = ?, suppression_level = ?,
         exempt_section_types = ?, updated_at = ? WHERE id = ?`,
    )
    .bind(allowed, counts.disallowed, never, level, JSON.stringify([...exempt]), now, rule.id)
    .run();
  const saved = (await getStyleRule(db, rule.id))!;
  const hints: string[] = [];
  if (level === 2 && rule.suppression_level < 2) {
    hints.push(`Jasmine 已 ${never} 次明确否定这种写法：此后检索将排除与之冲突的文法卡，简报给出强指令，体检持续告警（仍不硬性阻断）。`);
  } else if (level === 1 && rule.suppression_level === 0) {
    hints.push('规则升级为告警级，冲突文法卡在检索中明显降权。');
  }
  if (input.verdict === 'allowed_here') {
    hints.push(
      input.applies_to_section_type
        ? `已把「${SECTION_LABELS[input.applies_to_section_type]}」列为该规则的豁免章节。`
        : '已记录可写情境；若同类情境反复出现，建议用 review_style_rule(action="narrow") 把条件写进 exceptions。',
    );
    if (never > 0) hints.push('该规则既有“任何情况都不能写”的裁决，又有“这里可以写”的裁决，建议请 Jasmine 明确收窄条件。');
  }
  return { adjudication_id: id, rule: summarizeRule(saved), hints };
}

export async function listStyleRules(
  db: D1Database,
  q: { status?: StyleRuleStatus | 'live' | 'all'; scope_level?: StyleScopeLevel; origin?: StyleRuleOrigin; journal_id?: string; project_id?: string; q?: string; limit?: number } = {},
) {
  const where: string[] = [];
  const binds: unknown[] = [];
  const st = q.status ?? 'live';
  if (st === 'live') where.push("r.status IN ('candidate', 'active', 'narrowed')");
  else if (st !== 'all') (where.push('r.status = ?'), binds.push(st));
  if (q.scope_level) (where.push('r.scope_level = ?'), binds.push(q.scope_level));
  if (q.origin) (where.push('r.origin = ?'), binds.push(q.origin));
  if (q.journal_id) (where.push('r.journal_id = ?'), binds.push(q.journal_id));
  if (q.project_id) (where.push('r.project_id = ?'), binds.push(q.project_id));
  if (q.q) {
    const like = d1LikePattern(q.q);
    where.push("(r.statement LIKE ? OR coalesce(r.user_quote, '') LIKE ?)");
    binds.push(like, like);
  }
  const limit = Math.min(Math.max(q.limit ?? 100, 1), 300);
  const { results } = await db
    .prepare(`${RULE_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.updated_at DESC LIMIT ?`)
    .bind(...binds, limit)
    .all<RawRule>();
  const rules = results.map(hydrateRule);
  const ids = rules.map((r) => r.id);
  const linkCounts = new Map<string, { tension: number; exemplifies: number; exception: number }>();
  const adjCounts = new Map<string, number>();
  if (ids.length) {
    const lk = await queryInChunks<{ rule_id: string; relation: 'tension' | 'exemplifies' | 'exception'; n: number }>(
      db,
      ids,
      (ph) => `SELECT rule_id, relation, count(*) AS n FROM style_rule_card_links WHERE rule_id IN (${ph}) GROUP BY rule_id, relation`,
    );
    for (const l of lk) {
      const c = linkCounts.get(l.rule_id) ?? { tension: 0, exemplifies: 0, exception: 0 };
      c[l.relation] = l.n;
      linkCounts.set(l.rule_id, c);
    }
    const ad = await queryInChunks<{ rule_id: string; n: number }>(
      db,
      ids,
      (ph) => `SELECT rule_id, count(*) AS n FROM style_rule_adjudications WHERE rule_id IN (${ph}) GROUP BY rule_id`,
    );
    for (const a of ad) adjCounts.set(a.rule_id, a.n);
  }
  return {
    count: rules.length,
    rules: rules.map((r) => ({
      ...summarizeRule(r),
      card_links: linkCounts.get(r.id) ?? { tension: 0, exemplifies: 0, exception: 0 },
      adjudications: adjCounts.get(r.id) ?? 0,
    })),
  };
}

export async function listStyleAdjudications(db: D1Database, ruleId: string) {
  const { results } = await db
    .prepare(
      `SELECT a.*, p.title AS paper_title FROM style_rule_adjudications a LEFT JOIN papers p ON p.id = a.paper_id
       WHERE a.rule_id = ? ORDER BY a.created_at DESC LIMIT 100`,
    )
    .bind(ruleId)
    .all<Record<string, unknown>>();
  return results;
}

// ---------------------------------------------------------------------------
// 卡片标注、文风包与体检（机制 2–6）
// ---------------------------------------------------------------------------

export interface CardAnnotation {
  tension: { rule_id: string; statement: string; suppression_level: number; guidance: string }[];
  exemplifies: { rule_id: string; statement: string }[];
  exceptions: { rule_id: string; statement: string; note: string | null }[];
  preference_score: number;
  excluded: boolean;
}

/** 为一批卡片计算与当前生效规则的张力 / 示范关系与偏好分。 */
export async function annotateCards(db: D1Database, cardIds: string[], applicable: ApplicableRule[]): Promise<Map<string, CardAnnotation>> {
  const out = new Map<string, CardAnnotation>();
  const ids = [...new Set(cardIds)].slice(0, 200);
  for (const id of ids) out.set(id, { tension: [], exemplifies: [], exceptions: [], preference_score: 0, excluded: false });
  if (!ids.length) return out;
  const ruleById = new Map(applicable.map((a) => [a.rule.id, a]));
  const links = await queryInChunks<{ rule_id: string; card_id: string; relation: string; note: string | null }>(
    db,
    ids,
    (ph) => `SELECT rule_id, card_id, relation, note FROM style_rule_card_links WHERE card_id IN (${ph})`,
  );
  for (const l of links) {
    const a = ruleById.get(l.rule_id);
    const ann = out.get(l.card_id);
    if (!a || !ann || a.exempt_here) continue;
    if (l.relation === 'tension') {
      ann.tension.push({
        rule_id: a.rule.id,
        statement: a.rule.statement,
        suppression_level: a.rule.suppression_level,
        guidance:
          a.rule.suppression_level >= 2
            ? 'Jasmine 已多次明确否定此类写法：不要借鉴本卡的相应句式。'
            : '只借鉴本卡的论证推进与问题结构，避开与该规则冲突的具体句式。',
      });
    } else if (l.relation === 'exemplifies') ann.exemplifies.push({ rule_id: a.rule.id, statement: a.rule.statement });
    else ann.exceptions.push({ rule_id: a.rule.id, statement: a.rule.statement, note: l.note });
  }
  const sig = await queryInChunks<{ card_id: string; outcome: string; n: number }>(
    db,
    ids,
    (ph) => `SELECT card_id, outcome, count(*) AS n FROM style_card_signals WHERE card_id IN (${ph}) GROUP BY card_id, outcome`,
  );
  for (const s of sig) {
    const ann = out.get(s.card_id);
    if (ann) ann.preference_score += (CARD_SIGNAL_WEIGHTS[s.outcome] ?? 0) * s.n;
  }
  for (const ann of out.values()) {
    ann.preference_score += ann.exemplifies.length * 1 - ann.tension.reduce((acc, t) => acc + (t.suppression_level >= 1 ? 3 : 1), 0);
    ann.excluded = ann.tension.some((t) => t.suppression_level >= 2);
  }
  return out;
}

/** 按期刊主基准层级与次要偏好重排卡片：排除最高抑制等级的张力卡，优先尊重 tier_rank（目标刊 > 主流非WEP核心C刊 > WEP次要参考），同层级内再参考个人偏好分。 */
export function rerankCards<T extends { id: string; tier_rank?: number }>(
  cards: T[],
  ann: Map<string, CardAnnotation>,
): { kept: T[]; excluded: string[] } {
  const excluded: string[] = [];
  const kept = cards
    .map((c, i) => ({ c, i, a: ann.get(c.id) }))
    .filter(({ c, a }) => {
      if (a?.excluded) {
        excluded.push(c.id);
        return false;
      }
      return true;
    })
    .sort((x, y) => (x.c.tier_rank ?? 0) - (y.c.tier_rank ?? 0) || (y.a?.preference_score ?? 0) - (x.a?.preference_score ?? 0) || x.i - y.i)
    .map(({ c }) => c);
  return { kept, excluded };
}

export async function getJournalStyleBaseline(db: D1Database, journalId: string | null | undefined, sectionType: string | null | undefined) {
  if (!journalId || !sectionType) return null;
  const row = await db
    .prepare('SELECT metrics_json, paper_count, char_count, computed_at FROM journal_style_metrics WHERE journal_id = ? AND section_type = ?')
    .bind(journalId, sectionType)
    .first<{ metrics_json: string; paper_count: number; char_count: number; computed_at: string }>();
  if (!row) return null;
  const b = parseJson<StyleBaseline | null>(row.metrics_json, null);
  if (!b) return null;
  return { ...b, paper_count: row.paper_count, char_count: row.char_count, computed_at: row.computed_at };
}

function baselineSummary(b: NonNullable<Awaited<ReturnType<typeof getJournalStyleBaseline>>>): string {
  const d = b.densities ?? {};
  return [
    `样本 ${b.samples ?? b.paper_count} 个章节（${b.paper_count} 篇）`,
    `平均句长约 ${Math.round(b.avg_sentence_len?.mean ?? 0)} 字`,
    `顿号三项以上并列 P90 ≈ ${d.dense_enumeration?.p90 ?? 0} 处/千字`,
    `抽象名词并列 P90 ≈ ${d.abstract_parallel?.p90 ?? 0} 处/千字`,
    `元叙事句 P90 ≈ ${d.meta_narration?.p90 ?? 0} 处/千字`,
    `含“第一……第二”枚举的章节占 ${Math.round((b.numbered_enumeration_ratio ?? 0) * 100)}%`,
    `含方法/材料交代的章节占 ${Math.round((b.method_paragraph_ratio ?? 0) * 100)}%`,
  ].join('；');
}

export interface StylePack {
  context: StyleContext & { journal_name: string | null };
  rules: {
    id: string;
    statement: string;
    rule_kind: StyleRuleKind;
    scope: string;
    origin: string;
    applies_when: string | null;
    exceptions: string | null;
    severity: 'hint' | 'warn';
    suppression_level: number;
    candidate_local: boolean;
    instruction: string;
  }[];
  exempt_here: { id: string; statement: string }[];
  exemplars: { id: string; diagnosis: string | null; before: string; after: string; author: string; from_same_project: boolean }[];
  baseline: { summary: string; detail: NonNullable<Awaited<ReturnType<typeof getJournalStyleBaseline>>> } | null;
  arbitration_order: string[];
}

const ARBITRATION_ORDER = [
  '① 引证零幻觉与证据台账（[[E..]]、needs_user 禁引、直接引语须核验）',
  '② 反照抄文法卡原句史实（只学句法推进与复句组织，不抄具体史实）',
  '③ 对话协同指令执行与已固化行文要求（Jasmine 当场指令与固化规则 applicable_rules 必严格执行；她提出的习惯与要求必原话留痕、沉淀并长期固化；落笔时以库内 C 刊成熟学术句法承载，绝不降维成浅白短句）',
  '④ 目标期刊风格档案与库内 C 刊重要文章真实文法/句法（正面文风语域与去模板保深的第一主基准，个人随手文笔风格与历史范例让位于库内主流 C 刊学术句法；《世界经济与政治》仅投该刊时重点参考，投其他刊时次要考虑）',
  '⑤ 章节结构与自然段四步论证弧线（对齐库内 C 刊同章节复句密度与衔接节奏）',
  '⑥ 个人历史改写范例（your_exemplars，作次要句式纠偏参考）与模型默认写作习惯',
];

/** 写前文风包：适用规则 ≤ 40（确保已固化习惯零截断遗漏）、正反例 ≤ 3、期刊章节基线摘要。 */
export async function resolveStylePack(db: D1Database, ctx: StyleContext, opts: { max_rules?: number; max_exemplars?: number } = {}): Promise<StylePack> {
  const applicable = await resolveApplicableRules(db, ctx);
  const live = applicable.filter((a) => !a.exempt_here);
  const maxRules = opts.max_rules ?? 40;
  const rules = live.slice(0, maxRules).map((a) => ({
    id: a.rule.id,
    statement: a.rule.statement,
    rule_kind: a.rule.rule_kind,
    scope: scopeLabel(a.rule),
    origin: ORIGIN_LABELS[a.rule.origin],
    applies_when: a.rule.applies_when,
    exceptions: a.rule.exceptions,
    severity: a.effective_severity,
    suppression_level: a.rule.suppression_level,
    candidate_local: a.candidate_local,
    instruction:
      a.rule.suppression_level >= 2
        ? `强约束：Jasmine 已 ${a.rule.firm_never_count} 次明确否定，本节不得出现此类写法；确需保留须在 style_overrides 写明理由。`
        : a.candidate_local
          ? '候选规则（本项目内试行）：尽量遵守，违反时体检给出提示。'
          : a.effective_severity === 'warn'
            ? '遵守；确有实质理由保留时在 style_overrides 中说明。'
            : '参考。',
  }));
  const journal = ctx.journal_id
    ? await db.prepare('SELECT name_zh FROM journals WHERE id = ?').bind(ctx.journal_id).first<{ name_zh: string }>()
    : null;

  const maxEx = opts.max_exemplars ?? 3;
  const exemplars: StylePack['exemplars'] = [];
  if (maxEx > 0) {
    const ruleIds = live.map((a) => a.rule.id);
    const { results } = await db
      .prepare(
        `SELECT id, rule_id, project_id, section_type, before_text, after_text, before_skeleton, after_skeleton, diagnosis, author_of_after, status
         FROM style_exemplars WHERE status != 'rejected' AND (section_type = ? OR section_type IS NULL)
         ORDER BY CASE status WHEN 'gold' THEN 0 ELSE 1 END, CASE author_of_after WHEN 'user' THEN 0 WHEN 'ai_approved' THEN 1 ELSE 2 END, created_at DESC
         LIMIT 40`,
      )
      .bind(ctx.section_type ?? '')
      .all<{
        id: string;
        rule_id: string | null;
        project_id: string | null;
        before_text: string;
        after_text: string;
        before_skeleton: string | null;
        after_skeleton: string | null;
        diagnosis: string | null;
        author_of_after: string;
        status: string;
      }>();
    for (const e of results) {
      if (exemplars.length >= maxEx) break;
      const same = Boolean(ctx.project_id && e.project_id === ctx.project_id);
      if (e.rule_id && !ruleIds.includes(e.rule_id) && !same) continue;
      // 跨项目只注入去事实化骨架，避免把别的项目的事实带进本稿；同项目候选例也可用
      if (!same && (e.status !== 'gold' || !e.before_skeleton || !e.after_skeleton)) continue;
      if (!same && (detectSkeletonFactLeaks(e.before_skeleton!).length || detectSkeletonFactLeaks(e.after_skeleton!).length)) continue;
      exemplars.push({
        id: e.id,
        diagnosis: e.diagnosis,
        before: same ? e.before_text : e.before_skeleton!,
        after: same ? e.after_text : e.after_skeleton!,
        author: e.author_of_after,
        from_same_project: same,
      });
    }
  }
  const b = await getJournalStyleBaseline(db, ctx.journal_id, ctx.section_type);
  return {
    context: { ...ctx, journal_name: journal?.name_zh ?? null },
    rules,
    exempt_here: applicable.filter((a) => a.exempt_here).map((a) => ({ id: a.rule.id, statement: a.rule.statement })),
    exemplars,
    baseline: b ? { summary: baselineSummary(b), detail: b } : null,
    arbitration_order: ARBITRATION_ORDER,
  };
}

export interface StyleCheckItem {
  rule_id: string;
  statement: string;
  origin: StyleRuleOrigin;
  severity: 'hint' | 'warn';
  hits: string[];
  density: number;
  calibrated: string | null;
  overridden_reason: string | null;
  suppression_level: number;
}

export interface StyleEvaluation {
  warnings: string[];
  hints: string[];
  items: StyleCheckItem[];
  triggered_rule_ids: string[];
  /** 以告警级命中且未豁免的规则（认可时计入 overridden） */
  warned_rule_ids: string[];
  overridden_rule_ids: string[];
  metrics: StyleMetricSample;
  baseline_summary: string | null;
}

/**
 * 统一文风体检：简报、保存体检、统稿体检共用，保证同一句式结论一致。
 * - 系统内置 / 语料挖掘规则：目标期刊同章节已认可卡片使用同类写法、或密度不高于基线 P90 时降为提示；
 * - Jasmine 的规则不被语料自动降级（冲突交她裁决），只附基线数字作参照；
 * - style_overrides 声明的豁免不告警，但记录在案。
 */
export async function evaluateDraftStyle(
  db: D1Database,
  input: { md: string; ctx: StyleContext; style_overrides?: { rule_id: string; reason: string }[] },
): Promise<StyleEvaluation> {
  const text = normalizeForStyle(input.md);
  const applicable = await resolveApplicableRules(db, input.ctx);
  const baseline = await getJournalStyleBaseline(db, input.ctx.journal_id, input.ctx.section_type);
  const applicableById = new Map(applicable.map((a) => [a.rule.id, a]));
  const overrides = new Map<string, string>();
  const rejectedOverrides: string[] = [];
  let firmOverrideCount = 0;
  for (const o of input.style_overrides ?? []) {
    const rule = applicableById.get(o.rule_id)?.rule;
    const reason = (o.reason ?? '').trim();
    if (!rule) {
      rejectedOverrides.push(`豁免未生效：规则 ${o.rule_id} 不存在或不适用于本节。`);
      continue;
    }
    if (isPerfunctoryOverrideReason(reason)) {
      rejectedOverrides.push(`豁免未生效：规则 ${o.rule_id} 的理由过短或流于形式。`);
      continue;
    }
    if (rule.suppression_level >= 2) {
      if (reason.length < STYLE_OVERRIDE_FIRM_REASON_MIN) {
        rejectedOverrides.push(`豁免未生效：抑制等级 2 的规则 ${o.rule_id} 须写明不少于 ${STYLE_OVERRIDE_FIRM_REASON_MIN} 字的实质理由。`);
        continue;
      }
      firmOverrideCount++;
      if (firmOverrideCount > 1) {
        rejectedOverrides.push(`豁免未生效：不得一次性批量豁免多条抑制等级 2 的规则（${o.rule_id}）。`);
        continue;
      }
    }
    overrides.set(o.rule_id, reason);
  }
  let calibCards: { original_excerpt: string }[] | null = null;
  const items: StyleCheckItem[] = [];
  for (const a of applicable) {
    const r = a.rule;
    if (!r.detector || a.exempt_here) continue;
    const res = runDetector(r.detector, text);
    if (!res.hits.length) continue;
    let severity = a.effective_severity;
    let calibrated: string | null = null;
    const corpusDriven = r.origin === 'system_builtin' || r.origin === 'corpus_mined';
    if (corpusDriven && r.suppression_level === 0) {
      if (input.ctx.journal_id && input.ctx.section_type) {
        if (!calibCards) {
          const { results } = await db
            .prepare(`SELECT original_excerpt FROM style_cards WHERE journal_id = ? AND section_type = ? AND review_status = 'approved' LIMIT 120`)
            .bind(input.ctx.journal_id, input.ctx.section_type)
            .all<{ original_excerpt: string }>();
          calibCards = results;
        }
        const using = calibCards.filter((c) => cardTriggers(r.detector!, c)).length;
        if (using > 0) {
          severity = 'hint';
          calibrated = `目标期刊同章节已认可文法卡中有 ${using} 张使用同类写法，降为提示。`;
        }
      }
      const metric = r.detector.type === 'builtin' ? DETECTOR_METRIC[r.detector.id] : undefined;
      const p90 = metric && baseline ? baseline.densities[metric]?.p90 : undefined;
      if (!calibrated && p90 !== undefined && baseline && baseline.samples >= 5 && res.density <= p90) {
        severity = 'hint';
        calibrated = `本节密度 ${res.density} 处/千字，未超过目标期刊同章节基线 P90（${p90}），降为提示。`;
      }
    } else if (baseline && r.detector.type === 'builtin') {
      const metric = DETECTOR_METRIC[r.detector.id];
      const d = metric ? baseline.densities[metric] : undefined;
      if (d) calibrated = `参照：本节 ${res.density} 处/千字；目标期刊同章节 P50 ${d.p50}、P90 ${d.p90}。`;
    }
    items.push({
      rule_id: r.id,
      statement: r.statement,
      origin: r.origin,
      severity,
      hits: [...new Set(res.hits.map((h) => h.excerpt))].slice(0, 3),
      density: res.density,
      calibrated,
      overridden_reason: overrides.get(r.id) ?? null,
      suppression_level: r.suppression_level,
    });
  }
  const warnings: string[] = [];
  const hints: string[] = [...rejectedOverrides];
  for (const it of items) {
    if (it.overridden_reason) {
      hints.push(`【已声明豁免·${it.rule_id}】${it.statement}。理由：${clip(it.overridden_reason, 80)}`);
      continue;
    }
    const tag = it.origin.startsWith('user_') ? '你的行文规则' : it.origin === 'system_builtin' ? '内置检测' : ORIGIN_LABELS[it.origin];
    const firm = it.suppression_level >= 2 ? '（Jasmine 已多次明确否定此写法）' : '';
    const msg = `【${tag}·${it.rule_id}】${it.statement}${firm}。命中：「${clip(it.hits[0] ?? '', 60)}」${it.hits.length > 1 ? ` 等 ${it.hits.length} 处` : ''}${it.calibrated ? `；${it.calibrated}` : ''}`;
    (it.severity === 'warn' ? warnings : hints).push(msg);
  }
  return {
    warnings,
    hints,
    items,
    triggered_rule_ids: items.filter((i) => !i.overridden_reason).map((i) => i.rule_id),
    warned_rule_ids: items.filter((i) => !i.overridden_reason && i.severity === 'warn').map((i) => i.rule_id),
    overridden_rule_ids: items.filter((i) => i.overridden_reason).map((i) => i.rule_id),
    metrics: computeStyleMetrics(text),
    baseline_summary: baseline ? baselineSummary(baseline) : null,
  };
}

export async function markRulesTriggered(db: D1Database, ruleIds: string[]): Promise<void> {
  const ids = [...new Set(ruleIds)];
  if (!ids.length) return;
  const now = nowIso();
  await db.batch(ids.map((id) => db.prepare('UPDATE style_rules SET triggered_count = triggered_count + 1, last_triggered_at = ? WHERE id = ?').bind(now, id)));
}

// ---------------------------------------------------------------------------
// 学习回路：卡片信号、改稿差分、认可升级
// ---------------------------------------------------------------------------

export async function recordCardSignals(
  db: D1Database,
  cardIds: string[],
  outcome: 'referenced' | 'in_approved_draft' | 'in_rejected_draft' | 'rewritten_away' | 'user_endorsed',
  ref: { project_id?: string | null; artifact_id?: string | null },
): Promise<number> {
  const ids = [...new Set(cardIds.filter(Boolean))].slice(0, 50);
  if (!ids.length) return 0;
  const results = await queryInChunks<{ id: string }>(db, ids, (ph) => `SELECT id FROM style_cards WHERE id IN (${ph})`);
  const now = nowIso();
  if (!results.length) return 0;
  await db.batch(
    results.map((c) =>
      db
        .prepare(`INSERT OR IGNORE INTO style_card_signals (id, card_id, project_id, artifact_id, outcome, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .bind(newId('scs'), c.id, ref.project_id ?? null, ref.artifact_id ?? null, outcome, now),
    ),
  );
  return results.length;
}

interface ArtifactLite {
  id: string;
  project_id: string;
  section_key: string | null;
  version: number;
  content_md: string;
  content_json: string;
  status: string;
  created_by: string;
}

/** 新版分节稿保存后，与上一版做句级差分，写入候选正反例；被删句段借鉴的卡片记 rewritten_away。 */
export async function mineRevisionPairs(
  db: D1Database,
  actor: Actor,
  input: {
    project_id: string;
    after_artifact_id: string;
    before_artifact_id?: string | null;
    section_type?: string | null;
    journal_id?: string | null;
    rule_id?: string | null;
  },
  meta: WriteMeta = {},
): Promise<{ pairs: number; before_artifact_id: string | null }> {
  const after = await db.prepare('SELECT * FROM project_artifacts WHERE id = ?').bind(input.after_artifact_id).first<ArtifactLite>();
  if (!after) return { pairs: 0, before_artifact_id: null };
  let before: ArtifactLite | null = null;
  if (input.before_artifact_id) {
    before = await db.prepare('SELECT * FROM project_artifacts WHERE id = ?').bind(input.before_artifact_id).first<ArtifactLite>();
    if (
      !before ||
      before.project_id !== after.project_id ||
      (before.section_key ?? '') !== (after.section_key ?? '') ||
      before.id === after.id
    ) {
      throw new DomainValidationError('invalid_base', 'base_artifact_id 必须是同一项目同一章节的另一版分节稿。');
    }
  } else {
    if (after.version <= 1) return { pairs: 0, before_artifact_id: null };
    before = await db
      .prepare(
        `SELECT * FROM project_artifacts WHERE project_id = ? AND kind = 'section_draft' AND coalesce(section_key, '') = ? AND version < ?
         ORDER BY version DESC LIMIT 1`,
      )
      .bind(after.project_id, after.section_key ?? '', after.version)
      .first<ArtifactLite>();
  }
  if (!before) return { pairs: 0, before_artifact_id: null };
  const pairs = diffSentences(before.content_md, after.content_md, 6).filter((p) => p.similarity < 0.95);
  const now = nowIso();
  const author = after.created_by === 'user' ? 'user' : 'ai';
  const stmts = pairs.map((p) =>
    db
      .prepare(
        `INSERT INTO style_exemplars (id, rule_id, project_id, before_artifact_id, after_artifact_id, section_type, journal_id, before_text, after_text,
           author_of_after, status, client, model, session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'candidate', ?, ?, ?, ?, ?)`,
      )
      .bind(
        newId('sx'),
        input.rule_id ?? null,
        after.project_id,
        before.id,
        after.id,
        input.section_type ?? null,
        input.journal_id ?? null,
        clip(p.before, 1200),
        clip(p.after, 1200),
        author,
        actor.client,
        actor.model ?? null,
        meta.session_id ?? null,
        now,
        now,
      ),
  );
  if (stmts.length) await db.batch(stmts);
  // 上一版借鉴、新版不再借鉴的卡片 → rewritten_away（仅在 Jasmine 亲手改写时记）
  if (author === 'user') {
    const prevCards = parseJson<Record<string, unknown>>(before.content_json, {}).style_card_ids_referenced as string[] | undefined;
    const nowCards = new Set((parseJson<Record<string, unknown>>(after.content_json, {}).style_card_ids_referenced as string[] | undefined) ?? []);
    const dropped = (prevCards ?? []).filter((c) => !nowCards.has(c));
    if (dropped.length) await recordCardSignals(db, dropped, 'rewritten_away', { project_id: after.project_id, artifact_id: after.id });
  }
  return { pairs: stmts.length, before_artifact_id: before.id };
}

/** 分节稿获认可 / 驳回时的学习信号。 */
export async function onSectionDraftReviewed(
  db: D1Database,
  art: { id: string; project_id: string; content_json: Record<string, unknown> },
  decision: 'approve' | 'reject',
): Promise<void> {
  const fresh = await db.prepare('SELECT content_json FROM project_artifacts WHERE id = ?').bind(art.id).first<{ content_json: string }>();
  const contentJson = fresh ? parseJson<Record<string, unknown>>(fresh.content_json, art.content_json) : art.content_json;
  if (decision === 'approve' && contentJson.style_learning_applied === true) return;
  const refCards = ((contentJson.style_card_ids_referenced as string[] | undefined) ?? []).filter(Boolean);
  const now = nowIso();
  if (decision === 'approve') {
    await recordCardSignals(db, refCards, 'in_approved_draft', { project_id: art.project_id, artifact_id: art.id });
    await db
      .prepare(
        `UPDATE style_exemplars SET status = 'gold', author_of_after = CASE author_of_after WHEN 'ai' THEN 'ai_approved' ELSE author_of_after END, updated_at = ?
         WHERE after_artifact_id = ? AND status = 'candidate'`,
      )
      .bind(now, art.id)
      .run();
    const check = contentJson.style_check as { warned_rule_ids?: string[]; overridden_rule_ids?: string[] } | undefined;
    const overridden = [...new Set([...(check?.overridden_rule_ids ?? []), ...(check?.warned_rule_ids ?? [])])];
    // 带告警或带豁免仍获认可 → 规则 overridden + 1（机制 6）
    if (overridden.length) {
      await db.batch(overridden.map((id) => db.prepare('UPDATE style_rules SET overridden_count = overridden_count + 1, updated_at = ? WHERE id = ?').bind(now, id)));
    }
    // 上一版触发、本版已消除的规则 → fixed + 1
    const prev = await db
      .prepare(
        `SELECT content_json FROM project_artifacts WHERE project_id = ? AND kind = 'section_draft'
         AND coalesce(section_key, '') = (SELECT coalesce(section_key, '') FROM project_artifacts WHERE id = ?)
         AND version < (SELECT version FROM project_artifacts WHERE id = ?) ORDER BY version DESC LIMIT 1`,
      )
      .bind(art.project_id, art.id, art.id)
      .first<{ content_json: string }>();
    const prevTrig = (parseJson<Record<string, unknown>>(prev?.content_json, {}).style_check as { warned_rule_ids?: string[] } | undefined)?.warned_rule_ids ?? [];
    const fixed = prevTrig.filter((id) => !overridden.includes(id));
    if (fixed.length) {
      await db.batch(fixed.map((id) => db.prepare('UPDATE style_rules SET fixed_count = fixed_count + 1, updated_at = ? WHERE id = ?').bind(now, id)));
    }
    await db
      .prepare('UPDATE project_artifacts SET content_json = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify({ ...contentJson, style_learning_applied: true }), now, art.id)
      .run();
  } else {
    await recordCardSignals(db, refCards, 'in_rejected_draft', { project_id: art.project_id, artifact_id: art.id });
  }
}

export async function listStyleExemplars(db: D1Database, q: { rule_id?: string; project_id?: string; status?: string; limit?: number }) {
  const where: string[] = [];
  const binds: unknown[] = [];
  if (q.rule_id) (where.push('rule_id = ?'), binds.push(q.rule_id));
  if (q.project_id) (where.push('project_id = ?'), binds.push(q.project_id));
  if (q.status) (where.push('status = ?'), binds.push(q.status));
  const { results } = await db
    .prepare(`SELECT * FROM style_exemplars ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`)
    .bind(...binds, Math.min(q.limit ?? 50, 200))
    .all<Record<string, unknown>>();
  return results;
}

/** MCP 整理正反例时不回传库内原句，避免跨项目原文经客户端扩散。 */
export function styleExemplarWithoutRawText(row: Record<string, unknown>) {
  const { before_text: _before, after_text: _after, ...rest } = row;
  return { ...rest, raw_text_omitted: true };
}

/**
 * 刚登记的亲手改写差分对：客户端已提交本节全文，需要对照句级改写归纳病因。
 * 仍去掉与本次诊断无关的内部字段。
 */
export function styleExemplarForMcpRevision(row: Record<string, unknown>) {
  return {
    id: row.id,
    rule_id: row.rule_id ?? null,
    project_id: row.project_id ?? null,
    section_type: row.section_type ?? null,
    before_text: row.before_text,
    after_text: row.after_text,
    before_skeleton: row.before_skeleton ?? null,
    after_skeleton: row.after_skeleton ?? null,
    diagnosis: row.diagnosis ?? null,
    author_of_after: row.author_of_after,
    status: row.status,
  };
}

export interface CurateExemplarInput {
  exemplar_id?: string | null;
  /** 新建时必填 */
  before_text?: string;
  after_text?: string;
  project_id?: string | null;
  section_type?: SectionType | null;
  journal_id?: string | null;
  rule_id?: string | null;
  before_skeleton?: string | null;
  after_skeleton?: string | null;
  diagnosis?: string | null;
  author_of_after?: 'user' | 'ai_approved' | 'ai';
  status?: 'candidate' | 'gold' | 'rejected';
}

export async function curateStyleExemplar(db: D1Database, actor: Actor, input: CurateExemplarInput, meta: WriteMeta = {}) {
  const now = nowIso();
  const skeletonCheck = (s: string | null | undefined) => {
    if (!s) return;
    const leaks = detectSkeletonFactLeaks(s);
    if (leaks.length) {
      throw new DomainValidationError(
        'skeleton_not_defactualized',
        `骨架「${clip(s, 40)}」仍含具体事实${leaks.slice(0, 3).join('；')}，跨项目注入前须去事实化（以……代替具体事实）。`,
      );
    }
  };
  skeletonCheck(input.before_skeleton);
  skeletonCheck(input.after_skeleton);
  if (actor.actor === 'ai' && input.status === 'gold') {
    throw new DomainValidationError('approval_required', '正反例升为 gold 须待对应分节稿经 Jasmine 认可，AI 不得直接标定。');
  }
  if (actor.actor === 'ai' && input.author_of_after === 'user') {
    throw new DomainValidationError('identity_forbidden', 'AI 不得把正反例作者标为 user；亲手改写须走 record_user_revision。');
  }
  if (input.exemplar_id) {
    const cur = await db.prepare('SELECT id FROM style_exemplars WHERE id = ?').bind(input.exemplar_id).first();
    if (!cur) throw new DomainValidationError('not_found', `正反例 ${input.exemplar_id} 不存在。`);
    await db
      .prepare(
        `UPDATE style_exemplars SET rule_id = coalesce(?, rule_id), before_skeleton = coalesce(?, before_skeleton), after_skeleton = coalesce(?, after_skeleton),
           diagnosis = coalesce(?, diagnosis), status = coalesce(?, status), author_of_after = coalesce(?, author_of_after), updated_at = ? WHERE id = ?`,
      )
      .bind(
        input.rule_id ?? null,
        input.before_skeleton ?? null,
        input.after_skeleton ?? null,
        input.diagnosis ?? null,
        input.status ?? null,
        input.author_of_after ?? null,
        now,
        input.exemplar_id,
      )
      .run();
    return { exemplar: await db.prepare('SELECT * FROM style_exemplars WHERE id = ?').bind(input.exemplar_id).first() };
  }
  if (!input.before_text?.trim() || !input.after_text?.trim()) {
    throw new DomainValidationError('invalid_content', '新建正反例须同时提供改写前后原句（before_text / after_text）。');
  }
  const id = newId('sx');
  await db
    .prepare(
      `INSERT INTO style_exemplars (id, rule_id, project_id, section_type, journal_id, before_text, after_text, before_skeleton, after_skeleton, diagnosis,
         author_of_after, status, client, model, session_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.rule_id ?? null,
      input.project_id ?? null,
      input.section_type ?? null,
      input.journal_id ?? null,
      clip(input.before_text, 1200),
      clip(input.after_text, 1200),
      input.before_skeleton ?? null,
      input.after_skeleton ?? null,
      input.diagnosis ?? null,
      input.author_of_after ?? 'ai',
      input.status ?? 'candidate',
      actor.client,
      actor.model ?? null,
      meta.session_id ?? null,
      now,
      now,
    )
    .run();
  return { exemplar: await db.prepare('SELECT * FROM style_exemplars WHERE id = ?').bind(id).first() };
}

// ---------------------------------------------------------------------------
// 会话摘要与整理
// ---------------------------------------------------------------------------

export async function styleMemoryDigest(db: D1Database, opts: { project_id?: string | null } = {}) {
  const { results } = await db.prepare(`${RULE_SELECT} WHERE r.status IN ('active', 'narrowed', 'candidate')`).all<RawRule>();
  const rules = results.map(hydrateRule);
  const userRules = rules.filter((r) => r.origin !== 'system_builtin');
  const active = userRules
    .filter((r) => r.status !== 'candidate')
    .sort((a, b) => {
      const userRank = (r: StyleRuleRow) => (r.origin.startsWith('user_') ? 1 : 0);
      return (
        userRank(b) - userRank(a) ||
        b.suppression_level - a.suppression_level ||
        rulePriority(b) - rulePriority(a) ||
        (b.updated_at > a.updated_at ? 1 : -1)
      );
    });
  const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
  const recent = userRules.filter((r) => r.updated_at >= weekAgo);
  const candidates = userRules.filter((r) => r.status === 'candidate');
  const { results: pendingConflicts } = await db
    .prepare(
      `SELECT l.rule_id, count(*) AS n FROM style_rule_card_links l
       JOIN style_rules r ON r.id = l.rule_id AND r.status IN ('candidate', 'active', 'narrowed') AND r.origin != 'system_builtin'
       WHERE l.relation = 'tension' AND l.card_id NOT IN (SELECT card_id FROM style_rule_adjudications WHERE rule_id = l.rule_id AND card_id IS NOT NULL)
       GROUP BY l.rule_id`,
    )
    .all<{ rule_id: string; n: number }>();
  const brief = (r: StyleRuleRow) => ({ id: r.id, statement: r.statement, scope: scopeLabel(r), status: r.status, suppression_level: r.suppression_level });
  return {
    active_rules: active.slice(0, 40).map(brief),
    active_total: active.length,
    recent_changes: recent.slice(0, 20).map(brief),
    pending_candidates: candidates.map((r) => ({ ...brief(r), project_id: r.project_id, in_this_project: Boolean(opts.project_id && r.project_id === opts.project_id) })),
    suppressed: userRules.filter((r) => r.suppression_level >= 2).map(brief),
    conflicts_awaiting_adjudication: pendingConflicts.map((p) => ({ rule_id: p.rule_id, unadjudicated_cards: p.n })),
    instruction:
      '协同铁律：1) 个人随手文笔偏好让位于库内主流 C 刊重要文章学术风格；2) 但在对话协同论文时，Jasmine 当场下达的指令必须严格执行，她在对话中提到的所有习惯、禁忌与要求必须 100% 记住（add_note 原话留痕）、结构化沉淀（propose_style_rule）并长期固化遵守（候选规则请她确认作用域后 activate；与库内写法冲突时用 get_style_conflict_cases 摆出上下文交她拍板裁决后固化）；落笔兑现其要求时以库内主流 C 刊厚重学术句法承载。',
  };
}

export async function consolidateStyleMemory(db: D1Database) {
  const { results } = await db.prepare(`${RULE_SELECT} WHERE r.status IN ('active', 'narrowed', 'candidate')`).all<RawRule>();
  const rules = results.map(hydrateRule);
  const duplicates: { a: string; b: string; similarity: number; a_statement: string; b_statement: string }[] = [];
  for (let i = 0; i < rules.length; i++) {
    for (let j = i + 1; j < rules.length; j++) {
      const sim = bigramJaccard(rules[i]!.statement, rules[j]!.statement);
      if (sim >= 0.6) duplicates.push({ a: rules[i]!.id, b: rules[j]!.id, similarity: Math.round(sim * 100) / 100, a_statement: rules[i]!.statement, b_statement: rules[j]!.statement });
    }
  }
  const conflicts: { avoid: string; prefer: string; note: string }[] = [];
  for (const a of rules.filter((r) => r.rule_kind === 'avoid')) {
    for (const p of rules.filter((r) => r.rule_kind === 'prefer')) {
      if (a.scope_level === p.scope_level && a.journal_id === p.journal_id && a.section_type === p.section_type && bigramJaccard(a.statement, p.statement) >= 0.35) {
        conflicts.push({ avoid: a.id, prefer: p.id, note: '同一作用域下“避免”与“偏好”表述相近，请确认二者是否矛盾。' });
      }
    }
  }
  const sixtyAgo = new Date(Date.now() - 60 * 86400_000).toISOString();
  const stale = rules.filter((r) => r.status !== 'candidate' && r.origin !== 'system_builtin' && r.triggered_count === 0 && r.created_at < sixtyAgo);
  const narrowing = rules.filter((r) => r.overridden_count >= NARROWING_OVERRIDE_THRESHOLD || (r.allowed_count >= 1 && r.firm_never_count >= 1));
  const candidates = rules.filter((r) => r.status === 'candidate');

  // Stage ④ 专属：从多轮改稿版本链（v1 → 最终认可定稿 / 亲手改稿）与改写正反例中离线归因隐式偏好（零写时延迟）
  const [{ results: draftChains }, { results: exemplarRows }] = await Promise.all([
    db
      .prepare(
        `SELECT first_art.project_id, first_art.section_key,
                first_art.content_md AS before_md,
                final_art.content_md AS after_md,
                final_art.created_by AS final_author
         FROM project_artifacts first_art
         JOIN project_artifacts final_art
           ON final_art.project_id = first_art.project_id
          AND final_art.section_key = first_art.section_key
          AND final_art.kind = 'section_draft'
         WHERE first_art.kind = 'section_draft'
           AND first_art.section_key IS NOT NULL
           AND first_art.version = 1
           AND final_art.version > 1
           AND (final_art.status = 'approved' OR final_art.created_by = 'user')
           AND final_art.version = (
             SELECT MAX(pa2.version)
             FROM project_artifacts pa2
             WHERE pa2.project_id = first_art.project_id
               AND pa2.section_key = first_art.section_key
               AND pa2.kind = 'section_draft'
               AND (pa2.status = 'approved' OR pa2.created_by = 'user')
           )
         ORDER BY final_art.updated_at DESC
         LIMIT 36`,
      )
      .all<{
        project_id: string;
        section_key: string;
        before_md: string;
        after_md: string;
        final_author: string;
      }>(),
    db
      .prepare(
        `SELECT project_id, section_type, before_text, after_text, author_of_after
         FROM style_exemplars
         WHERE status != 'rejected' AND before_text != '' AND after_text != ''
         ORDER BY updated_at DESC
         LIMIT 40`,
      )
      .all<{
        project_id: string | null;
        section_type: string | null;
        before_text: string;
        after_text: string;
        author_of_after: string;
      }>(),
  ]);

  const revisionPairs: RevisionPairForAttribution[] = [
    ...draftChains.map((r) => ({
      source_kind: 'section_chain' as const,
      project_id: r.project_id,
      section_key: r.section_key,
      is_user_authored: r.final_author === 'user',
      before_text: r.before_md.slice(0, 6000),
      after_text: r.after_md.slice(0, 6000),
    })),
    ...exemplarRows.map((e) => ({
      source_kind: 'exemplar' as const,
      project_id: e.project_id,
      section_key: e.section_type,
      is_user_authored: e.author_of_after === 'user',
      before_text: e.before_text,
      after_text: e.after_text,
    })),
  ];

  const existingUserStatements = rules
    .filter((r) => r.origin !== 'system_builtin')
    .map((r) => r.statement);
  const implicitAttributions = detectMultiRoundImplicitPreferences(revisionPairs, existingUserStatements);

  return {
    duplicates,
    kind_conflicts: conflicts,
    stale_rules: stale.map((r) => ({ id: r.id, statement: r.statement, created_at: r.created_at })),
    narrowing_proposals: narrowing.map((r) => ({
      id: r.id,
      statement: r.statement,
      overridden: r.overridden_count,
      allowed_here: r.allowed_count,
      firm_never: r.firm_never_count,
      exempt_section_types: r.exempt_section_types,
      suggestion: '根据豁免与“这里可以写”的裁决，补写 exceptions 或缩小作用域，提交 Jasmine 确认。',
    })),
    candidates_awaiting_scope: candidates.map((r) => ({ id: r.id, statement: r.statement, scope: scopeLabel(r), project_id: r.project_id })),
    implicit_revision_attributions: implicitAttributions,
  };
}

// ---------------------------------------------------------------------------
// 语料基线（只用已精读论文正文，按章节切分；Jasmine 决策 3）
// ---------------------------------------------------------------------------

const HEADING_SECTION_GUESS: [RegExp, SectionType][] = [
  [/引言|导论|导言|问题的提出|前言/, 'introduction'],
  [/结语|结论|结束语|余论|总结/, 'conclusion'],
  [/文献|研究综述|既有研究/, 'literature_review'],
  [/理论|分析框架|框架/, 'theory_framework'],
  [/研究设计|方法|数据|样本/, 'research_design'],
];

function guessSectionType(heading: string, explicit?: string): SectionType | null {
  if (explicit && (SECTION_TYPES as readonly string[]).includes(explicit)) return explicit as SectionType;
  for (const [re, t] of HEADING_SECTION_GUESS) if (re.test(heading)) return t;
  return null;
}

/** 从页文本中截取某一章节的正文（以本节标题与下一节标题为界）。 */
export function sliceSectionText(
  pages: { pdf_page: number; body_text: string }[],
  sec: { heading: string; pdf_page_start: number; pdf_page_end: number },
  nextHeading: string | null,
): string {
  const inRange = pages.filter((p) => p.pdf_page >= sec.pdf_page_start && p.pdf_page <= sec.pdf_page_end);
  let text = inRange.map((p) => p.body_text).join('\n');
  const head = compact(sec.heading).replace(/^[一二三四五六七八九十（）()0-9.、\s]+/, '').slice(0, 8);
  if (head.length >= 2) {
    const i = text.indexOf(head);
    if (i >= 0) text = text.slice(i + head.length);
  }
  if (nextHeading) {
    const nh = compact(nextHeading).replace(/^[一二三四五六七八九十（）()0-9.、\s]+/, '').slice(0, 8);
    if (nh.length >= 2) {
      const j = text.lastIndexOf(nh);
      if (j > 0) text = text.slice(0, j);
    }
  }
  return text;
}

export async function computeJournalStyleMetrics(db: D1Database, opts: { journal_id?: string | null } = {}) {
  const where = ["p.status IN ('theory_done', 'style_done', 'reviewed')", 'p.journal_id IS NOT NULL'];
  const binds: unknown[] = [];
  if (opts.journal_id) (where.push('p.journal_id = ?'), binds.push(opts.journal_id));
  const { results: papers } = await db
    .prepare(`SELECT p.id, p.journal_id, a.section_outline FROM papers p JOIN paper_analysis a ON a.paper_id = p.id WHERE ${where.join(' AND ')}`)
    .bind(...binds)
    .all<{ id: string; journal_id: string; section_outline: string }>();
  const buckets = new Map<string, { journal_id: string; section_type: string; samples: StyleMetricSample[]; papers: Set<string>; chars: number }>();
  for (const p of papers) {
    const outline = parseJson<{ heading: string; section_type?: string; pdf_page_start: number; pdf_page_end: number }[]>(p.section_outline, []);
    if (!outline.length) continue;
    const { results: pages } = await db
      .prepare(`SELECT pdf_page, body_text FROM paper_pages WHERE paper_id = ? AND quality != 'garbled' ORDER BY pdf_page`)
      .bind(p.id)
      .all<{ pdf_page: number; body_text: string }>();
    if (!pages.length) continue;
    const perType = new Map<SectionType, string>();
    outline.forEach((sec, idx) => {
      const t = guessSectionType(sec.heading ?? '', sec.section_type);
      if (!t || typeof sec.pdf_page_start !== 'number') return;
      const txt = sliceSectionText(pages, { ...sec, pdf_page_end: sec.pdf_page_end ?? sec.pdf_page_start }, outline[idx + 1]?.heading ?? null);
      if (countChars(txt) < 200) return;
      perType.set(t, `${perType.get(t) ?? ''}\n${txt}`);
    });
    for (const [t, txt] of perType) {
      const k = `${p.journal_id}|${t}`;
      const b = buckets.get(k) ?? { journal_id: p.journal_id, section_type: t, samples: [], papers: new Set<string>(), chars: 0 };
      const m = computeStyleMetrics(txt);
      b.samples.push(m);
      b.papers.add(p.id);
      b.chars += m.chars;
      buckets.set(k, b);
    }
  }
  const now = nowIso();
  const rows = [...buckets.values()];
  for (let i = 0; i < rows.length; i += 40) {
    await db.batch(
      rows.slice(i, i + 40).map((b) =>
        db
          .prepare(
            `INSERT INTO journal_style_metrics (journal_id, section_type, metrics_json, paper_count, char_count, computed_at) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (journal_id, section_type) DO UPDATE SET metrics_json = excluded.metrics_json, paper_count = excluded.paper_count,
               char_count = excluded.char_count, computed_at = excluded.computed_at`,
          )
          .bind(b.journal_id, b.section_type, JSON.stringify(aggregateStyleMetrics(b.samples)), b.papers.size, b.chars, now),
      ),
    );
  }
  return {
    papers_scanned: papers.length,
    baselines: rows.map((b) => ({ journal_id: b.journal_id, section_type: b.section_type, samples: b.samples.length, papers: b.papers.size })),
  };
}

// ---------------------------------------------------------------------------
// 项目学术底座加载、局部改写学术锚点回挂与深度防坍缩静默校验
// ---------------------------------------------------------------------------

function collectPaperIdsBounded(v: unknown, out: Set<string>, key = '', depth = 0): void {
  if (depth > 5 || out.size >= 30 || v == null) return;
  if (Array.isArray(v)) {
    for (const x of v) {
      if (typeof x === 'string' && /paper_ids?$/.test(key)) out.add(x);
      else collectPaperIdsBounded(x, out, key, depth + 1);
    }
  } else if (typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      collectPaperIdsBounded(x, out, k, depth + 1);
    }
  } else if (typeof v === 'string' && /paper_id$/.test(key)) {
    out.add(v);
  }
}

function collectStringsBounded(v: unknown, out: string[], depth = 0): void {
  if (depth > 4 || out.length >= 60 || v == null) return;
  if (typeof v === 'string') {
    if (v.trim().length >= 3) out.push(v.trim());
  } else if (Array.isArray(v)) {
    for (const x of v) collectStringsBounded(x, out, depth + 1);
  } else if (typeof v === 'object') {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'style_check' || k === 'user_revision_confirmation') continue;
      collectStringsBounded(x, out, depth + 1);
    }
  }
}

export interface ProjectAcademicAnchors {
  section_plan: {
    section_key: string;
    heading: string;
    section_type: SectionType | null;
    purpose: string | null;
    moves: string[];
  } | null;
  topic_card: {
    title: unknown;
    research_question: unknown;
    puzzle: unknown;
    causal_chain: unknown;
  } | null;
  argument: {
    core_argument: unknown;
    mechanism: unknown;
    competing_explanations: unknown;
    scope_conditions: unknown;
  } | null;
  cited_or_section_evidence: {
    code: string;
    kind: string;
    exact_quote_verified: boolean;
    claim_or_summary: string;
    excerpt: string | null;
    source_citation: string | null;
    printed_page: string | null;
    note: string | null;
  }[];
  linked_theory_models: {
    paper_id: string;
    paper_title: string;
    label: string;
    paradigm: string | null;
    dependent_var: string | null;
    mechanism_summary: string[];
    scope_conditions: string | null;
  }[];
  concept_pool: string[];
}

async function fetchEffectiveProjectArtifactJson(db: D1Database, projectId: string, kind: string): Promise<Record<string, unknown> | null> {
  const row = await db
    .prepare(
      `SELECT content_json FROM project_artifacts
       WHERE project_id = ? AND kind = ? AND status NOT IN ('rejected', 'superseded')
       ORDER BY CASE status WHEN 'approved' THEN 0 ELSE 1 END, version DESC LIMIT 1`,
    )
    .bind(projectId, kind)
    .first<{ content_json: string }>();
  return row ? parseJson<Record<string, unknown>>(row.content_json, {}) : null;
}

/** 加载写作项目的学术硬核底座（题卡谜题、论证框架、本节证据精确命题、关联理论模型与核心学理术语池）。 */
export async function loadProjectAcademicAnchors(
  db: D1Database,
  projectId: string,
  opts: { section_key?: string | null; text?: string | null } = {},
): Promise<ProjectAcademicAnchors> {
  const [topicJson, argJson, outlineJson] = await Promise.all([
    fetchEffectiveProjectArtifactJson(db, projectId, 'topic_card'),
    fetchEffectiveProjectArtifactJson(db, projectId, 'argument'),
    fetchEffectiveProjectArtifactJson(db, projectId, 'outline'),
  ]);

  let sectionPlan: ProjectAcademicAnchors['section_plan'] = null;
  if (opts.section_key && outlineJson && Array.isArray(outlineJson.sections)) {
    const found = (outlineJson.sections as Record<string, unknown>[]).find((s) => s.section_key === opts.section_key);
    if (found) {
      const rawSt = typeof found.section_type === 'string' ? found.section_type : '';
      sectionPlan = {
        section_key: String(found.section_key),
        heading: String(found.heading ?? ''),
        section_type: (SECTION_TYPES as readonly string[]).includes(rawSt) ? (rawSt as SectionType) : null,
        purpose: typeof found.purpose === 'string' ? found.purpose : null,
        moves: Array.isArray(found.moves) ? found.moves.map(String) : [],
      };
    }
  }

  const citedCodes = new Set<string>();
  if (opts.text) {
    for (const m of opts.text.matchAll(/\[\[([^\]]+)\]\]/g)) {
      for (const em of m[1]!.matchAll(/\bE\d+\b/g)) citedCodes.add(em[0]);
    }
  }

  const { results: rawEv } = await db
    .prepare(
      `SELECT code, kind, section_key, paper_id, printed_page, exact_quote_verified, claim_or_summary, excerpt, source_citation, note
       FROM evidence_items
       WHERE project_id = ? AND status != 'needs_user'
       ORDER BY id ASC LIMIT 80`,
    )
    .bind(projectId)
    .all<{
      code: string;
      kind: string;
      section_key: string | null;
      paper_id: string | null;
      printed_page: string | null;
      exact_quote_verified: number;
      claim_or_summary: string;
      excerpt: string | null;
      source_citation: string | null;
      note: string | null;
    }>();

  const pickedEv = rawEv
    .filter((e) => citedCodes.has(e.code) || (opts.section_key && (e.section_key === opts.section_key || e.section_key === null)) || !opts.section_key)
    .sort((a, b) => (citedCodes.has(a.code) ? 0 : 1) - (citedCodes.has(b.code) ? 0 : 1))
    .slice(0, 10);

  const paperIds = new Set<string>();
  if (topicJson) collectPaperIdsBounded(topicJson, paperIds);
  if (argJson) collectPaperIdsBounded(argJson, paperIds);
  for (const e of pickedEv) if (e.paper_id) paperIds.add(e.paper_id);

  const theoryModels: ProjectAcademicAnchors['linked_theory_models'] = [];
  if (paperIds.size > 0) {
    const ids = [...paperIds].slice(0, 25);
    const { results: tmRows } = await db
      .prepare(
        `SELECT tm.paper_id, p.title AS paper_title, tm.label, tt.name AS paradigm,
                tm.dependent_var, tm.independent_vars, tm.mechanism_chain, tm.scope_conditions
         FROM theory_models tm
         JOIN papers p ON p.id = tm.paper_id
         LEFT JOIN taxonomy_terms tt ON tt.id = tm.paradigm_term_id
         WHERE tm.review_status != 'rejected' AND tm.paper_id IN (${ids.map(() => '?').join(',')})
         LIMIT 6`,
      )
      .bind(...ids)
      .all<{
        paper_id: string;
        paper_title: string;
        label: string;
        paradigm: string | null;
        dependent_var: string | null;
        independent_vars: string;
        mechanism_chain: string;
        scope_conditions: string | null;
      }>();
    for (const r of tmRows) {
      const steps = parseJson<{ step?: string; description?: string }[]>(r.mechanism_chain, []);
      theoryModels.push({
        paper_id: r.paper_id,
        paper_title: r.paper_title,
        label: r.label,
        paradigm: r.paradigm,
        dependent_var: r.dependent_var,
        mechanism_summary: steps.map((s) => `${s.step ?? ''}：${clip(s.description ?? '', 120)}`),
        scope_conditions: r.scope_conditions,
      });
    }
  }

  const conceptSources: string[] = [];
  if (topicJson) collectStringsBounded(topicJson, conceptSources);
  if (argJson) collectStringsBounded(argJson, conceptSources);
  if (!topicJson && !argJson) {
    // 半成品接力项目跳过前期题卡/论证框架时，自动从项目内现有各节草稿反向提取核心学理术语池
    const { results: relayDrafts } = await db
      .prepare(
        `SELECT content_md FROM project_artifacts
         WHERE project_id = ? AND kind = 'section_draft' AND status NOT IN ('rejected', 'superseded')
         ORDER BY version DESC LIMIT 8`,
      )
      .bind(projectId)
      .all<{ content_md: string }>();
    for (const d of relayDrafts) conceptSources.push(d.content_md.slice(0, 4000));
  }
  if (sectionPlan?.purpose) conceptSources.push(sectionPlan.purpose);
  for (const e of pickedEv) conceptSources.push(e.claim_or_summary);
  for (const tm of theoryModels) {
    conceptSources.push(tm.label);
    if (tm.paradigm) conceptSources.push(tm.paradigm);
    if (tm.dependent_var) conceptSources.push(tm.dependent_var);
    conceptSources.push(...tm.mechanism_summary);
  }

  return {
    section_plan: sectionPlan,
    topic_card: topicJson
      ? {
          title: topicJson.title ?? null,
          research_question: topicJson.research_question ?? null,
          puzzle: topicJson.puzzle ?? null,
          causal_chain: topicJson.causal_chain ?? null,
        }
      : null,
    argument: argJson
      ? {
          core_argument: argJson.core_argument ?? null,
          mechanism: argJson.mechanism ?? null,
          competing_explanations: argJson.competing_explanations ?? null,
          scope_conditions: argJson.scope_conditions ?? null,
        }
      : null,
    cited_or_section_evidence: pickedEv.map((e) => ({
      code: e.code,
      kind: e.kind,
      exact_quote_verified: Boolean(e.exact_quote_verified),
      claim_or_summary: e.claim_or_summary,
      excerpt: e.excerpt,
      source_citation: e.source_citation,
      printed_page: e.printed_page,
      note: e.note,
    })),
    linked_theory_models: theoryModels,
    concept_pool: extractAnchorTermsFromTexts(conceptSources),
  };
}

/** 分节稿改写前后的实质学术深度守恒静默核查（不考核字数/篇幅，只核对证据、学理概念、文号限定、排他/边界命题及因果复句防塌缩）。 */
export async function checkProjectDepthRetention(
  db: D1Database,
  projectId: string,
  beforeMd: string,
  afterMd: string,
  opts: { section_key?: string | null } = {},
): Promise<SubstantiveDepthDiff> {
  const anchors = await loadProjectAcademicAnchors(db, projectId, { section_key: opts.section_key ?? null, text: beforeMd });
  return diffSubstantiveDepth(beforeMd, afterMd, anchors.concept_pool);
}

export interface FrameworkLandingCheck {
  has_framework_spec: boolean;
  landed: boolean;
  section_type: SectionType | null;
  matched_framework_concepts: string[];
  causal_complex_frames: number;
  has_competing_dialogue: boolean;
  has_boundary_condition: boolean;
  /** 仅返回给 AI 做内部静默补深，不污染 artifact.warnings 也不按篇幅卡控 */
  silent_advisories: string[];
}

/**
 * 首稿（v1）论证框架落地静默核查：
 * 当项目已确立题卡（topic_card）或论证框架（argument）时，按本节体裁静默核对
 * 核心机制概念、因果复句结构、竞争性解释对话与适用边界是否真正落入首稿正文。
 */
export async function checkFirstDraftFrameworkLanding(
  db: D1Database,
  projectId: string,
  md: string,
  opts: { section_key?: string | null; section_type?: SectionType | null } = {},
): Promise<FrameworkLandingCheck> {
  const anchors = await loadProjectAcademicAnchors(db, projectId, { section_key: opts.section_key ?? null, text: md });
  const sectionType = opts.section_type ?? anchors.section_plan?.section_type ?? null;
  const hasSpec = Boolean(anchors.topic_card || anchors.argument);
  const markers = extractSubstantiveMarkers(md, anchors.concept_pool);
  const density = measureSyntacticAndCausalDensity(md);
  const complexFrames = density.causal_mediation_count + density.subordinate_clause_count;

  if (!hasSpec) {
    return {
      has_framework_spec: false,
      landed: true,
      section_type: sectionType,
      matched_framework_concepts: markers.matched_concepts,
      causal_complex_frames: complexFrames,
      has_competing_dialogue: markers.ruling_out_clauses.length > 0,
      has_boundary_condition: markers.boundary_clauses.length > 0,
      silent_advisories: [],
    };
  }

  const mechTexts: string[] = [];
  if (anchors.argument?.mechanism) collectStringsBounded(anchors.argument.mechanism, mechTexts);
  if (anchors.argument?.core_argument) collectStringsBounded(anchors.argument.core_argument, mechTexts);
  if (anchors.topic_card?.causal_chain) collectStringsBounded(anchors.topic_card.causal_chain, mechTexts);
  const mechConcepts = extractAnchorTermsFromTexts(mechTexts);
  const plain = normalizeForStyle(md);
  const matchedMech = mechConcepts.filter((t) => plain.includes(t));

  const compTexts: string[] = [];
  if (anchors.argument?.competing_explanations) collectStringsBounded(anchors.argument.competing_explanations, compTexts);
  const compConcepts = extractAnchorTermsFromTexts(compTexts);
  const hasCompeting = markers.ruling_out_clauses.length > 0 || compConcepts.some((t) => plain.includes(t));

  const scopeTexts: string[] = [];
  if (anchors.argument?.scope_conditions) collectStringsBounded(anchors.argument.scope_conditions, scopeTexts);
  const scopeConcepts = extractAnchorTermsFromTexts(scopeTexts);
  const hasBoundary = markers.boundary_clauses.length > 0 || scopeConcepts.some((t) => plain.includes(t));

  const advisories: string[] = [];
  if (
    (sectionType === 'theory_framework' || sectionType === 'case_tracing' || sectionType === 'quantitative_discussion') &&
    mechConcepts.length > 0 &&
    matchedMech.length === 0
  ) {
    advisories.push(
      `本节首稿尚未显式落入项目论证框架的核心机制锚点（建议核对并嵌入：${mechConcepts.slice(0, 4).map((c) => `「${c}」`).join('、')}）。`,
    );
  }
  if ((sectionType === 'theory_framework' || sectionType === 'case_tracing') && density.sentence_count >= 3 && complexFrames === 0) {
    advisories.push('本节首稿缺少明确的因果传导或条件/让步复句结构，注意展开 X → M → Y 的机制传导而非平铺罗列事实。');
  }
  if ((sectionType === 'literature_review' || sectionType === 'theory_framework') && compConcepts.length > 0 && !hasCompeting) {
    advisories.push('本节首稿尚未体现与既有竞争性解释的排他辨析或边界对话，建议结合论证框架补强对话张力。');
  }
  if ((sectionType === 'theory_framework' || sectionType === 'conclusion') && scopeConcepts.length > 0 && !hasBoundary) {
    advisories.push('本节首稿尚未交代核心机制的适用条件或证据识别边界，建议补入条件性边界限定。');
  }

  return {
    has_framework_spec: true,
    landed: advisories.length === 0,
    section_type: sectionType,
    matched_framework_concepts: matchedMech.slice(0, 12),
    causal_complex_frames: complexFrames,
    has_competing_dialogue: hasCompeting,
    has_boundary_condition: hasBoundary,
    silent_advisories: advisories,
  };
}

// ---------------------------------------------------------------------------
// 库内改写建议（suggest_rewrites）
// ---------------------------------------------------------------------------

interface SuggestRewriteCardRow {
  id: string;
  paper_id: string;
  journal_id: string | null;
  abstract_skeleton: string;
  original_excerpt: string;
  connectors: string;
  usage_notes: string | null;
  excerpt_pdf_page: number;
  review_status: string;
  move_name: string | null;
  paper_title: string;
  pub_year: number | null;
  paper_status: string;
  printed_page: string | null;
  journal: string | null;
  journal_tier: string | null;
  has_approved_model: number;
}

async function fetchSuggestRewriteCardPool(
  db: D1Database,
  opts: {
    lang: 'zh' | 'en';
    sectionType: SectionType | null;
    journalId: string | null;
    targetIsWep: boolean;
    preferBoundaryMoves: boolean;
  },
): Promise<SuggestRewriteCardRow[]> {
  const where = ["sc.review_status != 'rejected'", 'sc.language = ?'];
  const binds: unknown[] = [opts.lang];
  if (opts.sectionType) {
    where.push('sc.section_type = ?');
    binds.push(opts.sectionType);
  }
  const journalExpr = 'coalesce(sc.journal_id, p.journal_id)';
  const orderSql = `
         CASE WHEN ${journalExpr} = ? THEN 0
              WHEN (? = 0 AND (${journalExpr} = 'jn_zh_001' OR j.name_zh = '世界经济与政治')) THEN 3
              WHEN j.tier IN ('CSSCI', 'SSCI') THEN 1
              WHEN j.tier = 'CSSCI_EXT' THEN 2
              ELSE 4
         END,
         CASE sc.review_status WHEN 'approved' THEN 0 ELSE 1 END,
         CASE p.status WHEN 'reviewed' THEN 0 WHEN 'style_done' THEN 1 ELSE 2 END,
         sc.updated_at DESC`;

  const run = async (extraWhere: string[], extraBinds: unknown[], limit: number) => {
    const { results } = await db
      .prepare(
        `SELECT sc.id, sc.paper_id, ${journalExpr} AS journal_id, sc.abstract_skeleton, sc.original_excerpt, sc.connectors, sc.usage_notes,
                sc.excerpt_pdf_page, sc.review_status, t.name AS move_name,
                p.title AS paper_title, p.pub_year, p.status AS paper_status,
                pg.printed_page, j.name_zh AS journal, j.tier AS journal_tier,
                EXISTS (SELECT 1 FROM theory_models tm WHERE tm.paper_id = p.id AND tm.review_status = 'approved') AS has_approved_model
         FROM style_cards sc
         JOIN papers p ON p.id = sc.paper_id
         LEFT JOIN journals j ON j.id = ${journalExpr}
         LEFT JOIN taxonomy_terms t ON t.id = sc.move_term_id
         LEFT JOIN paper_pages pg ON pg.paper_id = sc.paper_id AND pg.pdf_page = sc.excerpt_pdf_page
         WHERE ${[...where, ...extraWhere].join(' AND ')}
         ORDER BY ${orderSql}
         LIMIT ?`,
      )
      .bind(...binds, ...extraBinds, opts.journalId ?? '', opts.targetIsWep ? 1 : 0, limit)
      .all<SuggestRewriteCardRow>();
    return results;
  };

  const out: SuggestRewriteCardRow[] = [];
  const seen = new Set<string>();
  const take = (rows: SuggestRewriteCardRow[]) => {
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(row);
    }
  };

  if (opts.journalId) take(await run([`${journalExpr} = ?`], [opts.journalId], 40));
  // 无论原文是否含排他/边界线索，都按修辞动作各取代表卡，避免新近排序饿死旧的同动作主流 C 刊卡
  take(await fetchMoveDiverseRewriteCards(db, opts));
  if (opts.preferBoundaryMoves) {
    take(
      await run(
        ["(t.name LIKE '%排他%' OR t.name LIKE '%边界%' OR t.name LIKE '%限度%' OR t.name LIKE '%黑箱%' OR t.name LIKE '%商榷%' OR t.name LIKE '%局限%')"],
        [],
        24,
      ),
    );
  }
  if (!opts.targetIsWep) {
    take(await run([`(${journalExpr} IS NULL OR (${journalExpr} != 'jn_zh_001' AND coalesce(j.name_zh, '') != '世界经济与政治'))`], [], 60));
    take(await run([`(${journalExpr} = 'jn_zh_001' OR j.name_zh = '世界经济与政治')`], [], 16));
  } else {
    take(await run([], [], 50));
  }
  return out.slice(0, 120);
}

async function fetchMoveDiverseRewriteCards(
  db: D1Database,
  opts: {
    lang: 'zh' | 'en';
    sectionType: SectionType | null;
    journalId: string | null;
    targetIsWep: boolean;
  },
): Promise<SuggestRewriteCardRow[]> {
  const where = ["sc.review_status != 'rejected'", 'sc.language = ?', 't.name IS NOT NULL'];
  const binds: unknown[] = [opts.lang];
  if (opts.sectionType) {
    where.push('sc.section_type = ?');
    binds.push(opts.sectionType);
  }
  if (!opts.targetIsWep) {
    where.push("(coalesce(sc.journal_id, p.journal_id, '') != 'jn_zh_001' AND coalesce(j.name_zh, '') != '世界经济与政治')");
  }
  const journalExpr = 'coalesce(sc.journal_id, p.journal_id)';
  const { results } = await db
    .prepare(
      `SELECT id, paper_id, journal_id, abstract_skeleton, original_excerpt, connectors, usage_notes,
              excerpt_pdf_page, review_status, move_name, paper_title, pub_year, paper_status,
              printed_page, journal, journal_tier, has_approved_model
       FROM (
         SELECT sc.id, sc.paper_id, ${journalExpr} AS journal_id, sc.abstract_skeleton, sc.original_excerpt, sc.connectors, sc.usage_notes,
                sc.excerpt_pdf_page, sc.review_status, t.name AS move_name,
                p.title AS paper_title, p.pub_year, p.status AS paper_status,
                pg.printed_page, j.name_zh AS journal, j.tier AS journal_tier,
                EXISTS (SELECT 1 FROM theory_models tm WHERE tm.paper_id = p.id AND tm.review_status = 'approved') AS has_approved_model,
                ROW_NUMBER() OVER (
                  PARTITION BY t.name
                  ORDER BY CASE WHEN ${journalExpr} = ? THEN 0 ELSE 1 END,
                           CASE sc.review_status WHEN 'approved' THEN 0 ELSE 1 END,
                           CASE p.status WHEN 'reviewed' THEN 0 WHEN 'style_done' THEN 1 ELSE 2 END,
                           sc.updated_at DESC
                ) AS rn
         FROM style_cards sc
         JOIN papers p ON p.id = sc.paper_id
         LEFT JOIN journals j ON j.id = ${journalExpr}
         LEFT JOIN taxonomy_terms t ON t.id = sc.move_term_id
         LEFT JOIN paper_pages pg ON pg.paper_id = sc.paper_id AND pg.pdf_page = sc.excerpt_pdf_page
         WHERE ${where.join(' AND ')}
       ) ranked
       WHERE rn <= 2
       LIMIT 40`,
    )
    .bind(opts.journalId ?? '', ...binds)
    .all<SuggestRewriteCardRow>();
  return results;
}

const SILENT_NON_DEGRADATION_RULES = [
  '1. 【第一主基准：重点学习库内 C 刊重要文章真实文法与句法】正面学术文风与“去模板腔且不降学理深度”的首要标准，是向 journal_paths 中目标期刊及库内主流 CSSCI 核心期刊重要文章学习句法推进骨架、分句衔接逻辑与 reference_only_excerpt 的学术书面语密度（个人随手文笔偏好让位于库内主流 C 刊论文风格）；特别注意：《世界经济与政治》风格高度理论化独特，仅在主投《世界经济与政治》时重点参考，投其他期刊时次要考虑该刊风格。',
  '2. 【对话协同指令必执行、习惯要求必固化】对话协同论文时，Jasmine 当场下达的修改指令与已固化行文要求（applicable_rules）必须严格执行，她提出的新习惯与要求必须记住、沉淀并固化；落笔兑现其要求时以库内主流 C 刊的厚重学术复句承载（历史改写范例 your_exemplars 仅作次要句式纠偏参考，不在正面文笔上覆盖 C 刊成熟学术句式）。',
  '3. 【不压扁中介机制与排他/边界命题】完整保留 X → M → Y 的中间传导环节、竞争性解释排除句（如“不能仅由……解释”“并非充分解释”）与条件/证据效力限定句（如“尚不足以证明……”“受制于/有赖于……”），严禁缩句为“X 对 Y 有影响”的浅白判断。',
  '4. 【不泛化专业颗粒度、不切碎厚重学术复句】保留库内理论概念与法案/文号的精确限定，遵循 paragraph_arc 段落四步弧线与句长基线，保持“带让步/条件/范围限定从句 + 专业概念主干 + 强因果谓语”的 C 刊复句质感，切忌切成口水短句。',
  '5. 【静默强制执行】以上核对在内部完成后直接向 Jasmine 输出干净改写正文，严禁在对话中附“已保留概念清单”或自检汇报刷屏。',
];

export async function suggestRewrites(
  db: D1Database,
  input: {
    text: string;
    journal?: string | null;
    journal_id?: string | null;
    section_type?: SectionType | null;
    section_key?: string | null;
    language?: 'zh' | 'en' | null;
    project_id?: string | null;
    candidate_rewrite?: string | null;
  },
) {
  const text = input.text.trim();
  if (countChars(text) < 10) throw new DomainValidationError('invalid_content', '请提供至少一句完整的待改文字。');
  let journalId = input.journal_id ?? null;
  let targetJournalName: string | null = null;
  if (!journalId && input.journal) {
    const resolved = await resolveJournalId(db, input.journal, null);
    journalId = resolved.id;
    targetJournalName = resolved.name;
  }

  let projectAnchors: ProjectAcademicAnchors | null = null;
  if (input.project_id) {
    const p = await db.prepare('SELECT id, target_journal_ids FROM writing_projects WHERE id = ?').bind(input.project_id).first<{ id: string; target_journal_ids: string }>();
    if (!p) throw new DomainValidationError('not_found', `写作项目 ${input.project_id} 不存在。`);
    if (!journalId) journalId = parseJson<string[]>(p.target_journal_ids, [])[0] ?? null;
    projectAnchors = await loadProjectAcademicAnchors(db, p.id, { section_key: input.section_key ?? null, text });
  }
  let targetJournalLang: 'zh' | 'en' | null = null;
  if (journalId) {
    const jRow = await db
      .prepare('SELECT name_zh, name_en, language FROM journals WHERE id = ?')
      .bind(journalId)
      .first<{ name_zh: string; name_en: string | null; language: 'zh' | 'en' }>();
    targetJournalName = jRow?.name_zh ?? targetJournalName;
    targetJournalLang = jRow?.language ?? null;
  }
  const targetIsWep = isWepJournal({ id: journalId, name_zh: targetJournalName });

  const resolvedSectionType: SectionType | null = input.section_type ?? projectAnchors?.section_plan?.section_type ?? null;
  const lang = input.language ?? targetJournalLang ?? 'zh';
  const ctx: StyleContext = {
    journal_id: journalId,
    section_type: resolvedSectionType,
    language: lang,
    project_id: input.project_id ?? null,
  };
  const [evaluation, applicable, archBlueprint] = await Promise.all([
    evaluateDraftStyle(db, { md: text, ctx }),
    resolveApplicableRules(db, ctx),
    resolvedSectionType
      ? buildSectionArchitectureBlueprint(db, {
          journal_id: journalId,
          journal_name: targetJournalName,
          section_type: resolvedSectionType,
          language: lang,
        })
      : Promise.resolve(null),
  ]);

  const conceptPool = projectAnchors?.concept_pool ?? [];
  const sourcePassageLocks: SubstantiveMarkers = extractSubstantiveMarkers(text, conceptPool);
  const hasRulingOut = sourcePassageLocks.ruling_out_clauses.length > 0;
  const hasBoundary = sourcePassageLocks.boundary_clauses.length > 0;

  // 联合召回「目标期刊 + 库内主流 C 刊重要文章」真实文法路径：
  // 分池拉取 + 去事实化因果与句法逻辑骨型同构召回，确保无论新旧均能精准命中与当前草稿逻辑结构同构的 C 刊示范卡。
  const [pooledCards, isoCardRes] = await Promise.all([
    fetchSuggestRewriteCardPool(db, {
      lang,
      sectionType: resolvedSectionType,
      journalId,
      targetIsWep,
      preferBoundaryMoves: hasRulingOut || hasBoundary,
    }),
    searchSemanticIsomorphism(db, {
      entity_type: 'style_card',
      query_text: text,
      language: lang,
      section_type: resolvedSectionType,
      top_k: 36,
      min_similarity: 0.12,
    }),
  ]);

  const isoCardMap = new Map<string, SemanticIsomorphismHit>(isoCardRes.hits.map((h) => [h.entity_id, h]));
  const cards = [...pooledCards];
  if (isoCardRes.hits.length > 0) {
    const haveCardIds = new Set(cards.map((c) => c.id));
    const missingIsoCardIds = isoCardRes.hits
      .slice(0, 24)
      .map((h) => h.entity_id)
      .filter((id) => !haveCardIds.has(id));
    if (missingIsoCardIds.length > 0) {
      const journalExpr = 'coalesce(sc.journal_id, p.journal_id)';
      const { results: extraCards } = await db
        .prepare(
          `SELECT sc.id, sc.paper_id, ${journalExpr} AS journal_id, sc.abstract_skeleton, sc.original_excerpt, sc.connectors, sc.usage_notes,
                  sc.excerpt_pdf_page, sc.review_status, t.name AS move_name,
                  p.title AS paper_title, p.pub_year, p.status AS paper_status,
                  pg.printed_page, j.name_zh AS journal, j.tier AS journal_tier,
                  EXISTS (SELECT 1 FROM theory_models tm WHERE tm.paper_id = p.id AND tm.review_status = 'approved') AS has_approved_model
           FROM style_cards sc
           JOIN papers p ON p.id = sc.paper_id
           LEFT JOIN journals j ON j.id = ${journalExpr}
           LEFT JOIN taxonomy_terms t ON t.id = sc.move_term_id
           LEFT JOIN paper_pages pg ON pg.paper_id = sc.paper_id AND pg.pdf_page = sc.excerpt_pdf_page
           WHERE sc.review_status != 'rejected' AND sc.id IN (${missingIsoCardIds.map(() => '?').join(',')})`,
        )
        .bind(...missingIsoCardIds)
        .all<SuggestRewriteCardRow>();
      cards.push(...extraCards);
    }
  }

  const ann = await annotateCards(db, cards.map((c) => c.id), applicable);
  const triggered = new Set(evaluation.triggered_rule_ids);

  const scored = cards
    .filter((c) => !ann.get(c.id)?.excluded)
    .map((c) => {
      const a = ann.get(c.id)!;
      const isTarget = Boolean(journalId && c.journal_id === journalId);
      const cardIsWep = isWepJournal({ id: c.journal_id, name_zh: c.journal });
      const conflictsWithTriggered = a.tension.some((t) => triggered.has(t.rule_id));
      const isoHit = isoCardMap.get(c.id);

      // 主权重：目标刊 > 主流非WEP核心C刊重要文章 > 其他非WEP > WEP次要参考
      let corpusScore = 0;
      if (isTarget) corpusScore += 14;
      if (cardIsWep && !targetIsWep) corpusScore -= 9;
      if (c.journal_tier === 'CSSCI' || c.journal_tier === 'SSCI') corpusScore += 5;
      else if (c.journal_tier === 'CSSCI_EXT') corpusScore += 3;
      if (c.paper_status === 'reviewed') corpusScore += 3;
      else if (c.paper_status === 'style_done') corpusScore += 1.5;
      if (c.has_approved_model) corpusScore += 2;
      if (c.review_status === 'approved') corpusScore += 2;

      const mv = c.move_name ?? '';
      if (hasRulingOut && /排他|黑箱|商榷|批判/.test(mv)) corpusScore += 2;
      if (hasBoundary && /局限|边界|折现|条件/.test(mv)) corpusScore += 2;
      if (/因果|过程追踪|操作化/.test(mv)) corpusScore += 1.5;

      // 逻辑骨型同构加分（上限 +6.5，确保在同刊级内将因果/句法最同构的示范排至第 1，同时绝不颠覆目标刊 +14 与《世经政》-9 跨刊隔离）
      const isoBoost = isoHit
        ? Math.min(6.5, isoHit.similarity * 7.5 + Math.min(2, isoHit.shared_axes.length * 0.6))
        : 0;
      corpusScore += isoBoost;

      // 优先选择既具备 C 刊厚重句法、又遵守 Jasmine 已固化规则（无冲突）的示范卡；个人卡片偏好分仅作同级次要微调（×0.4）
      const secondaryPersonalAdjust = a.preference_score * 0.4 - (conflictsWithTriggered ? 6 : 0);
      return { c, a, cardIsWep, isTarget, isoHit, score: corpusScore + secondaryPersonalAdjust };
    })
    .sort((x, y) => y.score - x.score);

  const seenMoves = new Set<string>();
  const seenPapers = new Set<string>();
  const nonTargetJournalCounts = new Map<string, number>();
  const paths: {
    card_id: string;
    match_role: '目标期刊示范' | '库内主流C刊重要文章示范' | '《世界经济与政治》次要参考';
    rhetorical_move: string | null;
    path: string;
    connectors: string[];
    usage_notes: string | null;
    isomorphism_score?: number;
    shared_logic_axes?: string[];
    source: string;
    tension: string[];
    reference_only_excerpt: {
      do_not_copy: true;
      register_note: string;
      text: string;
      source_paper: string;
      printed_page: string | null;
    };
  }[] = [];

  const pushPathItem = (entry: (typeof scored)[number]) => {
    const { c, a, cardIsWep, isTarget, isoHit } = entry;
    seenPapers.add(c.paper_id);
    seenMoves.add(c.move_name ?? c.id);
    if (!isTarget && c.journal_id) {
      nonTargetJournalCounts.set(c.journal_id, (nonTargetJournalCounts.get(c.journal_id) ?? 0) + 1);
    }
    const matchRole = isTarget
      ? '目标期刊示范'
      : cardIsWep && !targetIsWep
        ? '《世界经济与政治》次要参考'
        : '库内主流C刊重要文章示范';
    paths.push({
      card_id: c.id,
      match_role: matchRole,
      rhetorical_move: c.move_name,
      path: c.abstract_skeleton,
      connectors: parseJson<string[]>(c.connectors, []),
      usage_notes: c.usage_notes,
      ...(isoHit ? { isomorphism_score: isoHit.similarity } : {}),
      ...(isoHit && isoHit.shared_axes.length > 0 ? { shared_logic_axes: isoHit.shared_axes } : {}),
      source: `${c.journal ? `《${c.journal}》` : ''}${c.paper_title}${c.pub_year ? `（${c.pub_year}）` : ''}，${c.printed_page ? `第${c.printed_page}页` : `PDF 第${c.excerpt_pdf_page}页`}`,
      tension: a.tension.map((t) => t.guidance),
      reference_only_excerpt: {
        do_not_copy: true,
        register_note:
          cardIsWep && !targetIsWep
            ? '【次要参考】《世界经济与政治》语域高度理论化与抽象化，非投该刊时仅作次要句法参考；严禁照搬原句事实。'
            : '【第一主基准】专供重点学习目标刊及库内主流 C 刊重要文章的概念密度、单主干长复句推进结构与书面语质感，严禁照搬其中具体事实或连续超过10字的原句。',
        text: c.original_excerpt,
        source_paper: c.paper_title,
        printed_page: c.printed_page,
      },
    });
  };

  // Pass 1：跨刊反单刊垄断（单本非目标期刊最多占 2 席），保证多本主流 C 刊均衡呈现
  const deferredForQuota: typeof scored = [];
  for (const entry of scored) {
    const { c, isTarget } = entry;
    if (seenPapers.has(c.paper_id) && scored.length > 5) continue;
    const mv = c.move_name ?? c.id;
    if (seenMoves.has(mv) && scored.length > 6) continue;
    if (!isTarget && c.journal_id && (nonTargetJournalCounts.get(c.journal_id) ?? 0) >= 2) {
      deferredForQuota.push(entry);
      continue;
    }
    pushPathItem(entry);
    if (paths.length >= 5) break;
  }
  // Pass 2：若其他期刊无更多候选，再用顺延候选补满
  for (const entry of deferredForQuota) {
    if (paths.length >= 5) break;
    if (paths.some((p) => p.card_id === entry.c.id)) continue;
    pushPathItem(entry);
  }

  // 全篇防重复与上下文衔接感知：即便只修改单段或单句，也自动对齐前后相邻段衔接并扫描全篇各章避免引入重复论述
  let projectSectionsForCoherence: { section_key: string; heading: string; section_type?: string; content_md: string }[] = [];
  if (input.project_id) {
    const [outlineRow, draftRows] = await Promise.all([
      db
        .prepare(
          `SELECT content_json FROM project_artifacts
           WHERE project_id = ? AND kind = 'outline' AND status NOT IN ('rejected', 'superseded')
           ORDER BY CASE status WHEN 'approved' THEN 0 ELSE 1 END, version DESC LIMIT 1`,
        )
        .bind(input.project_id)
        .first<{ content_json: string }>(),
      db
        .prepare(
          `SELECT section_key, content_md, content_json
           FROM project_artifacts
           WHERE project_id = ? AND kind = 'section_draft' AND status NOT IN ('rejected', 'superseded')
           ORDER BY CASE status WHEN 'approved' THEN 0 ELSE 1 END, version DESC`,
        )
        .bind(input.project_id)
        .all<{ section_key: string | null; content_md: string; content_json: string }>(),
    ]);
    const outlineSecs = outlineRow
      ? ((parseJson<Record<string, unknown>>(outlineRow.content_json, {}).sections as Record<string, unknown>[] | undefined) ?? [])
      : [];
    const orderMap = new Map<string, { idx: number; heading: string; section_type: string }>();
    outlineSecs.forEach((s, idx) => {
      const k = typeof s.section_key === 'string' ? s.section_key : '';
      if (k) orderMap.set(k, { idx, heading: String(s.heading ?? k), section_type: String(s.section_type ?? '') });
    });
    const seenSec = new Set<string>();
    const ordered: { section_key: string; heading: string; section_type?: string; content_md: string; order: number }[] = [];
    for (const r of draftRows.results ?? []) {
      const k = r.section_key ?? '';
      if (!k || seenSec.has(k) || !r.content_md.trim()) continue;
      seenSec.add(k);
      const meta = orderMap.get(k);
      const cj = parseJson<Record<string, unknown>>(r.content_json, {});
      ordered.push({
        section_key: k,
        heading: String(cj.heading ?? meta?.heading ?? k),
        section_type: meta?.section_type || undefined,
        content_md: r.content_md,
        order: meta?.idx ?? 999,
      });
    }
    ordered.sort((a, b) => a.order - b.order);
    projectSectionsForCoherence = ordered.map(({ order: _o, ...rest }) => rest);
  }

  const sourcePassageCoherence: LocalPassageCoherenceCheck | null =
    projectSectionsForCoherence.length > 0
      ? checkLocalPassageAgainstManuscript({
          passage_text: text,
          current_section_key: input.section_key ?? projectAnchors?.section_plan?.section_key ?? null,
          sections: projectSectionsForCoherence,
          core_concepts: conceptPool,
        })
      : null;

  let candidateCheck: {
    style_warnings: string[];
    style_hints: string[];
    depth_retention: SubstantiveDepthDiff;
    redundancy_warnings?: string[];
    transition_advisory?: string | null;
  } | null = null;
  if (input.candidate_rewrite?.trim()) {
    const candEval = await evaluateDraftStyle(db, { md: input.candidate_rewrite, ctx });
    const depth = diffSubstantiveDepth(text, input.candidate_rewrite, conceptPool);
    const candCoherence =
      projectSectionsForCoherence.length > 0
        ? checkLocalPassageAgainstManuscript({
            passage_text: input.candidate_rewrite,
            reference_source_text: text,
            current_section_key: input.section_key ?? projectAnchors?.section_plan?.section_key ?? null,
            sections: projectSectionsForCoherence,
            core_concepts: conceptPool,
          })
        : null;
    const candRedundancyWarnings = (candCoherence?.manuscript_redundancies ?? []).map((r) => r.warning);
    candidateCheck = {
      style_warnings: [...candEval.warnings, ...candRedundancyWarnings],
      style_hints: candEval.hints,
      depth_retention: depth,
      ...(candCoherence
        ? {
            redundancy_warnings: candRedundancyWarnings,
            transition_advisory: candCoherence.surrounding_context.transition_advisory,
          }
        : {}),
    };
  }

  const [pack, discourseBundle] = await Promise.all([
    resolveStylePack(db, ctx, { max_rules: 40, max_exemplars: 2 }),
    fetchDiscourseUnitsForWriting(db, {
      journal_id: journalId,
      section_type: resolvedSectionType,
      query_text: text,
      language: lang,
      limit: 2,
      project_id: input.project_id ?? null,
    }).catch(() => ({ count: 0, journals_represented: [] as string[], units: [] })),
  ]);

  // 按需触发：仅当原段真实出现西式机翻弱动词或研报公文腔时才推送 C 刊强谓语升级表，否则静默省略不占上下文
  const verbUpgrades = lang === 'zh' ? diagnoseWeakVerbFrames(text) : [];

  // 哪痛医哪：将“本段实际触发必须修掉的规则”置顶聚焦，其余未触发的个人固化规则退为极简底线摘要，防止模型过度防御
  const triggeredRulesToFix = evaluation.items
    .filter((i) => !i.overridden_reason)
    .map((i) => ({
      rule_id: i.rule_id,
      statement: i.statement,
      severity: i.severity,
      matched_hits: i.hits.slice(0, 3),
    }));
  const mustHonorGuardrails = pack.rules
    .filter((r) => !triggered.has(r.id) && (r.suppression_level >= 1 || !r.origin.includes('内置')))
    .slice(0, 6)
    .map((r) => `${r.id}：${r.statement}${r.exceptions ? `（例外：${clip(r.exceptions, 48)}）` : ''}`);

  return {
    diagnosis: {
      warnings: evaluation.warnings,
      hints: evaluation.hints,
      metrics: evaluation.metrics,
      baseline: evaluation.baseline_summary,
    },
    focused_diagnosis: {
      triggered_rules_to_fix: triggeredRulesToFix,
      must_honor_solidified_guardrails: mustHonorGuardrails,
      silent_untriggered_rules_count: Math.max(0, pack.rules.length - triggeredRulesToFix.length - mustHonorGuardrails.length),
      note:
        triggeredRulesToFix.length > 0
          ? `本段改写只需针对性消除以上 ${triggeredRulesToFix.length} 项实测触发病灶，并守住 ${mustHonorGuardrails.length} 条个人固化底线，切勿为防御未触发规则而把文气改僵。`
          : '本段未触发字面规则告警，改写重心放在对齐原刊段落句群推进气脉与强学术谓语质感。',
    },
    ...(verbUpgrades.length > 0 ? { verb_frame_upgrades: verbUpgrades } : {}),
    style_priority_policy: {
      primary_benchmark: targetIsWep
        ? '主投《世界经济与政治》：重点学习《世界经济与政治》及库内 C 刊重要文章的高学理密度文法与因果复句句法（个人随手文笔偏好让位于库内论文风格）。'
        : `主投${targetJournalName ? `《${targetJournalName}》` : '通用中文核心期刊'}：重点学习目标刊与库内主流 C 刊重要文章的真实文法与复句句法（个人随手文笔偏好让位于库内论文风格）；《世界经济与政治》风格独特，非投该刊时仅作次要考虑。`,
      dialogue_and_memory_mandate:
        '对话协同论文时，Jasmine 当场下达的修改指令必须严格执行；她提出的习惯、禁忌与要求必须记住（add_note 原话留痕）、结构化沉淀（propose_style_rule）并长期固化遵守（applicable_rules），以库内主流 C 刊厚重学术句法承载兑现。',
      secondary_guardrails:
        '个人随手文笔风格与历史改写范例（your_exemplars）在正面句法语域上次要考虑，让位于库内主流 C 刊重要文章的成熟学术句式，但已固化的行文规则与当场指令必须严格落实。',
    },
    academic_anchors: {
      source_passage_locks: sourcePassageLocks,
      project_anchors: projectAnchors
        ? {
            section_plan: projectAnchors.section_plan,
            topic_card: projectAnchors.topic_card,
            argument: projectAnchors.argument,
            cited_or_section_evidence: projectAnchors.cited_or_section_evidence,
            linked_theory_models: projectAnchors.linked_theory_models,
          }
        : null,
      non_degradation_rules: SILENT_NON_DEGRADATION_RULES,
    },
    ...(sourcePassageCoherence
      ? {
          manuscript_coherence_context: {
            ...sourcePassageCoherence,
            guidance:
              '局部改写单段或单句时，必须同时检查全文连贯性：1) 对照 surrounding_context 的上一段收尾与下一段开篇保持自然逻辑咬合（切忌改后与上下段脱节）；2) 对照 manuscript_redundancies 消除或规避与其他章节、本节其他段落重复的背景铺陈或相同论断。',
          },
        }
      : {}),
    ...(candidateCheck ? { candidate_check: candidateCheck } : {}),
    paragraph_arc: archBlueprint?.paragraph_arc ?? null,
    discourse_topologies: discourseBundle.units,
    journal_paths: paths,
    your_exemplars: pack.exemplars,
    applicable_rules: pack.rules,
    instruction:
      '静默执行「哪痛医哪 + 指令与固化规则必执行 + 全篇防重复与上下段自然衔接 + C 刊段落句群主基准 + 先锁核、后换骨」：1) 针对 focused_diagnosis.triggered_rules_to_fix 消除当前实测病灶（避免去引号自造复合大词，必要时将机翻弱动词升级为 C 刊强学术谓语），严格遵守 Jasmine 当场指令与固化底线；2) 若存在 manuscript_coherence_context，确保改写句段与 surrounding_context 上下相邻自然段顺滑咬合，且绝不引入或保留与其他章节重复的论述；3) 整段改写优先对齐 discourse_topologies 中原刊真实自然段的句群衔接链与长短句呼吸节奏，内部对照 academic_anchors 守住全部概念、文号、中介传导链与排他/边界命题；4) 直接输出干净改写正文，严禁贴自检清单。',
  };
}

/** 供 add_note(style_feedback=true) 返回的提炼提示。 */
export function styleFeedbackPrompt(noteId: string, projectId?: string | null): string {
  return `已保存 Jasmine 的行文意见原话（${noteId}）。请立即把它提炼为可检验的行文规则：调用 propose_style_rule（origin="user_correction"，source_note_ids=["${noteId}"]${projectId ? `，project_id="${projectId}"` : ''}，写明 applies_when / exceptions，能写检测器就写），服务器会自动核验库内写法并返回冲突样本；再用一两句话把核验结论和冲突样本（原句 + 上下文 + 出处页码）告诉她，请她确认作用域或裁决例外。`;
}
