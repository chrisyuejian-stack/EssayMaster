import {
  countAcademicWords,
  detectCitationHygieneWarnings,
  detectStyleCardCopyOverlaps,
  parseEvidenceCitationMarkers,
} from '../domain/draft-checks';
import type { Actor } from '../env';
import { confirmationBindingPayload, validateRelayedUserConfirmation, type ConfirmationSource } from '../domain/user-confirmation';
import { clip, newId, nowIso, parseJson, sha256Hex } from '../lib/util';
import { ARTIFACT_CONTENT_SCHEMAS, type ProjectFrontMatterPatch, type ProjectPreferences } from '../schemas';
import {
  ARTIFACT_GATES,
  ARTIFACT_KIND_LABELS,
  ARTIFACT_STAGE,
  PROJECT_STAGES,
  PROJECT_STAGE_LABELS,
  type ArtifactKind,
  type ArtifactStatus,
  type ProjectStage,
  type ProjectStatus,
  type WritableArtifactKind,
} from '../shared/constants';
import { activityStmt } from './activity';
import { getJournal, getJournalProfileBundle } from './journals';
import { lintManuscript } from './manuscript';
import { listCitationPatterns, listTrustedSources, summarizeProjectExternalScan } from './sources';
import {
  checkFirstDraftFrameworkLanding,
  checkProjectDepthRetention,
  evaluateDraftStyle,
  markRulesTriggered,
  mineRevisionPairs,
  onSectionDraftReviewed,
  type FrameworkLandingCheck,
} from './style-memory';
import { auditManuscriptRedundancyAndTransitions } from '../domain/manuscript-coherence';
import { guessSectionType, type SubstantiveDepthDiff } from '../domain/style-detectors';
import { DomainValidationError } from './theory';

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export interface WritingProjectRow {
  id: string;
  title: string;
  direction: string;
  target_journal_ids: string[];
  preferences: ProjectPreferences;
  current_stage: ProjectStage;
  status: ProjectStatus;
  created_by: 'user' | 'ai';
  client: string | null;
  model: string | null;
  created_at: string;
  updated_at: string;
  abstract_zh: string | null;
  title_en: string | null;
  abstract_en: string | null;
  keywords_zh: string[];
  keywords_en: string[];
  author: string | null;
  affiliation: string | null;
  fund_note: string | null;
}
type RawProject = Omit<WritingProjectRow, 'target_journal_ids' | 'preferences' | 'keywords_zh' | 'keywords_en'> & {
  target_journal_ids: string;
  preferences: string;
  keywords_zh?: string | null;
  keywords_en?: string | null;
};
const toProject = (r: RawProject): WritingProjectRow => ({
  ...r,
  target_journal_ids: parseJson<string[]>(r.target_journal_ids, []),
  preferences: parseJson<ProjectPreferences>(r.preferences, {}),
  abstract_zh: r.abstract_zh ?? null,
  title_en: r.title_en ?? null,
  abstract_en: r.abstract_en ?? null,
  keywords_zh: parseJson<string[]>(r.keywords_zh ?? '[]', []),
  keywords_en: parseJson<string[]>(r.keywords_en ?? '[]', []),
  author: r.author ?? null,
  affiliation: r.affiliation ?? null,
  fund_note: r.fund_note ?? null,
});

export interface ArtifactHeader {
  id: string;
  project_id: string;
  kind: ArtifactKind;
  section_key: string | null;
  version: number;
  status: ArtifactStatus;
  warnings: string[];
  gate_override_reason: string | null;
  review_note: string | null;
  reviewed_by: string | null;
  created_by: 'user' | 'ai';
  client: string | null;
  model: string | null;
  session_id: string | null;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
}
export interface ArtifactRow extends ArtifactHeader {
  content_md: string;
  content_json: Record<string, unknown>;
}
type RawArtifact = Omit<ArtifactRow, 'warnings' | 'content_json'> & { warnings: string; content_json: string };
const toArtifact = (r: RawArtifact): ArtifactRow => ({
  ...r,
  warnings: parseJson<string[]>(r.warnings, []),
  content_json: parseJson<Record<string, unknown>>(r.content_json, {}),
});
const HEADER_COLS =
  'id, project_id, kind, section_key, version, status, warnings, gate_override_reason, review_note, reviewed_by, created_by, client, model, session_id, created_at, updated_at, reviewed_at';
const toHeader = (r: Omit<ArtifactHeader, 'warnings'> & { warnings: string }): ArtifactHeader => ({
  ...r,
  warnings: parseJson<string[]>(r.warnings, []),
});

const stageIdx = (s: ProjectStage) => PROJECT_STAGES.indexOf(s);

/** 产物获批后项目推进到的阶段。 */
const STAGE_AFTER_APPROVE: Partial<Record<ArtifactKind, ProjectStage>> = {
  brief: 'landscape',
  landscape: 'topic',
  topic_card: 'argument',
  argument: 'outline',
  outline: 'evidence',
  review_report: 'export',
  manuscript: 'export',
};

// ---------------------------------------------------------------------------
// 项目 CRUD
// ---------------------------------------------------------------------------

export async function getWritingProject(db: D1Database, id: string): Promise<WritingProjectRow | null> {
  const r = await db.prepare('SELECT * FROM writing_projects WHERE id = ?').bind(id).first<RawProject>();
  return r ? toProject(r) : null;
}

export async function listWritingProjects(db: D1Database, opts: { status?: ProjectStatus } = {}) {
  const { results } = await db
    .prepare(
      `SELECT wp.*,
         (SELECT count(*) FROM project_artifacts pa WHERE pa.project_id = wp.id) AS artifact_count,
         (SELECT count(*) FROM project_artifacts pa WHERE pa.project_id = wp.id AND pa.status = 'draft') AS pending_review_count
       FROM writing_projects wp ${opts.status ? 'WHERE wp.status = ?' : ''}
       ORDER BY wp.updated_at DESC LIMIT 100`,
    )
    .bind(...(opts.status ? [opts.status] : []))
    .all<RawProject & { artifact_count: number; pending_review_count: number }>();
  const journalNames = await journalNameMap(db, results.flatMap((r) => parseJson<string[]>(r.target_journal_ids, [])));
  return results.map((r) => {
    const p = toProject(r);
    return {
      ...p,
      target_journals: p.target_journal_ids.map((id) => journalNames.get(id) ?? id),
      stage_label: PROJECT_STAGE_LABELS[p.current_stage],
      artifact_count: r.artifact_count,
      pending_review_count: r.pending_review_count,
    };
  });
}

async function journalNameMap(db: D1Database, ids: string[]): Promise<Map<string, string>> {
  const uniq = [...new Set(ids)];
  if (!uniq.length) return new Map();
  const { results } = await db
    .prepare(`SELECT id, name_zh FROM journals WHERE id IN (${uniq.map(() => '?').join(',')})`)
    .bind(...uniq)
    .all<{ id: string; name_zh: string }>();
  return new Map(results.map((r) => [r.id, r.name_zh]));
}

export interface CreateProjectInput {
  title?: string | null;
  direction: string;
  target_journal_ids: string[];
  preferences?: ProjectPreferences;
  user_quote?: string | null;
  session_id?: string | null;
}

/** 新建写作项目，并自动生成 S0 立项卡 v1（AI 写入为草稿，须 Jasmine 确认）。 */
export async function createWritingProject(db: D1Database, input: CreateProjectInput, actor: Actor) {
  if (!input.target_journal_ids.length || input.target_journal_ids.length > 3) {
    throw new DomainValidationError('invalid_journals', '目标期刊须为 1–3 本。');
  }
  const journals = [];
  for (const jid of input.target_journal_ids) {
    const j = await getJournal(db, jid);
    if (!j) throw new DomainValidationError('journal_not_found', `期刊 ${jid} 不存在。`);
    journals.push(j);
  }
  const [whitelist, primaryPatterns] = await Promise.all([
    listTrustedSources(db, { enabled_only: true }),
    journals[0] ? listCitationPatterns(db, { journal_id: journals[0].id, limit: 8 }) : Promise.resolve([]),
  ]);
  const curYear = new Date().getUTCFullYear();
  const externalMandate = {
    required_before_landscape: true,
    year_window: [curYear - 4, curYear],
    required_channels: [
      '近 3–5 年政府/立法/军方/监管/国际组织一手政策公报与行政令（一级信源）',
      '近 3–5 年权威智库研究报告、学术期刊核心文献与权威统计数据库（二级信源）',
      '近 3–5 年官方媒体与行业权威媒体对关键事件的时序报道与官员原话（三级信源）',
    ],
    whitelist_counts: {
      tier1_official: whitelist.filter((s) => s.tier === 'tier1_official').length,
      tier2_scholarly_thinktank: whitelist.filter((s) => s.tier === 'tier2_scholarly_thinktank').length,
      tier3_media: whitelist.filter((s) => s.tier === 'tier3_media').length,
      blocked: whitelist.filter((s) => s.tier === 'blocked').length,
    },
    paywall_boundary_sources: whitelist
      .filter((s) => s.tier !== 'blocked' && s.paywall_type === 'paywall')
      .map((s) => `${s.name}（${s.domain_pattern}）`),
    paywall_instruction:
      '凡命中付费墙边界（如 CNKI 知网、Elsevier ScienceDirect、JSTOR、Taylor & Francis、FT 等）仅能获取题录与摘要的文献，必须以 access_status="abstract_only_paywall" 或 "metadata_only_paywall" 如实登记至 save_project_external_scan，并单独列出《付费墙边界待补材料清单》明确提醒 Jasmine 提供全文 PDF 入库核验，严禁仅凭摘要伪造页码引证。',
    primary_journal_citation_habits: primaryPatterns
      .filter((p) => p.review_status !== 'rejected')
      .slice(0, 5)
      .map((p) => ({
        channel: p.cited_channel_label,
        preferred_outlets: p.preferred_outlets.slice(0, 5),
        role: p.citation_role,
      })),
  };

  const id = newId('wp');
  const now = nowIso();
  const title = (input.title?.trim() || clip(input.direction, 60)).trim();
  const prefs = input.preferences ?? {};
  const briefJson = {
    direction: input.direction,
    target_journals: journals.map((j) => j.name_zh),
    preferences: prefs,
    ...(input.user_quote ? { user_quote: input.user_quote } : {}),
    external_research_mandate: externalMandate,
  };
  const briefMd = renderBriefMd(title, briefJson);
  const briefId = newId('pa');
  const briefStatus: ArtifactStatus = actor.actor === 'user' ? 'approved' : 'draft';
  await db.batch([
    db
      .prepare(
        `INSERT INTO writing_projects (id, title, direction, target_journal_ids, preferences, current_stage, status, created_by, client, model, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'brief', 'active', ?, ?, ?, ?, ?)`,
      )
      .bind(id, title, input.direction, JSON.stringify(journals.map((j) => j.id)), JSON.stringify(prefs), actor.actor, actor.client, actor.model ?? null, now, now),
    db
      .prepare(
        `INSERT INTO project_artifacts (id, project_id, kind, section_key, version, content_md, content_json, warnings, status,
                                        created_by, client, model, session_id, created_at, updated_at, reviewed_at, reviewed_by)
         VALUES (?, ?, 'brief', NULL, 1, ?, ?, '[]', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        briefId,
        id,
        briefMd,
        JSON.stringify(briefJson),
        briefStatus,
        actor.actor,
        actor.client,
        actor.model ?? null,
        input.session_id ?? null,
        now,
        now,
        briefStatus === 'approved' ? now : null,
        briefStatus === 'approved' ? 'user' : null,
      ),
    activityStmt(db, actor, { action: 'create', entity_type: 'writing_project', entity_id: id, summary: `${title}｜${journals.map((j) => `《${j.name_zh}》`).join('')}` }),
  ]);
  if (input.session_id) {
    await db.prepare('UPDATE reading_sessions SET project_id = coalesce(project_id, ?) WHERE id = ?').bind(id, input.session_id).run();
  }
  return {
    project: (await getWritingProject(db, id))!,
    brief: (await getArtifact(db, briefId))!,
    external_research_mandate: externalMandate,
  };
}

export async function updateWritingProject(
  db: D1Database,
  id: string,
  patch: { title?: string; status?: ProjectStatus; preferences?: ProjectPreferences } & ProjectFrontMatterPatch,
  actor: Actor,
): Promise<WritingProjectRow> {
  const cur = await getWritingProject(db, id);
  if (!cur) throw new DomainValidationError('not_found', `写作项目 ${id} 不存在。`);
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.title !== undefined) (sets.push('title = ?'), params.push(patch.title));
  if (patch.status !== undefined) (sets.push('status = ?'), params.push(patch.status));
  if (patch.preferences !== undefined) (sets.push('preferences = ?'), params.push(JSON.stringify({ ...cur.preferences, ...patch.preferences })));
  if (patch.abstract_zh !== undefined) (sets.push('abstract_zh = ?'), params.push(patch.abstract_zh));
  if (patch.title_en !== undefined) (sets.push('title_en = ?'), params.push(patch.title_en));
  if (patch.abstract_en !== undefined) (sets.push('abstract_en = ?'), params.push(patch.abstract_en));
  if (patch.keywords_zh !== undefined) (sets.push('keywords_zh = ?'), params.push(JSON.stringify(patch.keywords_zh)));
  if (patch.keywords_en !== undefined) (sets.push('keywords_en = ?'), params.push(JSON.stringify(patch.keywords_en)));
  if (patch.author !== undefined) (sets.push('author = ?'), params.push(patch.author));
  if (patch.affiliation !== undefined) (sets.push('affiliation = ?'), params.push(patch.affiliation));
  if (patch.fund_note !== undefined) (sets.push('fund_note = ?'), params.push(patch.fund_note));
  if (!sets.length) return cur;
  sets.push('updated_at = ?');
  params.push(nowIso());
  await db.batch([
    db.prepare(`UPDATE writing_projects SET ${sets.join(', ')} WHERE id = ?`).bind(...params, id),
    activityStmt(db, actor, { action: 'update', entity_type: 'writing_project', entity_id: id, diff: patch }),
  ]);
  return (await getWritingProject(db, id))!;
}

// ---------------------------------------------------------------------------
// 产物读取
// ---------------------------------------------------------------------------

export async function getArtifact(db: D1Database, id: string): Promise<ArtifactRow | null> {
  const r = await db.prepare('SELECT * FROM project_artifacts WHERE id = ?').bind(id).first<RawArtifact>();
  return r ? toArtifact(r) : null;
}

export async function listArtifactHeaders(db: D1Database, projectId: string, kind?: ArtifactKind): Promise<ArtifactHeader[]> {
  const { results } = await db
    .prepare(
      `SELECT ${HEADER_COLS} FROM project_artifacts WHERE project_id = ? ${kind ? 'AND kind = ?' : ''}
       ORDER BY kind, coalesce(section_key, ''), version DESC`,
    )
    .bind(projectId, ...(kind ? [kind] : []))
    .all<Omit<ArtifactHeader, 'warnings'> & { warnings: string }>();
  return results.map(toHeader);
}

/** 当前生效产物：优先最新 approved，否则最新 draft。 */
export async function getEffectiveArtifact(
  db: D1Database,
  projectId: string,
  kind: ArtifactKind,
  sectionKey: string | null = null,
  opts: { approvedOnly?: boolean } = {},
): Promise<ArtifactRow | null> {
  const r = await db
    .prepare(
      `SELECT * FROM project_artifacts
       WHERE project_id = ? AND kind = ? AND coalesce(section_key, '') = ? AND status ${opts.approvedOnly ? "= 'approved'" : "IN ('approved', 'draft')"}
       ORDER BY CASE status WHEN 'approved' THEN 0 ELSE 1 END, version DESC LIMIT 1`,
    )
    .bind(projectId, kind, sectionKey ?? '')
    .first<RawArtifact>();
  return r ? toArtifact(r) : null;
}

export async function getArtifactByVersion(
  db: D1Database,
  projectId: string,
  kind: ArtifactKind,
  version: number,
  sectionKey: string | null = null,
): Promise<ArtifactRow | null> {
  const r = await db
    .prepare(`SELECT * FROM project_artifacts WHERE project_id = ? AND kind = ? AND coalesce(section_key, '') = ? AND version = ?`)
    .bind(projectId, kind, sectionKey ?? '', version)
    .first<RawArtifact>();
  return r ? toArtifact(r) : null;
}

// ---------------------------------------------------------------------------
// 门禁
// ---------------------------------------------------------------------------

export interface GateStatus {
  kind: ArtifactKind;
  label: string;
  open: boolean;
  requires: { kind: ArtifactKind; label: string; need: 'approved' | 'exists' } | null;
  blocking_reason: string | null;
}

async function checkAllOutlineSectionsApproved(
  db: D1Database,
  projectId: string,
): Promise<{ ok: boolean; reqKind: ArtifactKind; reason: string | null }> {
  const approvedOutline = await getEffectiveArtifact(db, projectId, 'outline', null, { approvedOnly: true });
  if (!approvedOutline) {
    return {
      ok: false,
      reqKind: 'outline',
      reason: `须先由 Jasmine 认可「${ARTIFACT_KIND_LABELS.outline}」并完成各节定稿`,
    };
  }
  const rawSecs = Array.isArray(approvedOutline.content_json.sections)
    ? (approvedOutline.content_json.sections as Record<string, unknown>[])
    : [];
  const secKeys = rawSecs.map((s) => (typeof s?.section_key === 'string' ? s.section_key : '')).filter(Boolean);
  if (secKeys.length === 0) {
    return {
      ok: false,
      reqKind: 'outline',
      reason: `「${ARTIFACT_KIND_LABELS.outline}」尚未包含有效章节列表`,
    };
  }
  const { results: apvRows } = await db
    .prepare(`SELECT DISTINCT section_key FROM project_artifacts WHERE project_id = ? AND kind = 'section_draft' AND status = 'approved'`)
    .bind(projectId)
    .all<{ section_key: string | null }>();
  const approvedSet = new Set(apvRows.map((r) => r.section_key).filter(Boolean));
  const pending = secKeys.filter((k) => !approvedSet.has(k));
  if (pending.length > 0) {
    return {
      ok: false,
      reqKind: 'section_draft',
      reason: `须先由 Jasmine 认可全部章节分节稿（待认可：${pending.join('、')}）`,
    };
  }
  return { ok: true, reqKind: 'section_draft', reason: null };
}

export async function checkGate(db: D1Database, projectId: string, kind: ArtifactKind): Promise<GateStatus> {
  if (kind === 'review_report') {
    const secCheck = await checkAllOutlineSectionsApproved(db, projectId);
    return {
      kind,
      label: ARTIFACT_KIND_LABELS[kind],
      open: secCheck.ok,
      requires: { kind: secCheck.reqKind, label: ARTIFACT_KIND_LABELS[secCheck.reqKind], need: 'approved' },
      blocking_reason: secCheck.reason,
    };
  }
  if (kind === 'manuscript') {
    const secCheck = await checkAllOutlineSectionsApproved(db, projectId);
    if (!secCheck.ok) {
      return {
        kind,
        label: ARTIFACT_KIND_LABELS[kind],
        open: false,
        requires: { kind: secCheck.reqKind, label: ARTIFACT_KIND_LABELS[secCheck.reqKind], need: 'approved' },
        blocking_reason: secCheck.reason,
      };
    }
    const revHit = await db
      .prepare(`SELECT id FROM project_artifacts WHERE project_id = ? AND kind = 'review_report' AND status = 'approved' LIMIT 1`)
      .bind(projectId)
      .first<{ id: string }>();
    return {
      kind,
      label: ARTIFACT_KIND_LABELS[kind],
      open: Boolean(revHit),
      requires: { kind: 'review_report', label: ARTIFACT_KIND_LABELS.review_report, need: 'approved' },
      blocking_reason: revHit ? null : `须先由 Jasmine 认可「${ARTIFACT_KIND_LABELS.review_report}」`,
    };
  }

  const g = ARTIFACT_GATES[kind];
  if (!g) return { kind, label: ARTIFACT_KIND_LABELS[kind], open: true, requires: null, blocking_reason: null };
  const statuses = g.need === 'approved' ? "('approved')" : "('approved', 'draft')";
  const hit = await db
    .prepare(`SELECT id FROM project_artifacts WHERE project_id = ? AND kind = ? AND status IN ${statuses} LIMIT 1`)
    .bind(projectId, g.kind)
    .first<{ id: string }>();
  const reqLabel = ARTIFACT_KIND_LABELS[g.kind];
  return {
    kind,
    label: ARTIFACT_KIND_LABELS[kind],
    open: Boolean(hit),
    requires: { kind: g.kind, label: reqLabel, need: g.need },
    blocking_reason: hit ? null : g.need === 'approved' ? `须先由 Jasmine 认可「${reqLabel}」` : `须先生成「${reqLabel}」`,
  };
}

// ---------------------------------------------------------------------------
// 产物写入
// ---------------------------------------------------------------------------

export interface SaveArtifactInput {
  project_id: string;
  kind: WritableArtifactKind;
  section_key?: string | null;
  content_md: string;
  content_json: Record<string, unknown>;
  /** 传入时原地更新该草稿（仅限 draft） */
  artifact_id?: string | null;
  /** Jasmine 明确授权跳过门禁时的原话 */
  skip_gate_reason?: string | null;
  /** Jasmine 明确授权跳过近 3–5 年外部权威检索时的原话（仅 landscape 使用） */
  skip_external_scan_reason?: string | null;
  session_id?: string | null;
  extra_warnings?: string[];
  /** 用户直接写入已认可新版本并取代当前 approved 时须显式授权 */
  overwrite_approved?: boolean;
  /** 用户写入时的状态（默认 approved；后台在线编辑分节稿“仅保存”时为 draft） */
  user_status?: 'draft' | 'approved';
  /** 句级差分所依据的底稿；缺省取同节上一版本 */
  base_artifact_id?: string | null;
}

const TEMPLATE_PHRASES = ['值得注意的是', '总而言之', '综上所述', '不难发现', '众所周知', '毋庸置疑', '在当今世界'];

/** 递归收集 content_json 中所有 *paper_id / *paper_ids 字段的值。 */
function collectPaperIds(v: unknown, out: Set<string>, key = ''): void {
  if (Array.isArray(v)) {
    for (const x of v) {
      if (typeof x === 'string' && /paper_ids?$/.test(key)) out.add(x);
      else collectPaperIds(x, out, key);
    }
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) collectPaperIds(x, out, k);
  } else if (typeof v === 'string' && /paper_id$/.test(key)) {
    out.add(v);
  }
}

interface OutlineSecLite {
  section_key: string;
  heading: string;
  section_type: string;
  word_budget: number;
}

async function readOutlineSectionsLite(db: D1Database, projectId: string): Promise<OutlineSecLite[] | null> {
  const outline = await getEffectiveArtifact(db, projectId, 'outline');
  if (!outline || !Array.isArray(outline.content_json.sections)) return null;
  return (outline.content_json.sections as Record<string, unknown>[])
    .filter((s) => s && typeof s.section_key === 'string')
    .map((s) => ({
      section_key: String(s.section_key),
      heading: String(s.heading ?? s.section_key),
      section_type: String(s.section_type ?? 'introduction'),
      word_budget: typeof s.word_budget === 'number' ? s.word_budget : 2000,
    }));
}

async function validateArtifactContent(
  db: D1Database,
  project: WritingProjectRow,
  kind: WritableArtifactKind,
  sectionKey: string | null,
  json: Record<string, unknown>,
  md: string,
): Promise<{ content: Record<string, unknown>; warnings: string[] }> {
  const schema = ARTIFACT_CONTENT_SCHEMAS[kind];
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 12).map((i) => `${i.path.join('.') || '(根)'}：${i.message}`);
    throw new DomainValidationError('invalid_content', `「${ARTIFACT_KIND_LABELS[kind]}」结构校验未通过：\n- ${issues.join('\n- ')}`);
  }
  const content = parsed.data as Record<string, unknown>;
  const warnings: string[] = [];

  // 库内论文 ID 必须真实存在（防幻觉硬约束）
  const ids = new Set<string>();
  collectPaperIds(content, ids);
  if (ids.size) {
    const list = [...ids];
    const found = new Set<string>();
    for (let i = 0; i < list.length; i += 90) {
      const chunk = list.slice(i, i + 90);
      const { results } = await db
        .prepare(`SELECT id FROM papers WHERE id IN (${chunk.map(() => '?').join(',')})`)
        .bind(...chunk)
        .all<{ id: string }>();
      for (const r of results) found.add(r.id);
    }
    const missing = list.filter((x) => !found.has(x));
    if (missing.length) {
      throw new DomainValidationError(
        'unknown_paper_ids',
        `以下论文 ID 在库内不存在（疑为幻觉或笔误，请用 list_papers / query_theory_matrix 核对后重提）：${missing.join('、')}`,
      );
    }
  }

  if (kind === 'topic_candidates') {
    const codes = (content.candidates as { code: string }[]).map((c) => c.code);
    const dup = codes.filter((c, i) => codes.indexOf(c) !== i);
    if (dup.length) throw new DomainValidationError('invalid_content', `候选编号重复：${[...new Set(dup)].join('、')}`);
    const noNovelty = (content.candidates as { code: string; novelty?: unknown }[]).filter((c) => !c.novelty).map((c) => c.code);
    if (noNovelty.length) warnings.push(`以下候选尚未附查新结论（novelty），建议先调用 check_topic_novelty：${noNovelty.join('、')}`);
  }

  if (kind === 'outline') {
    const sections = content.sections as { section_key: string; moves: string[]; word_budget: number }[];
    const keys = sections.map((s) => s.section_key);
    const dup = keys.filter((k, i) => keys.indexOf(k) !== i);
    if (dup.length) throw new DomainValidationError('invalid_content', `section_key 重复：${[...new Set(dup)].join('、')}`);
    const total = content.total_word_budget as number;
    const sum = sections.reduce((a, s) => a + s.word_budget, 0);
    if (Math.abs(sum - total) / total > 0.15) warnings.push(`各节字数合计 ${sum} 与总篇幅 ${total} 偏差超过 15%。`);
    const { results: moveTerms } = await db
      .prepare("SELECT name, aliases FROM taxonomy_terms WHERE facet = 'rhetorical_move' AND status IN ('active', 'proposed')")
      .all<{ name: string; aliases: string }>();
    const known = new Set<string>();
    for (const t of moveTerms) {
      known.add(t.name);
      for (const a of parseJson<string[]>(t.aliases, [])) known.add(a);
    }
    const unknownMoves = [...new Set(sections.flatMap((s) => s.moves).filter((m) => !known.has(m)))];
    if (unknownMoves.length && known.size) {
      warnings.push(`以下修辞动作不在受控词表 rhetorical_move 中（将无法精确调取句法卡）：${unknownMoves.slice(0, 12).join('、')}`);
    }
  }

  if (kind === 'section_draft') {
    if (!sectionKey || !/^[a-z0-9_-]{1,40}$/.test(sectionKey)) {
      throw new DomainValidationError(
        'invalid_content',
        '保存分节草稿（section_draft）必须提供合法的 section_key（与大纲章节的 section_key 一致，如 s1_intro）。',
      );
    }
    const outlineSecs = await readOutlineSectionsLite(db, project.id);
    const matchedOutlineSec = outlineSecs?.find((s) => s.section_key === sectionKey) ?? null;
    if (outlineSecs && outlineSecs.length > 0 && !matchedOutlineSec) {
      throw new DomainValidationError(
        'unknown_section_key',
        `结构（outline）中不存在 section_key="${sectionKey}"；可选章节：${outlineSecs.map((s) => s.section_key).join('、')}。`,
      );
    }

    // 1. 证据台账 [[E..]] 零幻觉硬校验
    const parsedMarkers = parseEvidenceCitationMarkers(md);
    if (parsedMarkers.invalid.length > 0) {
      throw new DomainValidationError(
        'invalid_citation_marker',
        `分节稿含有无法解析的引注标记：${parsedMarkers.invalid.slice(0, 8).join('、')}。合法写法仅为 [[E1]] 或 [[E1, E2]] / [[E1；E3]]（分隔符为逗号或分号）；页码、参见等修饰请写入证据台账，不要塞进 [[...]]。`,
      );
    }
    const mdCodes = parsedMarkers.codes;
    const declaredCodes = ((content.evidence_codes_used as string[] | undefined) ?? []).map((c) => `E${Number(c.slice(1))}`);
    const allReferencedCodes = [...new Set([...mdCodes, ...declaredCodes])];

    const { results: evRows } = await db
      .prepare('SELECT code, kind, status, exact_quote_verified, excerpt FROM evidence_items WHERE project_id = ?')
      .bind(project.id)
      .all<{ code: string; kind: string; status: string; exact_quote_verified: number; excerpt: string | null }>();
    const evByCode = new Map(evRows.map((r) => [r.code.toUpperCase(), r]));

    const missingCodes = allReferencedCodes.filter((c) => !evByCode.has(c.toUpperCase()));
    if (missingCodes.length > 0) {
      throw new DomainValidationError(
        'unknown_evidence_codes',
        `分节稿引用了证据台账中不存在的编号：${missingCodes.join('、')}。一切引注必须先通过 add_evidence 登记核验后再写入正文。`,
      );
    }

    const unreadyCodes = mdCodes.filter((c) => evByCode.get(c.toUpperCase())?.status === 'needs_user');
    if (unreadyCodes.length > 0) {
      throw new DomainValidationError(
        'unready_evidence_cited',
        `分节稿在正文中引用了尚未补齐的缺口项（status="needs_user"）：${unreadyCodes.join('、')}。请待 Jasmine 补充材料调用 update_evidence 后再引注，或暂将该处记入 open_issues。`,
      );
    }

    if (mdCodes.length === 0) {
      warnings.push('本节正文未包含任何 [[E..]] 证据台账引用，请核查是否遗漏文献或经验材料出处。');
    }
    const unusedDeclared = declaredCodes.filter((c) => !mdCodes.includes(c));
    if (unusedDeclared.length > 0) {
      warnings.push(`content_json.evidence_codes_used 中列出的 ${unusedDeclared.join('、')} 未在正文 [[E..]] 中出现，已以正文实引为准对齐。`);
    }

    // 2. 直接引语 vs 观点转述一致性检查
    const directQuoteWithCite = [...md.matchAll(/“([^”\n]{10,})”\s*\[\[([^\]]+)\]\]/g)];
    for (const qm of directQuoteWithCite) {
      const codesInBracket = [...qm[2]!.matchAll(/\bE(\d+)\b/gi)].map((m) => `E${Number(m[1])}`);
      const citedItems = codesInBracket.map((c) => evByCode.get(c)).filter(Boolean);
      if (
        citedItems.length > 0 &&
        citedItems.every((it) => it!.kind === 'library_paraphrase' && !it!.exact_quote_verified)
      ) {
        warnings.push(
          `直接引语「“${qm[1]!.slice(0, 18)}……”」所挂 [[${codesInBracket.join(', ')}]] 系未逐字核验的观点转述（library_paraphrase），请改为间接转述或补充经逐字核验的 library_quote。`,
        );
      }
    }

    // 3. 防照抄文法卡片原句比对
    const refCardIds = ((content.style_card_ids_referenced as string[] | undefined) ?? []).filter(Boolean);
    const cardMap = new Map<string, { id: string; original_excerpt: string }>();
    if (refCardIds.length > 0) {
      const slice = refCardIds.slice(0, 50);
      const { results: refCards } = await db
        .prepare(`SELECT id, original_excerpt FROM style_cards WHERE id IN (${slice.map(() => '?').join(',')})`)
        .bind(...slice)
        .all<{ id: string; original_excerpt: string }>();
      for (const c of refCards) cardMap.set(c.id, c);
    }
    const primaryJid = project.target_journal_ids[0] ?? null;
    const secType = matchedOutlineSec?.section_type ?? null;
    const poolWhere = ["review_status != 'rejected'"];
    const poolBinds: unknown[] = [];
    if (primaryJid) {
      poolWhere.push('journal_id = ?');
      poolBinds.push(primaryJid);
    }
    if (secType) {
      poolWhere.push('section_type = ?');
      poolBinds.push(secType);
    }
    const { results: poolCards } = await db
      .prepare(`SELECT id, original_excerpt FROM style_cards WHERE ${poolWhere.join(' AND ')} LIMIT 50`)
      .bind(...poolBinds)
      .all<{ id: string; original_excerpt: string }>();
    for (const c of poolCards) cardMap.set(c.id, c);

    const verifiedQuotes = evRows
      .filter((r) => Boolean(r.exact_quote_verified) && Boolean(r.excerpt))
      .map((r) => r.excerpt!);
    const copyHits = detectStyleCardCopyOverlaps(md, [...cardMap.values()], verifiedQuotes);
    for (const h of copyHits.slice(0, 5)) {
      warnings.push(`疑似照搬文法卡片 ${h.card_id} 原句表述（连续重合片段：「${h.overlap}」）；只允许借鉴句法骨架，请改写具体措辞与史实。`);
    }

    // 4. 实测字数与预算核对
    const actualWords = countAcademicWords(md);
    content.section_key = sectionKey;
    content.evidence_codes_used = mdCodes;
    content.word_count = actualWords;
    if (matchedOutlineSec && matchedOutlineSec.word_budget > 0) {
      const diffRatio = Math.abs(actualWords - matchedOutlineSec.word_budget) / matchedOutlineSec.word_budget;
      if (diffRatio > 0.2) {
        warnings.push(`本节实测约 ${actualWords} 字，偏离结构预算（${matchedOutlineSec.word_budget} 字）超过 20%。`);
      }
    }

    // 5. 引注卫生（诚信层）
    warnings.push(...detectCitationHygieneWarnings(md));

    // 6. 文风体检：经行文记忆仲裁层统一判定（与分节简报、统稿体检同一引擎）
    const styleEval = await evaluateDraftStyle(db, {
      md,
      ctx: { journal_id: primaryJid, section_type: secType, language: 'zh', project_id: project.id },
      style_overrides: (content.style_overrides as { rule_id: string; reason: string }[] | undefined) ?? [],
    });
    const declaredOverrides = (content.style_overrides as { rule_id: string; reason: string }[] | undefined) ?? [];
    if (declaredOverrides.length) {
      const firm = styleEval.items.filter((it) => it.overridden_reason && it.suppression_level >= 2);
      if (firm.length > 1) {
        throw new DomainValidationError('invalid_override', '不得一次性批量豁免多条抑制等级 2 的行文规则。');
      }
      for (const o of declaredOverrides) {
        const hit = styleEval.items.find((it) => it.rule_id === o.rule_id);
        if (hit && !hit.overridden_reason) {
          throw new DomainValidationError(
            'invalid_override',
            `style_overrides 未能生效：${o.rule_id} 理由过短/流于形式，或抑制等级 2 的规则须写明更充分的实质理由。`,
          );
        }
        if (!hit) {
          const rule = await db.prepare('SELECT id FROM style_rules WHERE id = ?').bind(o.rule_id).first();
          if (!rule) throw new DomainValidationError('invalid_override', `style_overrides 引用了不存在的规则 ${o.rule_id}。`);
        }
      }
    }
    warnings.push(...styleEval.warnings);
    content.style_check = {
      warnings: styleEval.warnings,
      hints: styleEval.hints,
      triggered_rule_ids: styleEval.triggered_rule_ids,
      warned_rule_ids: styleEval.warned_rule_ids,
      overridden_rule_ids: styleEval.overridden_rule_ids,
      overridden: styleEval.items.filter((it) => it.overridden_reason).map((it) => ({ rule_id: it.rule_id, reason: it.overridden_reason, statement: it.statement })),
      metrics: styleEval.metrics,
      baseline: styleEval.baseline_summary,
      checked_at: nowIso(),
    };
    return { content, warnings };
  }

  if (kind === 'review_report') {
    const liveLint = await lintManuscript(db, project.id);
    if (!liveLint.passed && content.verdict === 'ready') {
      throw new DomainValidationError(
        'lint_blocked',
        `当前全稿确定性体检仍存在 ${liveLint.blocker_count} 项硬性阻断错误，统稿审查报告的结论（verdict）不得标为 "ready"；请先修复阻断项，或将 verdict 标为 "major_revision" / "minor_revision"。`,
      );
    }
    content.lint_snapshot = {
      passed: liveLint.passed,
      ready_for_export: liveLint.ready_for_export,
      blocker_count: liveLint.blocker_count,
      warning_count: liveLint.warning_count,
      info_count: liveLint.info_count,
      total_body_words: liveLint.metrics.total_body_words,
      cited_evidence_count: liveLint.metrics.cited_evidence_count,
      citation_mode: liveLint.citation_mode.mode,
    };
    if (liveLint.blocker_count > 0) {
      warnings.push(`全稿体检仍有 ${liveLint.blocker_count} 项硬性阻断项未消除，正式导出前必须修复。`);
    }
    if (liveLint.warning_count > 0) {
      warnings.push(`全稿体检提示 ${liveLint.warning_count} 项警告（详见 lint_manuscript 报告）。`);
    }
  }

  const hits = TEMPLATE_PHRASES.filter((p) => md.includes(p));
  if (/首先[\s\S]{0,400}其次/.test(md)) hits.push('首先……其次');
  if (hits.length) warnings.push(`content_md 含模板腔：${hits.join('、')}`);
  return { content, warnings };
}

async function assertLandscapeExternalScan(db: D1Database, projectId: string, input: SaveArtifactInput): Promise<void> {
  const scan = await summarizeProjectExternalScan(db, projectId);
  const skipScan = input.skip_external_scan_reason?.trim() || input.skip_gate_reason?.trim() || null;
  if (!scan.completed && !skipScan) {
    throw new DomainValidationError(
      'external_scan_required',
      '立项外部权威检索尚未执行（当前 project_external_sources 为 0 条）：写入文献版图前必须先调用 save_project_external_scan 登记近 3–5 年外部权威检索。如 Jasmine 明确授权跳过，请以她的原话填写 skip_external_scan_reason。',
    );
  }
}

async function runCrossSectionDraftCoherenceCheck(
  db: D1Database,
  projectId: string,
  sectionKey: string | null,
  currentHeading: string,
  currentMd: string,
) {
  if (!sectionKey || !currentMd.trim()) return null;
  const outlineSecs = (await readOutlineSectionsLite(db, projectId)) ?? [];
  const orderMap = new Map(outlineSecs.map((s, idx) => [s.section_key, { idx, heading: s.heading, section_type: s.section_type }]));

  const { results: rows } = await db
    .prepare(
      `SELECT section_key, content_md, content_json
       FROM project_artifacts
       WHERE project_id = ? AND kind = 'section_draft' AND coalesce(section_key, '') != ? AND status NOT IN ('rejected', 'superseded')
       ORDER BY CASE status WHEN 'approved' THEN 0 ELSE 1 END, version DESC`,
    )
    .bind(projectId, sectionKey)
    .all<{ section_key: string | null; content_md: string; content_json: string }>();

  const seen = new Set<string>();
  const ordered: { section_key: string; heading: string; section_type: string; content_md: string; order: number }[] = [];
  for (const r of rows ?? []) {
    const k = r.section_key ?? '';
    if (!k || seen.has(k) || !r.content_md.trim()) continue;
    seen.add(k);
    const meta = orderMap.get(k);
    const cj = parseJson<Record<string, unknown>>(r.content_json, {});
    const h = String(cj.heading ?? meta?.heading ?? k);
    ordered.push({
      section_key: k,
      heading: h,
      section_type: meta?.section_type ?? guessSectionType(h) ?? 'case_tracing',
      content_md: r.content_md,
      order: meta?.idx ?? 999,
    });
  }
  if (ordered.length === 0) return null;

  const curMeta = orderMap.get(sectionKey);
  const curHeading = currentHeading || curMeta?.heading || sectionKey;
  ordered.push({
    section_key: sectionKey,
    heading: curHeading,
    section_type: curMeta?.section_type ?? guessSectionType(curHeading) ?? 'case_tracing',
    content_md: currentMd,
    order: curMeta?.idx ?? 998,
  });
  ordered.sort((a, b) => a.order - b.order);

  const audit = auditManuscriptRedundancyAndTransitions(ordered.map(({ order: _o, ...rest }) => rest));
  const sectionRedundancies = audit.redundancies.filter((r) => r.section_a === sectionKey || r.section_b === sectionKey);
  const sectionTransitions = audit.transition_gaps.filter((g) => g.section_key === sectionKey);
  return {
    redundancies: sectionRedundancies,
    transition_gaps: sectionTransitions,
  };
}

export async function saveProjectArtifact(db: D1Database, input: SaveArtifactInput, actor: Actor) {
  const project = await getWritingProject(db, input.project_id);
  if (!project) throw new DomainValidationError('not_found', `写作项目 ${input.project_id} 不存在。`);
  const jsonSecKey = typeof input.content_json.section_key === 'string' ? input.content_json.section_key.trim() : '';
  const sectionKey =
    input.kind === 'section_draft' ? (input.section_key?.trim() || jsonSecKey || null) : (input.section_key?.trim() || null);
  if (input.kind !== 'section_draft' && sectionKey) {
    throw new DomainValidationError('invalid_content', `产物类型「${input.kind}」不支持设置 section_key（仅 section_draft 使用）。`);
  }
  const { content, warnings } = await validateArtifactContent(db, project, input.kind, sectionKey, input.content_json, input.content_md);
  warnings.push(...(input.extra_warnings ?? []));
  const now = nowIso();

  // 分节稿全篇跨节防重复与衔接检查（任何分节新建或局部修改保存时均实时扫描其他已写章节）
  if (input.kind === 'section_draft' && sectionKey) {
    const crossCheck = await runCrossSectionDraftCoherenceCheck(
      db,
      project.id,
      sectionKey,
      typeof content.heading === 'string' ? content.heading : sectionKey,
      input.content_md,
    );
    if (crossCheck) {
      if (content.style_check && typeof content.style_check === 'object') {
        (content.style_check as Record<string, unknown>).cross_section_coherence = crossCheck;
      }
      for (const hit of crossCheck.redundancies.slice(0, 3)) {
        if (hit.section_a !== hit.section_b && hit.similarity_score >= 0.34) {
          const otherHeading = hit.section_a === sectionKey ? hit.heading_b : hit.heading_a;
          const otherPara = hit.section_a === sectionKey ? hit.paragraph_index_b : hit.paragraph_index_a;
          warnings.push(
            `跨章节重复论述提示：本节与章节「${otherHeading}」第 ${otherPara} 段存在较高重合（相似度 ${hit.similarity_score}），请删去跨章重复铺垫并保持章节逻辑递进。`,
          );
        }
      }
    }
  }

  // 原地更新草稿
  if (input.artifact_id) {
    const cur = await getArtifact(db, input.artifact_id);
    if (!cur || cur.project_id !== project.id) throw new DomainValidationError('not_found', `产物 ${input.artifact_id} 不存在或不属于该项目。`);
    if (cur.kind !== input.kind) throw new DomainValidationError('invalid_content', `产物 ${cur.id} 类型为 ${cur.kind}，与 ${input.kind} 不符。`);
    if (input.kind === 'section_draft' && cur.section_key !== sectionKey) {
      throw new DomainValidationError('invalid_content', `产物 ${cur.id} 所属章节为 ${cur.section_key}，与传入的 ${sectionKey} 不符。`);
    }
    if (cur.status !== 'draft') {
      throw new DomainValidationError(
        cur.status === 'approved' ? 'already_approved' : 'invalid_status',
        `产物 ${cur.id} 状态为「${cur.status}」，不可原地修改；请不传 artifact_id 以提交新版本。`,
      );
    }
    if (input.kind === 'landscape') {
      await assertLandscapeExternalScan(db, project.id, input);
    }
    let depthRetention: SubstantiveDepthDiff | null = null;
    let frameworkLanding: FrameworkLandingCheck | null = null;
    if (input.kind === 'section_draft') {
      const priorVer =
        cur.version > 1
          ? await db
              .prepare(
                `SELECT content_md FROM project_artifacts
                 WHERE project_id = ? AND kind = 'section_draft' AND coalesce(section_key, '') = ? AND version < ? AND status != 'rejected'
                 ORDER BY version DESC LIMIT 1`,
              )
              .bind(project.id, sectionKey ?? '', cur.version)
              .first<{ content_md: string }>()
          : null;
      const baselineMd = priorVer?.content_md ?? cur.content_md;
      depthRetention = await checkProjectDepthRetention(db, project.id, baselineMd, input.content_md, { section_key: sectionKey });
      if (cur.version === 1) {
        frameworkLanding = await checkFirstDraftFrameworkLanding(db, project.id, input.content_md, { section_key: sectionKey });
      }
      if (content.style_check && typeof content.style_check === 'object') {
        (content.style_check as Record<string, unknown>).depth_retention = depthRetention;
        if (frameworkLanding) {
          (content.style_check as Record<string, unknown>).framework_landing = frameworkLanding;
        }
      }
    }
    await db.batch([
      db
        .prepare(
          `UPDATE project_artifacts SET content_md = ?, content_json = ?, warnings = ?, client = ?, model = ?, session_id = coalesce(?, session_id), updated_at = ? WHERE id = ?`,
        )
        .bind(input.content_md, JSON.stringify(content), JSON.stringify(warnings), actor.client, actor.model ?? null, input.session_id ?? null, now, cur.id),
      db.prepare('UPDATE writing_projects SET updated_at = ? WHERE id = ?').bind(now, project.id),
      activityStmt(db, actor, {
        action: 'update',
        entity_type: 'project_artifact',
        entity_id: cur.id,
        summary: `${project.title}｜${ARTIFACT_KIND_LABELS[input.kind]}${sectionKey ? `(${sectionKey})` : ''} v${cur.version}（原地修订草稿）`,
      }),
    ]);
    return {
      artifact: (await getArtifact(db, cur.id))!,
      gate_skipped: false,
      created: false,
      depth_retention: depthRetention,
      framework_landing: frameworkLanding,
    };
  }

  // 门禁
  const gate = await checkGate(db, project.id, input.kind);
  const skip = input.skip_gate_reason?.trim() || null;
  if (!gate.open && !skip) {
    throw new DomainValidationError(
      'gate_locked',
      `门禁未开：${gate.blocking_reason}。如 Jasmine 明确授权跳过，请以她的原话填写 skip_gate_reason 重新提交。`,
    );
  }
  if (input.kind === 'landscape') {
    await assertLandscapeExternalScan(db, project.id, input);
  }

  const next = await db
    .prepare(
      `SELECT coalesce(max(version), 0) + 1 AS v FROM project_artifacts WHERE project_id = ? AND kind = ? AND coalesce(section_key, '') = ?`,
    )
    .bind(project.id, input.kind, sectionKey ?? '')
    .first<{ v: number }>();
  const version = next?.v ?? 1;
  const id = newId('pa');
  const status: ArtifactStatus = actor.actor === 'user' ? (input.user_status ?? 'approved') : 'draft';
  const currentApproved = await getEffectiveArtifact(db, project.id, input.kind, sectionKey, { approvedOnly: true });
  if (status === 'approved' && currentApproved && !input.overwrite_approved) {
    throw new DomainValidationError(
      'already_approved',
      `「${ARTIFACT_KIND_LABELS[input.kind]}${sectionKey ? `(${sectionKey})` : ''}」已有认可版本 v${currentApproved.version}；如 Jasmine 明确要求以新版本取代，请传 overwrite_approved=true。`,
    );
  }
  const targetStage = ARTIFACT_STAGE[input.kind];
  const newStage = stageIdx(targetStage) > stageIdx(project.current_stage) ? targetStage : project.current_stage;
  const gateSkipped = !gate.open && Boolean(skip);

  let depthRetention: SubstantiveDepthDiff | null = null;
  let frameworkLanding: FrameworkLandingCheck | null = null;
  if (input.kind === 'section_draft' && version === 1) {
    frameworkLanding = await checkFirstDraftFrameworkLanding(db, project.id, input.content_md, { section_key: sectionKey });
    if (content.style_check && typeof content.style_check === 'object') {
      (content.style_check as Record<string, unknown>).framework_landing = frameworkLanding;
    }
  } else if (input.kind === 'section_draft' && version > 1) {
    let baselineMd: string | null = null;
    if (input.base_artifact_id) {
      const base = await getArtifact(db, input.base_artifact_id);
      if (!base || base.project_id !== project.id || base.kind !== 'section_draft' || (base.section_key ?? '') !== (sectionKey ?? '')) {
        throw new DomainValidationError('invalid_content', 'base_artifact_id 必须指向本项目同一章节的分节稿，禁止跨节比对学术深度。');
      }
      baselineMd = base.content_md;
    } else {
      const prevBase = await db
        .prepare(
          `SELECT content_md FROM project_artifacts
           WHERE project_id = ? AND kind = 'section_draft' AND coalesce(section_key, '') = ? AND status != 'rejected'
           ORDER BY version DESC LIMIT 1`,
        )
        .bind(project.id, sectionKey ?? '')
        .first<{ content_md: string }>();
      baselineMd = prevBase?.content_md ?? null;
    }
    if (baselineMd) {
      depthRetention = await checkProjectDepthRetention(db, project.id, baselineMd, input.content_md, { section_key: sectionKey });
      if (content.style_check && typeof content.style_check === 'object') {
        (content.style_check as Record<string, unknown>).depth_retention = depthRetention;
      }
    }
  }

  const stmts: D1PreparedStatement[] = [];
  if (status === 'approved' && currentApproved) {
    stmts.push(
      db
        .prepare(
          `UPDATE project_artifacts SET status = 'superseded', updated_at = ?
           WHERE project_id = ? AND kind = ? AND coalesce(section_key, '') = ? AND status = 'approved'`,
        )
        .bind(now, project.id, input.kind, sectionKey ?? ''),
    );
  }
  stmts.push(
    db
      .prepare(
        `INSERT INTO project_artifacts (id, project_id, kind, section_key, version, content_md, content_json, warnings, status,
                                        gate_override_reason, created_by, client, model, session_id, created_at, updated_at, reviewed_at, reviewed_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        project.id,
        input.kind,
        sectionKey,
        version,
        input.content_md,
        JSON.stringify(content),
        JSON.stringify(warnings),
        status,
        gateSkipped ? skip : null,
        actor.actor,
        actor.client,
        actor.model ?? null,
        input.session_id ?? null,
        now,
        now,
        status === 'approved' ? now : null,
        status === 'approved' ? 'user' : null,
      ),
    db.prepare('UPDATE writing_projects SET current_stage = ?, updated_at = ? WHERE id = ?').bind(newStage, now, project.id),
    activityStmt(db, actor, {
      action: gateSkipped ? 'gate_skip' : 'create',
      entity_type: 'project_artifact',
      entity_id: id,
      summary: `${project.title}｜${ARTIFACT_KIND_LABELS[input.kind]}${sectionKey ? `(${sectionKey})` : ''} v${version}${gateSkipped ? `｜跳过门禁：${skip}` : ''}`,
    }),
  );
  await db.batch(stmts);
  let styleLearning: { revision_pairs: number; before_artifact_id: string | null } | null = null;
  if (input.kind === 'section_draft') {
    const check = content.style_check as { triggered_rule_ids?: string[] } | undefined;
    await markRulesTriggered(db, check?.triggered_rule_ids ?? []);
    const secType = (await readOutlineSectionsLite(db, project.id))?.find((s) => s.section_key === sectionKey)?.section_type ?? null;
    const mined = await mineRevisionPairs(
      db,
      actor,
      {
        project_id: project.id,
        after_artifact_id: id,
        before_artifact_id: input.base_artifact_id ?? null,
        section_type: secType,
        journal_id: project.target_journal_ids[0] ?? null,
      },
      { session_id: input.session_id ?? null },
    );
    styleLearning = { revision_pairs: mined.pairs, before_artifact_id: mined.before_artifact_id };
    if (status === 'approved') {
      await onSectionDraftReviewed(db, { id, project_id: project.id, content_json: content }, 'approve');
    }
  }
  return {
    artifact: (await getArtifact(db, id))!,
    gate_skipped: gateSkipped,
    created: true,
    style_learning: styleLearning,
    depth_retention: depthRetention,
    framework_landing: frameworkLanding,
  };
}

export interface UserRevisionInput {
  project_id: string;
  section_key: string;
  content_md: string;
  /** 以哪一版为底稿（默认该节最新版本） */
  base_artifact_id?: string | null;
  /** 同时认可该版本（后台“保存并认可”或 Jasmine 在对话中明确表态） */
  approve?: boolean;
  /** 取代当前已认可版本时须显式授权 */
  overwrite_approved?: boolean;
  session_id?: string | null;
  /** MCP 转录的原话；后台会话路径可不填 */
  user_confirmation?: string | null;
  /** admin_session 可由服务器核验登录态；client_relayed 只表示客户端声称已获原话 */
  confirmation_source?: ConfirmationSource | null;
}

/**
 * Jasmine 亲手改写的分节稿（后台在线编辑或对话中粘贴）：
 * 以底稿的结构化字段为基础生成 created_by='user' 的新版本，自动差分出改写正反例，作为最强的学习信号。
 */
export async function saveUserSectionRevision(db: D1Database, input: UserRevisionInput, actor: Actor) {
  const project = await getWritingProject(db, input.project_id);
  if (!project) throw new DomainValidationError('not_found', `写作项目 ${input.project_id} 不存在。`);
  const base = input.base_artifact_id
    ? await getArtifact(db, input.base_artifact_id)
    : await db
        .prepare(
          `SELECT * FROM project_artifacts WHERE project_id = ? AND kind = 'section_draft' AND coalesce(section_key, '') = ? AND status != 'rejected'
           ORDER BY version DESC LIMIT 1`,
        )
        .bind(project.id, input.section_key)
        .first<RawArtifact>()
        .then((r) => (r ? toArtifact(r) : null));
  if (!base || base.kind !== 'section_draft' || base.project_id !== project.id || base.section_key !== input.section_key) {
    throw new DomainValidationError('not_found', `章节 ${input.section_key} 尚无可作为底稿的分节稿。`);
  }
  if (base.content_md.trim() === input.content_md.trim()) {
    throw new DomainValidationError('no_change', '改写内容与底稿完全相同。');
  }
  const source: ConfirmationSource | null =
    input.confirmation_source ?? (input.user_confirmation ? 'client_relayed' : actor.client === 'web' ? 'admin_session' : null);
  let confirmationText: string | null = input.user_confirmation?.trim() || null;
  if (source === 'client_relayed') {
    const checked = validateRelayedUserConfirmation(confirmationText);
    if (!checked.ok) throw new DomainValidationError('confirmation_required', checked.reason ?? '确认原话不合法。');
    confirmationText = checked.text;
  }
  const json: Record<string, unknown> = { ...base.content_json };
  delete json.style_check;
  delete json.word_count;
  const bound = confirmationText ? await sha256Hex(confirmationBindingPayload(input.content_md, confirmationText)) : await sha256Hex(input.content_md.trim());
  if (source) {
    json.user_revision_confirmation = {
      source,
      server_verified: source === 'admin_session',
      client_relayed: source === 'client_relayed',
      text: confirmationText,
      bound_sha256: bound,
      note:
        source === 'admin_session'
          ? '本次改写来自已登录的后台会话，服务器可核验管理员在场。'
          : '确认串由 MCP 客户端转述。服务器只校验其非空、非占位符，并把它绑定到本次改写正文；不能证明 Jasmine 确实说过这句话。',
    };
  }
  const userActor: Actor = { actor: 'user', client: actor.client, model: null };
  const saved = await saveProjectArtifact(
    db,
    {
      project_id: project.id,
      kind: 'section_draft',
      section_key: input.section_key,
      content_md: input.content_md,
      content_json: json,
      session_id: input.session_id ?? null,
      user_status: input.approve ? 'approved' : 'draft',
      overwrite_approved: Boolean(input.overwrite_approved),
      base_artifact_id: base.id,
    },
    userActor,
  );
  if (source) {
    await activityStmt(db, userActor, {
      action: 'update',
      entity_type: 'project_artifact',
      entity_id: saved.artifact.id,
      summary: `亲手改写确认（${source}${source === 'client_relayed' ? '，未经服务器人证' : ''}）｜${clip(confirmationText ?? '后台会话', 80)}`,
      diff: { confirmation_source: source, bound_sha256: bound, server_verified: source === 'admin_session' },
    }).run();
  }
  return saved;
}

// ---------------------------------------------------------------------------
// 审核
// ---------------------------------------------------------------------------

export interface ReviewArtifactInput {
  decision: 'approve' | 'reject';
  /** Jasmine 的确认/驳回原话（MCP 必填） */
  note?: string | null;
  /** 允许改判已认可产物（须 Jasmine 明确授权） */
  overwrite_approved?: boolean;
}

export async function reviewProjectArtifact(db: D1Database, id: string, input: ReviewArtifactInput, actor: Actor) {
  const art = await getArtifact(db, id);
  if (!art) throw new DomainValidationError('not_found', `产物 ${id} 不存在。`);
  const project = (await getWritingProject(db, art.project_id))!;
  if (art.status === 'approved' && !input.overwrite_approved) {
    throw new DomainValidationError(
      'already_approved',
      `产物 ${id} 已被认可；如 Jasmine 明确要求改判、重写审核记录或撤销，请传 overwrite_approved=true。`,
    );
  }
  if (art.status === 'superseded' && input.decision === 'approve' && !input.overwrite_approved) {
    throw new DomainValidationError('invalid_status', `产物 ${id} 已被新版取代；如需回滚到此版本，请经 Jasmine 授权后传 overwrite_approved=true。`);
  }
  if (input.decision === 'approve') {
    const currentApproved = await getEffectiveArtifact(db, art.project_id, art.kind, art.section_key, { approvedOnly: true });
    if (currentApproved && currentApproved.id !== art.id && !input.overwrite_approved) {
      throw new DomainValidationError(
        'already_approved',
        `「${ARTIFACT_KIND_LABELS[art.kind]}${art.section_key ? `(${art.section_key})` : ''}」当前认可版本为 v${currentApproved.version}；批准其他版本（含草稿或曾被驳回的版本）会取代已认可产物，须经 Jasmine 授权并传 overwrite_approved=true。`,
      );
    }
  }
  const now = nowIso();
  const reviewer = actor.actor === 'user' ? `user(${actor.client})` : `user(经 ${actor.client} 转达)`;
  const stmts: D1PreparedStatement[] = [];
  const newStatus: ArtifactStatus = input.decision === 'approve' ? 'approved' : 'rejected';
  let stage = project.current_stage;
  if (input.decision === 'approve') {
    // 先把同类同节其他已认可版本、以及更早的草稿标为 superseded，再写入本条 approved，以满足唯一索引。
    stmts.push(
      db
        .prepare(
          `UPDATE project_artifacts SET status = 'superseded', updated_at = ?
           WHERE project_id = ? AND kind = ? AND coalesce(section_key, '') = ? AND id != ?
             AND (status = 'approved' OR (status = 'draft' AND version < ?))`,
        )
        .bind(now, art.project_id, art.kind, art.section_key ?? '', id, art.version),
    );
  }
  stmts.push(
    db
      .prepare('UPDATE project_artifacts SET status = ?, review_note = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?')
      .bind(newStatus, input.note ?? null, reviewer, now, now, id),
  );
  if (input.decision === 'approve') {
    // 选定题卡即视为对候选选题清单的选择
    if (art.kind === 'topic_card') {
      const cand = await db
        .prepare(`SELECT id FROM project_artifacts WHERE project_id = ? AND kind = 'topic_candidates' AND status = 'draft' ORDER BY version DESC LIMIT 1`)
        .bind(art.project_id)
        .first<{ id: string }>();
      if (cand) {
        stmts.push(
          db
            .prepare(
              `UPDATE project_artifacts SET status = 'superseded', updated_at = ?
               WHERE project_id = ? AND kind = 'topic_candidates' AND id != ? AND status IN ('approved', 'draft')`,
            )
            .bind(now, art.project_id, cand.id),
          db
            .prepare(`UPDATE project_artifacts SET status = 'approved', review_note = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?`)
            .bind(`随选定题卡 v${art.version} 一并确认`, reviewer, now, now, cand.id),
        );
      }
    }
    if (art.kind === 'section_draft') {
      const outlineSecs = await readOutlineSectionsLite(db, art.project_id);
      const { results: apvSecs } = await db
        .prepare(`SELECT DISTINCT section_key FROM project_artifacts WHERE project_id = ? AND kind = 'section_draft' AND status = 'approved' AND id != ?`)
        .bind(art.project_id, id)
        .all<{ section_key: string | null }>();
      const approvedSet = new Set(apvSecs.map((r) => r.section_key).filter(Boolean));
      if (art.section_key) approvedSet.add(art.section_key);
      const allDone = Boolean(outlineSecs && outlineSecs.length > 0 && outlineSecs.every((s) => approvedSet.has(s.section_key)));
      const targetAfter: ProjectStage = allDone ? 'review' : 'drafting';
      if (stageIdx(targetAfter) > stageIdx(stage)) stage = targetAfter;
    } else {
      const after = STAGE_AFTER_APPROVE[art.kind];
      if (after && stageIdx(after) > stageIdx(stage)) stage = after;
    }
  }
  stmts.push(db.prepare('UPDATE writing_projects SET current_stage = ?, updated_at = ? WHERE id = ?').bind(stage, now, project.id));
  stmts.push(
    activityStmt(db, actor, {
      action: input.decision === 'approve' ? 'approve' : 'reject',
      entity_type: 'project_artifact',
      entity_id: id,
      summary: `${project.title}｜${ARTIFACT_KIND_LABELS[art.kind]}${art.section_key ? `(${art.section_key})` : ''} v${art.version}${input.note ? `｜${input.note}` : ''}`,
    }),
  );
  await db.batch(stmts);
  if (art.kind === 'section_draft') {
    await onSectionDraftReviewed(db, { id: art.id, project_id: art.project_id, content_json: art.content_json }, input.decision);
  }
  return { artifact: (await getArtifact(db, id))!, project_stage: stage };
}

// ---------------------------------------------------------------------------
// 项目全景状态
// ---------------------------------------------------------------------------

const SINGLETON_ORDER: ArtifactKind[] = [
  'brief',
  'landscape',
  'topic_candidates',
  'topic_card',
  'argument',
  'outline',
  'review_report',
  'manuscript',
];
const GATED_ORDER: ArtifactKind[] = [
  'brief',
  'landscape',
  'topic_candidates',
  'topic_card',
  'argument',
  'outline',
  'section_draft',
  'review_report',
  'manuscript',
];

interface EvidenceSummaryCounts {
  total: number;
  verified: number;
  unverified_external: number;
  needs_user: number;
  attachment_count: number;
}

function draftingNextStep(
  byKind: Map<ArtifactKind, ArtifactHeader[]>,
  sectionDrafts: ArtifactHeader[],
  outlineSecs: OutlineSecLite[],
  ev: EvidenceSummaryCounts,
  withNote: (s: string) => string,
): string {
  const gapNote = ev.needs_user > 0 ? `（当前仍有 ${ev.needs_user} 项 status="needs_user" 的证据缺口待 Jasmine 补充材料。）` : '';
  if (ev.total === 0 && sectionDrafts.length === 0) {
    return withNote(
      '调用 get_reading_guide("project_drafting")，对照大纲各节证据与引证槽位，先用 verify_citation 核查库内引文并调用 add_evidence 建立证据台账；库内无法满足的材料以 status="needs_user" 登记缺口清单并请 Jasmine 补充。',
    );
  }
  for (const sec of outlineSecs) {
    const list = sectionDrafts.filter((a) => a.section_key === sec.section_key);
    const apv = list.find((a) => a.status === 'approved');
    if (apv) continue;
    const dr = list.find((a) => a.status === 'draft');
    if (dr) {
      return withNote(
        `向 Jasmine 展示分节草稿「${sec.heading}」（${sec.section_key} v${dr.version}），说明字数、已用证据 [[E..]] 与待决问题，她明确认可后调用 review_project_artifact(approve)。${gapNote}`,
      );
    }
    return withNote(
      `调用 get_reading_guide("project_drafting") 与 get_section_brief(section_key="${sec.section_key}")，按句法骨架与已入账证据 [[E..]] 起草「${sec.heading}」，再 save_project_artifact(kind="section_draft", section_key="${sec.section_key}")。${gapNote}`,
    );
  }
  if (outlineSecs.length > 0) {
    const revList = byKind.get('review_report') ?? [];
    const apvRev = revList.find((a) => a.status === 'approved');
    const drRev = revList.find((a) => a.status === 'draft');
    const msList = (byKind.get('manuscript') ?? []).filter((a) => a.status === 'approved' || a.status === 'draft');
    const latestMs = msList[0] ?? null;

    if (latestMs) {
      return withNote(
        `全部 ${outlineSecs.length} 个章节均已获 Jasmine 认可，且已生成成稿快照 v${latestMs.version}（Markdown + Word .docx），Jasmine 可在管理后台「写作项目」页一键下载；如需微调可修订对应分节稿后重新调用 assemble_manuscript。${gapNote}`,
      );
    }
    if (apvRev) {
      return withNote(
        `全部 ${outlineSecs.length} 个章节及统稿审查报告均已获 Jasmine 认可！请核对摘要、关键词、作者与基金信息（update_project_metadata），调用 assemble_manuscript 拼装全文并生成 Markdown (.md) 与 Word (.docx) 成稿快照。${gapNote}`,
      );
    }
    if (drRev) {
      return withNote(
        `全部 ${outlineSecs.length} 个章节均已获 Jasmine 认可；请向 Jasmine 展示统稿审查报告与模拟审稿意见（review_report v${drRev.version}），商定采纳哪些修改，确认定稿后调用 review_project_artifact(approve) 进入 S8 导出。${gapNote}`,
      );
    }
    return withNote(
      `全部 ${outlineSecs.length} 个章节均已获 Jasmine 认可！请调用 get_reading_guide("project_review") 与 lint_manuscript 执行 S7 全稿体检，补齐摘要与关键词（update_project_metadata），并以目标期刊匿名审稿视角生成统稿审查报告 save_project_artifact(kind="review_report")。${gapNote}`,
    );
  }
  const anyDraft = sectionDrafts.find((a) => a.status === 'draft');
  if (anyDraft) {
    return withNote(
      `向 Jasmine 展示分节草稿（${anyDraft.section_key} v${anyDraft.version}），她明确认可后调用 review_project_artifact(approve)。${gapNote}`,
    );
  }
  return withNote(`继续调用 get_section_brief 与 save_project_artifact(kind="section_draft") 推进后续章节。${gapNote}`);
}

function nextStepText(
  byKind: Map<ArtifactKind, ArtifactHeader[]>,
  outlineSecs: OutlineSecLite[],
  ev: EvidenceSummaryCounts,
  extScan?: { completed: boolean; total: number; paywall_needed_count: number },
): string {
  const has = (k: ArtifactKind, s?: ArtifactStatus) => (byKind.get(k) ?? []).some((a) => (s ? a.status === s : a.status === 'draft' || a.status === 'approved'));
  const approved = (k: ArtifactKind) => has(k, 'approved');
  const draft = (k: ArtifactKind) => has(k, 'draft');
  const sectionDrafts = (byKind.get('section_draft') ?? []).filter((a) => a.status === 'draft' || a.status === 'approved');

  // 从最远阶段倒推：若下游已认可（上游经 Jasmine 明确跳过门禁），以下游为准，并提示未认可的上游。
  const order: ArtifactKind[] = ['brief', 'landscape', 'topic_card', 'argument', 'outline'];
  let furthest = -1;
  order.forEach((k, i) => {
    if (approved(k)) furthest = i;
  });
  const inDraftingOrEvidence =
    furthest >= 4 || sectionDrafts.length > 0 || ev.total > 0 || has('review_report') || has('manuscript');
  const checkUpTo = inDraftingOrEvidence ? order.length : Math.max(furthest, 0);
  const skipped = order.slice(0, checkUpTo).filter((k) => !approved(k));
  const skippedNote = skipped.length ? `（注意：${skipped.map((k) => ARTIFACT_KIND_LABELS[k]).join('、')}尚未认可，系经门禁跳过推进，可择机补认可。）` : '';
  const withNote = (s: string) => s + skippedNote;

  if (inDraftingOrEvidence) {
    return draftingNextStep(byKind, sectionDrafts, outlineSecs, ev, withNote);
  }
  if (furthest >= 2) {
    if (!has('argument')) return withNote('调用 get_reading_guide("project_argument")，搭建论证框架（机制可观察推论、2–4 个竞争性解释及排他检验、边界条件、案例选择逻辑）。');
    if (!approved('argument')) return withNote('向 Jasmine 展示论证框架，重点征询竞争性解释的排他检验与案例选择逻辑，确认后 approve。');
    if (!has('outline')) return withNote('调用 get_reading_guide("project_outline")，对齐目标期刊档案与修辞动作分布生成期刊化结构。');
    if (!approved('outline')) return withNote('向 Jasmine 展示期刊化结构（各节功能、修辞动作序列、字数、证据与引证槽位），确认后 approve。');
    return draftingNextStep(byKind, sectionDrafts, outlineSecs, ev, withNote);
  }
  if (furthest >= 1 && !approved('brief')) {
    // 版图已认可但立项卡未认可（跳过）——继续按选题推进
  } else if (!approved('brief')) return '向 Jasmine 复述立项卡（方向、目标期刊、偏好与立项强制外部权威检索计划），她明确确认后调用 review_project_artifact(approve) 并附她的原话。';
  if (has('topic_candidates') || draft('topic_card')) {
    if (draft('topic_card')) return withNote('向 Jasmine 展示选定题卡全文，她确认后 review_project_artifact(approve)。');
    return withNote('等待 Jasmine 从候选中选择（可合并/改写）；选定后整理为 topic_card 并 save_project_artifact(kind="topic_card")。');
  }
  if (!has('landscape')) {
    if (extScan && !extScan.completed) {
      return '立项强制动作：调用 get_reading_guide("project_topic") 与 list_trusted_sources，先围绕选题方向检索近 3–5 年外部权威政府政策/公报、顶级智库报告、核心期刊与官方/主流媒体报道，调用 save_project_external_scan 登记入账（顺藤摸瓜提取上游引用并标记付费墙边界文献提醒 Jasmine 补全文 PDF），再调用 build_topic_landscape(save_as_artifact=true)。';
    }
    return '调用 get_reading_guide("project_topic")，从方向中抽取 3–8 个检索关键词后调用 build_topic_landscape(save_as_artifact=true)。';
  }
  if (!approved('landscape')) {
    const pwTip =
      extScan && extScan.paywall_needed_count > 0
        ? `（含 ${extScan.paywall_needed_count} 条付费墙边界文献，务必明确提醒 Jasmine 是否补充全文 PDF 入库）`
        : '';
    return `向 Jasmine 汇报文献版图要点（库内覆盖度、近 3–5 年外部权威检索摸底${pwTip}、缺口信号、建议补读的未精读论文），她认可后 review_project_artifact(approve)。`;
  }
  if (!has('topic_candidates'))
    return '依据版图缺口信号与近 3–5 年外部权威经验动态生成 5–8 个候选选题，逐个调用 check_topic_novelty 查新，再 save_project_artifact(kind="topic_candidates") 并请 Jasmine 选择。';
  if (draft('topic_card') && !approved('topic_card')) return '向 Jasmine 展示选定题卡全文，她确认后 review_project_artifact(approve)。';
  if (!approved('topic_card')) return '等待 Jasmine 从候选中选择（可合并/改写）；选定后整理为 topic_card 并 save_project_artifact(kind="topic_card")。';
  if (!has('argument')) return '调用 get_reading_guide("project_argument")，搭建论证框架（机制可观察推论、2–4 个竞争性解释及排他检验、边界条件、案例选择逻辑）。';
  if (!approved('argument')) return '向 Jasmine 展示论证框架，重点征询竞争性解释的排他检验与案例选择逻辑，确认后 approve。';
  if (!has('outline')) return '调用 get_reading_guide("project_outline")，对齐目标期刊档案与修辞动作分布生成期刊化结构。';
  if (!approved('outline')) return '向 Jasmine 展示期刊化结构（各节功能、修辞动作序列、字数、证据与引证槽位），确认后 approve。';
  return draftingNextStep(byKind, sectionDrafts, outlineSecs, ev, withNote);
}

export async function getProjectState(db: D1Database, projectId: string) {
  const project = await getWritingProject(db, projectId);
  if (!project) return null;
  const headers = await listArtifactHeaders(db, projectId);
  const byKind = new Map<ArtifactKind, ArtifactHeader[]>();
  for (const h of headers) {
    const arr = byKind.get(h.kind) ?? [];
    arr.push(h);
    byKind.set(h.kind, arr);
  }

  // 目标期刊
  const targetJournals = [];
  for (const [i, jid] of project.target_journal_ids.entries()) {
    const b = await getJournalProfileBundle(db, jid, { include_stats: false });
    if (!b) continue;
    const p = b.current_profile;
    targetJournals.push({
      id: jid,
      name: b.journal.name_zh,
      role: i === 0 ? '主投' : '备投',
      tier: b.journal.tier,
      paper_count: b.journal.paper_count ?? 0,
      card_count: b.journal.card_count ?? 0,
      profile: p ? { version: p.version, review_status: p.review_status, summary: p.summary ? clip(p.summary, 400) : null } : null,
      citation_pattern_count: b.citation_patterns.length,
      warning: !p ? '该刊尚无风格档案，期刊化结构将缺少依据，建议先归纳期刊风格档案。' : p.review_status !== 'approved' ? '该刊风格档案尚未认可。' : null,
    });
  }

  // 门禁与陈旧检测
  const latestApprovedAt = (k: ArtifactKind) =>
    (byKind.get(k) ?? []).filter((a) => a.status === 'approved').map((a) => a.reviewed_at ?? a.updated_at).sort().pop() ?? null;
  const gates = [];
  for (const k of GATED_ORDER) {
    const g = await checkGate(db, projectId, k);
    const own = latestApprovedAt(k);
    const upstream = g.requires ? latestApprovedAt(g.requires.kind) : null;
    gates.push({
      ...g,
      stale: Boolean(own && upstream && upstream > own),
    });
  }

  const artifacts = SINGLETON_ORDER.filter((k) => byKind.has(k)).map((k) => {
    const list = byKind.get(k)!;
    const eff = list.find((a) => a.status === 'approved') ?? list.find((a) => a.status === 'draft') ?? null;
    return {
      kind: k,
      label: ARTIFACT_KIND_LABELS[k],
      effective: eff && { id: eff.id, version: eff.version, status: eff.status, warnings: eff.warnings, gate_override_reason: eff.gate_override_reason },
      versions: list.map((a) => ({ id: a.id, version: a.version, status: a.status, client: a.client, model: a.model, created_at: a.created_at, review_note: a.review_note })),
    };
  });

  const [outlineSecsRaw, externalScan, batchRes] = await Promise.all([
    readOutlineSectionsLite(db, projectId),
    summarizeProjectExternalScan(db, projectId),
    db.batch([
      db.prepare('SELECT id, author, kind, content, created_at FROM notes WHERE project_id = ? ORDER BY created_at DESC LIMIT 50').bind(projectId),
      db
        .prepare('SELECT id, client, goal, started_at, ended_at, summary, decisions, open_questions FROM reading_sessions WHERE project_id = ? ORDER BY started_at DESC LIMIT 5')
        .bind(projectId),
      db.prepare('SELECT count(*) AS n FROM external_radar_items WHERE project_id = ? OR project_id IS NULL').bind(projectId),
      db.prepare('SELECT section_key, status, count(*) AS n FROM evidence_items WHERE project_id = ? GROUP BY section_key, status').bind(projectId),
      db.prepare('SELECT count(*) AS n FROM project_attachments WHERE project_id = ?').bind(projectId),
      db
        .prepare(
          `SELECT id, version, status, warnings, content_json, created_at, reviewed_at
           FROM project_artifacts WHERE project_id = ? AND kind = 'manuscript' ORDER BY version DESC LIMIT 20`,
        )
        .bind(projectId),
    ]),
  ]);
  const outlineSecs = outlineSecsRaw ?? [];
  const [notesRes, sessRes, radarRes, evRes, attRes, msRes] = batchRes;

  const evRows = (evRes?.results ?? []) as { section_key: string | null; status: string; n: number }[];
  let evVerified = 0;
  let evExternal = 0;
  let evNeedsUser = 0;
  const evUsableBySec = new Map<string, number>();
  const evGapBySec = new Map<string, number>();
  for (const r of evRows) {
    if (r.status === 'verified') evVerified += r.n;
    else if (r.status === 'unverified_external') evExternal += r.n;
    else if (r.status === 'needs_user') evNeedsUser += r.n;
    if (r.section_key) {
      if (r.status === 'needs_user') evGapBySec.set(r.section_key, (evGapBySec.get(r.section_key) ?? 0) + r.n);
      else evUsableBySec.set(r.section_key, (evUsableBySec.get(r.section_key) ?? 0) + r.n);
    }
  }
  const evidenceSummary: EvidenceSummaryCounts = {
    total: evVerified + evExternal + evNeedsUser,
    verified: evVerified,
    unverified_external: evExternal,
    needs_user: evNeedsUser,
    attachment_count: ((attRes?.results?.[0] ?? {}) as { n?: number }).n ?? 0,
  };

  // 分节写作进度（按 outline 章节顺序排列，并兜底展示可能因大纲调整而脱节的历史分节稿）
  const sectionDraftList = byKind.get('section_draft') ?? [];
  const outlineApprovedAt = latestApprovedAt('outline');
  const seenKeys = new Set<string>();
  const sectionProgress = [];
  for (const sec of outlineSecs) {
    seenKeys.add(sec.section_key);
    const list = sectionDraftList.filter((a) => a.section_key === sec.section_key);
    const eff = list.find((a) => a.status === 'approved') ?? list.find((a) => a.status === 'draft') ?? null;
    const effTime = eff ? (eff.reviewed_at ?? eff.updated_at) : null;
    sectionProgress.push({
      section_key: sec.section_key,
      heading: sec.heading,
      word_budget: sec.word_budget,
      in_current_outline: true,
      evidence_usable_count: evUsableBySec.get(sec.section_key) ?? 0,
      evidence_gap_count: evGapBySec.get(sec.section_key) ?? 0,
      effective: eff && {
        id: eff.id,
        version: eff.version,
        status: eff.status,
        warnings: eff.warnings,
        stale: Boolean(eff.status === 'approved' && outlineApprovedAt && effTime && outlineApprovedAt > effTime),
      },
      versions: list.map((a) => ({
        id: a.id,
        version: a.version,
        status: a.status,
        client: a.client,
        model: a.model,
        created_at: a.created_at,
        review_note: a.review_note,
      })),
    });
  }
  for (const orphan of sectionDraftList) {
    if (!orphan.section_key || seenKeys.has(orphan.section_key)) continue;
    seenKeys.add(orphan.section_key);
    const list = sectionDraftList.filter((a) => a.section_key === orphan.section_key);
    const eff = list.find((a) => a.status === 'approved') ?? list.find((a) => a.status === 'draft') ?? null;
    sectionProgress.push({
      section_key: orphan.section_key,
      heading: `${orphan.section_key}（不在当前结构中）`,
      word_budget: null,
      in_current_outline: false,
      evidence_usable_count: evUsableBySec.get(orphan.section_key) ?? 0,
      evidence_gap_count: evGapBySec.get(orphan.section_key) ?? 0,
      effective: eff && { id: eff.id, version: eff.version, status: eff.status, warnings: eff.warnings, stale: true },
      versions: list.map((a) => ({
        id: a.id,
        version: a.version,
        status: a.status,
        client: a.client,
        model: a.model,
        created_at: a.created_at,
        review_note: a.review_note,
      })),
    });
  }

  const msRows = (msRes?.results ?? []) as {
    id: string;
    version: number;
    status: ArtifactStatus;
    warnings: string;
    content_json: string;
    created_at: string;
    reviewed_at: string | null;
  }[];
  const manuscriptExports = msRows.map((m) => {
    const cj = parseJson<Record<string, unknown>>(m.content_json, {});
    const cm = (cj.citation_mode ?? {}) as Record<string, unknown>;
    const bodyWords =
      typeof cj.body_word_count === 'number'
        ? cj.body_word_count
        : typeof cj.word_count === 'number'
          ? cj.word_count
          : null;
    const fnWords = typeof cj.footnote_word_count === 'number' ? cj.footnote_word_count : null;
    const totalWithFn =
      typeof cj.total_with_footnotes_word_count === 'number'
        ? cj.total_with_footnotes_word_count
        : bodyWords !== null && fnWords !== null
          ? bodyWords + fnWords
          : null;
    return {
      id: m.id,
      version: m.version,
      status: m.status,
      created_at: m.created_at,
      reviewed_at: m.reviewed_at,
      word_count: bodyWords,
      body_word_count: bodyWords,
      footnote_word_count: fnWords,
      total_with_footnotes_word_count: totalWithFn,
      footnote_count: typeof cj.footnote_count === 'number' ? cj.footnote_count : 0,
      bibliography_count: typeof cj.bibliography_count === 'number' ? cj.bibliography_count : 0,
      citation_mode: typeof cm.mode === 'string' ? cm.mode : null,
      citation_label: typeof cm.label === 'string' ? cm.label : null,
      has_docx: Boolean(cj.docx_r2_key),
      docx_size: typeof cj.docx_size === 'number' ? cj.docx_size : null,
      warnings: parseJson<string[]>(m.warnings, []),
      download_urls: {
        docx: `/api/projects/${projectId}/exports/${m.id}/file?format=docx`,
        md: `/api/projects/${projectId}/exports/${m.id}/file?format=md`,
      },
    };
  });

  return {
    project: { ...project, stage_label: PROJECT_STAGE_LABELS[project.current_stage] },
    target_journals: targetJournals,
    gates,
    artifacts,
    external_scan: externalScan,
    evidence_summary: evidenceSummary,
    section_progress: sectionProgress,
    manuscript_exports: manuscriptExports,
    next_step: nextStepText(byKind, outlineSecs, evidenceSummary, externalScan),
    project_notes: notesRes?.results ?? [],
    recent_sessions: sessRes?.results ?? [],
    radar_item_count: ((radarRes?.results?.[0] ?? {}) as { n?: number }).n ?? 0,
  };
}

// ---------------------------------------------------------------------------
// Markdown 渲染
// ---------------------------------------------------------------------------

export function renderBriefMd(
  title: string,
  b: {
    direction: string;
    target_journals: string[];
    preferences?: ProjectPreferences;
    user_quote?: string;
    external_research_mandate?: {
      year_window: number[];
      required_channels: string[];
      paywall_boundary_sources: string[];
      paywall_instruction: string;
    };
  },
): string {
  const p = b.preferences ?? {};
  const lines = [
    `# 立项卡：${title}`,
    '',
    `- **选题方向**：${b.direction}`,
    `- **目标期刊**：${b.target_journals.map((n, i) => `《${n}》${i === 0 ? '（主投）' : ''}`).join('、')}`,
  ];
  if (p.paradigm_preference) lines.push(`- **流派偏好**：${p.paradigm_preference}`);
  if (p.method_preference) lines.push(`- **方法偏好**：${p.method_preference}`);
  if (p.region_focus) lines.push(`- **区域聚焦**：${p.region_focus}`);
  if (p.word_target) lines.push(`- **目标篇幅**：约 ${p.word_target} 字`);
  if (p.deadline) lines.push(`- **计划截稿**：${p.deadline}`);
  if (p.avoid) lines.push(`- **明确不做**：${p.avoid}`);
  if (p.user_materials) lines.push(`- **可提供材料**：${p.user_materials}`);
  if (b.user_quote) lines.push('', `> Jasmine 原话：${b.user_quote}`);
  if (b.external_research_mandate) {
    const m = b.external_research_mandate;
    lines.push(
      '',
      `## 立项强制任务：近 3—5 年（${m.year_window[0]}—${m.year_window[1]}）外部权威检索与付费墙边界提醒`,
      ...m.required_channels.map((ch) => `- ${ch}`),
      `- **付费墙边界提醒**：${m.paywall_instruction}`,
    );
    if (m.paywall_boundary_sources.length > 0) {
      lines.push(`- **受控白名单付费墙信源**：${m.paywall_boundary_sources.join('、')}`);
    }
  }
  return lines.join('\n');
}
