import type { Actor } from '../env';
import { clip, newId, nowIso, parseJson } from '../lib/util';
import { ARTIFACT_CONTENT_SCHEMAS, type ProjectPreferences } from '../schemas';
import {
  ARTIFACT_GATES,
  ARTIFACT_KIND_LABELS,
  ARTIFACT_STAGE,
  PROJECT_STAGES,
  PROJECT_STAGE_LABELS,
  type ArtifactKind,
  type ArtifactStatus,
  type P4AArtifactKind,
  type ProjectStage,
  type ProjectStatus,
} from '../shared/constants';
import { activityStmt } from './activity';
import { getJournal, getJournalProfileBundle } from './journals';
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
}
type RawProject = Omit<WritingProjectRow, 'target_journal_ids' | 'preferences'> & { target_journal_ids: string; preferences: string };
const toProject = (r: RawProject): WritingProjectRow => ({
  ...r,
  target_journal_ids: parseJson<string[]>(r.target_journal_ids, []),
  preferences: parseJson<ProjectPreferences>(r.preferences, {}),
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
  const id = newId('wp');
  const now = nowIso();
  const title = (input.title?.trim() || clip(input.direction, 60)).trim();
  const prefs = input.preferences ?? {};
  const briefJson = {
    direction: input.direction,
    target_journals: journals.map((j) => j.name_zh),
    preferences: prefs,
    ...(input.user_quote ? { user_quote: input.user_quote } : {}),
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
  return { project: (await getWritingProject(db, id))!, brief: (await getArtifact(db, briefId))! };
}

export async function updateWritingProject(
  db: D1Database,
  id: string,
  patch: { title?: string; status?: ProjectStatus; preferences?: ProjectPreferences },
  actor: Actor,
): Promise<WritingProjectRow> {
  const cur = await getWritingProject(db, id);
  if (!cur) throw new DomainValidationError('not_found', `写作项目 ${id} 不存在。`);
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.title !== undefined) (sets.push('title = ?'), params.push(patch.title));
  if (patch.status !== undefined) (sets.push('status = ?'), params.push(patch.status));
  if (patch.preferences !== undefined) (sets.push('preferences = ?'), params.push(JSON.stringify({ ...cur.preferences, ...patch.preferences })));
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

export async function checkGate(db: D1Database, projectId: string, kind: ArtifactKind): Promise<GateStatus> {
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
  kind: P4AArtifactKind;
  section_key?: string | null;
  content_md: string;
  content_json: Record<string, unknown>;
  /** 传入时原地更新该草稿（仅限 draft） */
  artifact_id?: string | null;
  /** Jasmine 明确授权跳过门禁时的原话 */
  skip_gate_reason?: string | null;
  session_id?: string | null;
  extra_warnings?: string[];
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

async function validateArtifactContent(
  db: D1Database,
  kind: P4AArtifactKind,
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
      .prepare("SELECT name, aliases FROM taxonomy_terms WHERE facet = 'rhetorical_move' AND status = 'active'")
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

  const hits = TEMPLATE_PHRASES.filter((p) => md.includes(p));
  if (/首先[\s\S]{0,400}其次/.test(md)) hits.push('首先……其次');
  if (hits.length) warnings.push(`content_md 含模板腔：${hits.join('、')}`);
  return { content, warnings };
}

export async function saveProjectArtifact(db: D1Database, input: SaveArtifactInput, actor: Actor) {
  const project = await getWritingProject(db, input.project_id);
  if (!project) throw new DomainValidationError('not_found', `写作项目 ${input.project_id} 不存在。`);
  const sectionKey = input.section_key?.trim() || null;
  const { content, warnings } = await validateArtifactContent(db, input.kind, input.content_json, input.content_md);
  warnings.push(...(input.extra_warnings ?? []));
  const now = nowIso();

  // 原地更新草稿
  if (input.artifact_id) {
    const cur = await getArtifact(db, input.artifact_id);
    if (!cur || cur.project_id !== project.id) throw new DomainValidationError('not_found', `产物 ${input.artifact_id} 不存在或不属于该项目。`);
    if (cur.kind !== input.kind) throw new DomainValidationError('invalid_content', `产物 ${cur.id} 类型为 ${cur.kind}，与 ${input.kind} 不符。`);
    if (cur.status !== 'draft') {
      throw new DomainValidationError(
        cur.status === 'approved' ? 'already_approved' : 'invalid_status',
        `产物 ${cur.id} 状态为「${cur.status}」，不可原地修改；请不传 artifact_id 以提交新版本。`,
      );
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
        summary: `${project.title}｜${ARTIFACT_KIND_LABELS[input.kind]} v${cur.version}（原地修订草稿）`,
      }),
    ]);
    return { artifact: (await getArtifact(db, cur.id))!, gate_skipped: false, created: false };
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

  const next = await db
    .prepare(
      `SELECT coalesce(max(version), 0) + 1 AS v FROM project_artifacts WHERE project_id = ? AND kind = ? AND coalesce(section_key, '') = ?`,
    )
    .bind(project.id, input.kind, sectionKey ?? '')
    .first<{ v: number }>();
  const version = next?.v ?? 1;
  const id = newId('pa');
  const status: ArtifactStatus = actor.actor === 'user' ? 'approved' : 'draft';
  const targetStage = ARTIFACT_STAGE[input.kind];
  const newStage = stageIdx(targetStage) > stageIdx(project.current_stage) ? targetStage : project.current_stage;
  const gateSkipped = !gate.open && Boolean(skip);

  const stmts = [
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
  ];
  await db.batch(stmts);
  return { artifact: (await getArtifact(db, id))!, gate_skipped: gateSkipped, created: true };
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
  if (art.status === 'approved' && input.decision === 'reject' && !input.overwrite_approved) {
    throw new DomainValidationError('already_approved', `产物 ${id} 已被认可；如 Jasmine 明确要求撤销，请传 overwrite_approved=true。`);
  }
  if (art.status === 'superseded' && input.decision === 'approve' && !input.overwrite_approved) {
    throw new DomainValidationError('invalid_status', `产物 ${id} 已被新版取代；如需回滚到此版本，请经 Jasmine 授权后传 overwrite_approved=true。`);
  }
  const now = nowIso();
  const reviewer = actor.actor === 'user' ? `user(${actor.client})` : `user(经 ${actor.client} 转达)`;
  const stmts: D1PreparedStatement[] = [];
  const newStatus: ArtifactStatus = input.decision === 'approve' ? 'approved' : 'rejected';
  stmts.push(
    db
      .prepare('UPDATE project_artifacts SET status = ?, review_note = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?')
      .bind(newStatus, input.note ?? null, reviewer, now, now, id),
  );
  let stage = project.current_stage;
  if (input.decision === 'approve') {
    // 同类同节其他已认可版本、以及更早的草稿 → superseded
    stmts.push(
      db
        .prepare(
          `UPDATE project_artifacts SET status = 'superseded', updated_at = ?
           WHERE project_id = ? AND kind = ? AND coalesce(section_key, '') = ? AND id != ?
             AND (status = 'approved' OR (status = 'draft' AND version < ?))`,
        )
        .bind(now, art.project_id, art.kind, art.section_key ?? '', id, art.version),
    );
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
    const after = STAGE_AFTER_APPROVE[art.kind];
    if (after && stageIdx(after) > stageIdx(stage)) stage = after;
  }
  stmts.push(db.prepare('UPDATE writing_projects SET current_stage = ?, updated_at = ? WHERE id = ?').bind(stage, now, project.id));
  stmts.push(
    activityStmt(db, actor, {
      action: input.decision === 'approve' ? 'approve' : 'reject',
      entity_type: 'project_artifact',
      entity_id: id,
      summary: `${project.title}｜${ARTIFACT_KIND_LABELS[art.kind]} v${art.version}${input.note ? `｜${input.note}` : ''}`,
    }),
  );
  await db.batch(stmts);
  return { artifact: (await getArtifact(db, id))!, project_stage: stage };
}

// ---------------------------------------------------------------------------
// 项目全景状态
// ---------------------------------------------------------------------------

const GATED_ORDER: ArtifactKind[] = ['brief', 'landscape', 'topic_candidates', 'topic_card', 'argument', 'outline'];

function nextStepText(byKind: Map<ArtifactKind, ArtifactHeader[]>): string {
  const has = (k: ArtifactKind, s?: ArtifactStatus) => (byKind.get(k) ?? []).some((a) => (s ? a.status === s : a.status === 'draft' || a.status === 'approved'));
  const approved = (k: ArtifactKind) => has(k, 'approved');
  const draft = (k: ArtifactKind) => has(k, 'draft');
  // 从最远阶段倒推：若下游已认可（上游经 Jasmine 明确跳过门禁），以下游为准，并提示未认可的上游。
  const order: ArtifactKind[] = ['brief', 'landscape', 'topic_card', 'argument', 'outline'];
  let furthest = -1;
  order.forEach((k, i) => {
    if (approved(k)) furthest = i;
  });
  const skipped = order.slice(0, Math.max(furthest, 0)).filter((k) => !approved(k));
  const skippedNote = skipped.length ? `（注意：${skipped.map((k) => ARTIFACT_KIND_LABELS[k]).join('、')}尚未认可，系经门禁跳过推进，可择机补认可。）` : '';
  const withNote = (s: string) => s + skippedNote;
  if (furthest >= 2) {
    if (!has('argument')) return withNote('调用 get_reading_guide("project_argument")，搭建论证框架（机制可观察推论、2–4 个竞争性解释及排他检验、边界条件、案例选择逻辑）。');
    if (!approved('argument')) return withNote('向 Jasmine 展示论证框架，重点征询竞争性解释的排他检验与案例选择逻辑，确认后 approve。');
    if (!has('outline')) return withNote('调用 get_reading_guide("project_outline")，对齐目标期刊档案与修辞动作分布生成期刊化结构。');
    if (!approved('outline')) return withNote('向 Jasmine 展示期刊化结构（各节功能、修辞动作序列、字数、证据与引证槽位），确认后 approve。');
    return withNote('P4-A（S0–S4）已全部认可。证据台账与分节成文（P4-B）尚未开放，可先按结构中的证据槽位整理材料。');
  }
  if (furthest >= 1 && !approved('brief')) {
    // 版图已认可但立项卡未认可（跳过）——继续按选题推进
  } else if (!approved('brief')) return '向 Jasmine 复述立项卡（方向、目标期刊、偏好），她明确确认后调用 review_project_artifact(approve) 并附她的原话。';
  if (has('topic_candidates') || draft('topic_card')) {
    if (draft('topic_card')) return withNote('向 Jasmine 展示选定题卡全文，她确认后 review_project_artifact(approve)。');
    return withNote('等待 Jasmine 从候选中选择（可合并/改写）；选定后整理为 topic_card 并 save_project_artifact(kind="topic_card")。');
  }
  if (!has('landscape'))
    return '调用 get_reading_guide("project_topic")，从方向中抽取 3–8 个检索关键词后调用 build_topic_landscape(save_as_artifact=true)。';
  if (!approved('landscape')) return '向 Jasmine 汇报文献版图要点（覆盖度、缺口信号、建议补读的未精读论文），她认可后 review_project_artifact(approve)。';
  if (!has('topic_candidates'))
    return '依据版图缺口信号生成 5–8 个候选选题，逐个调用 check_topic_novelty 查新，再 save_project_artifact(kind="topic_candidates") 并请 Jasmine 选择。';
  if (draft('topic_card') && !approved('topic_card')) return '向 Jasmine 展示选定题卡全文，她确认后 review_project_artifact(approve)。';
  if (!approved('topic_card')) return '等待 Jasmine 从候选中选择（可合并/改写）；选定后整理为 topic_card 并 save_project_artifact(kind="topic_card")。';
  if (!has('argument')) return '调用 get_reading_guide("project_argument")，搭建论证框架（机制可观察推论、2–4 个竞争性解释及排他检验、边界条件、案例选择逻辑）。';
  if (!approved('argument')) return '向 Jasmine 展示论证框架，重点征询竞争性解释的排他检验与案例选择逻辑，确认后 approve。';
  if (!has('outline')) return '调用 get_reading_guide("project_outline")，对齐目标期刊档案与修辞动作分布生成期刊化结构。';
  if (!approved('outline')) return '向 Jasmine 展示期刊化结构（各节功能、修辞动作序列、字数、证据与引证槽位），确认后 approve。';
  return 'P4-A（S0–S4）已全部认可。证据台账与分节成文（P4-B）尚未开放，可先按结构中的证据槽位整理材料。';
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

  const artifacts = GATED_ORDER.filter((k) => byKind.has(k)).map((k) => {
    const list = byKind.get(k)!;
    const eff = list.find((a) => a.status === 'approved') ?? list.find((a) => a.status === 'draft') ?? null;
    return {
      kind: k,
      label: ARTIFACT_KIND_LABELS[k],
      effective: eff && { id: eff.id, version: eff.version, status: eff.status, warnings: eff.warnings, gate_override_reason: eff.gate_override_reason },
      versions: list.map((a) => ({ id: a.id, version: a.version, status: a.status, client: a.client, model: a.model, created_at: a.created_at, review_note: a.review_note })),
    };
  });

  const [notesRes, sessRes, radarRes] = await db.batch([
    db.prepare('SELECT id, author, kind, content, created_at FROM notes WHERE project_id = ? ORDER BY created_at DESC LIMIT 50').bind(projectId),
    db
      .prepare('SELECT id, client, goal, started_at, ended_at, summary, decisions, open_questions FROM reading_sessions WHERE project_id = ? ORDER BY started_at DESC LIMIT 5')
      .bind(projectId),
    db.prepare('SELECT count(*) AS n FROM external_radar_items WHERE project_id = ? OR project_id IS NULL').bind(projectId),
  ]);

  return {
    project: { ...project, stage_label: PROJECT_STAGE_LABELS[project.current_stage] },
    target_journals: targetJournals,
    gates,
    artifacts,
    next_step: nextStepText(byKind),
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
  b: { direction: string; target_journals: string[]; preferences?: ProjectPreferences; user_quote?: string },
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
  return lines.join('\n');
}
