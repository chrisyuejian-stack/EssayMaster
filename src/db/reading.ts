import type { Actor } from '../env';
import { newId, nowIso, parseJson } from '../lib/util';
import type { NoteKind, NoteTarget, ReviewStatus } from '../shared/constants';
import type { AnalysisInput } from '../schemas';
import { activityStmt } from './activity';

// ---------------------------------------------------------------------------
// 分拣与论证
// ---------------------------------------------------------------------------

export interface AnalysisRow {
  paper_id: string;
  core_question: string | null;
  core_argument: string | null;
  research_design: string | null;
  contributions: string[];
  limitations: string | null;
  section_outline: { heading: string; section_type?: string; pdf_page_start: number; pdf_page_end: number }[];
  created_by: 'user' | 'ai';
  client: string | null;
  model: string | null;
  review_status: ReviewStatus;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
}

type RawAnalysis = Omit<AnalysisRow, 'contributions' | 'section_outline'> & { contributions: string; section_outline: string };

export async function getAnalysis(db: D1Database, paperId: string): Promise<AnalysisRow | null> {
  const r = await db.prepare('SELECT * FROM paper_analysis WHERE paper_id = ?').bind(paperId).first<RawAnalysis>();
  if (!r) return null;
  return {
    ...r,
    contributions: parseJson(r.contributions, []),
    section_outline: parseJson(r.section_outline, []),
  };
}

/** 写入或合并更新分拣结果。AI 写入后重置为草稿，用户写入直接认可。 */
export async function upsertAnalysis(db: D1Database, paperId: string, input: AnalysisInput, actor: Actor): Promise<void> {
  const existing = await getAnalysis(db, paperId);
  const now = nowIso();
  const merged = {
    core_question: input.core_question ?? existing?.core_question ?? null,
    core_argument: input.core_argument ?? existing?.core_argument ?? null,
    research_design: input.research_design ?? existing?.research_design ?? null,
    contributions: input.contributions ?? existing?.contributions ?? [],
    limitations: input.limitations ?? existing?.limitations ?? null,
    section_outline: input.section_outline ?? existing?.section_outline ?? [],
  };
  const review: ReviewStatus = actor.actor === 'user' ? 'approved' : 'draft';
  await db.batch([
    db
      .prepare(
        `INSERT INTO paper_analysis (paper_id, core_question, core_argument, research_design, contributions, limitations,
                                     section_outline, created_by, client, model, review_status, created_at, updated_at, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (paper_id) DO UPDATE SET
           core_question = excluded.core_question, core_argument = excluded.core_argument,
           research_design = excluded.research_design, contributions = excluded.contributions,
           limitations = excluded.limitations, section_outline = excluded.section_outline,
           created_by = excluded.created_by, client = excluded.client, model = excluded.model,
           review_status = excluded.review_status, updated_at = excluded.updated_at, reviewed_at = excluded.reviewed_at`,
      )
      .bind(
        paperId,
        merged.core_question,
        merged.core_argument,
        merged.research_design,
        JSON.stringify(merged.contributions),
        merged.limitations,
        JSON.stringify(merged.section_outline),
        actor.actor,
        actor.client,
        actor.model ?? null,
        review,
        existing?.created_at ?? now,
        now,
        review === 'approved' ? now : null,
      ),
    activityStmt(db, actor, {
      action: existing ? 'update' : 'create',
      entity_type: 'paper_analysis',
      entity_id: paperId,
      diff: input,
    }),
  ]);
}

export async function reviewAnalysis(db: D1Database, paperId: string, status: ReviewStatus, actor: Actor): Promise<void> {
  const now = nowIso();
  await db.batch([
    db
      .prepare('UPDATE paper_analysis SET review_status = ?, reviewed_at = ?, updated_at = ? WHERE paper_id = ?')
      .bind(status, now, now, paperId),
    activityStmt(db, actor, {
      action: status === 'approved' ? 'approve' : status === 'rejected' ? 'reject' : 'update',
      entity_type: 'paper_analysis',
      entity_id: paperId,
    }),
  ]);
}

// ---------------------------------------------------------------------------
// 笔记
// ---------------------------------------------------------------------------

export interface NoteRow {
  id: string;
  target_type: NoteTarget;
  target_id: string | null;
  author: 'user' | 'ai';
  kind: NoteKind;
  content: string;
  session_id: string | null;
  client: string | null;
  created_at: string;
}

export async function addNote(
  db: D1Database,
  p: {
    target_type: NoteTarget;
    target_id?: string | null;
    author: 'user' | 'ai';
    kind: NoteKind;
    content: string;
    session_id?: string | null;
    project_id?: string | null;
  },
  actor: Actor,
): Promise<string> {
  const id = newId('nt');
  await db.batch([
    db
      .prepare(
        `INSERT INTO notes (id, target_type, target_id, author, kind, content, session_id, client, created_at, project_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, p.target_type, p.target_id ?? null, p.author, p.kind, p.content, p.session_id ?? null, actor.client, nowIso(), p.project_id ?? null),
    activityStmt(db, actor, {
      action: 'note',
      entity_type: p.project_id && p.target_type === 'general' ? 'writing_project' : p.target_type,
      entity_id: p.project_id && p.target_type === 'general' ? p.project_id : (p.target_id ?? null),
      summary: `[${p.author}/${p.kind}] ${p.content}`,
    }),
  ]);
  return id;
}

export async function listNotes(
  db: D1Database,
  opts: { target_type?: string; target_id?: string; session_id?: string; limit?: number },
): Promise<NoteRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.target_type) (where.push('target_type = ?'), params.push(opts.target_type));
  if (opts.target_id) (where.push('target_id = ?'), params.push(opts.target_id));
  if (opts.session_id) (where.push('session_id = ?'), params.push(opts.session_id));
  const { results } = await db
    .prepare(`SELECT * FROM notes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`)
    .bind(...params, Math.min(opts.limit ?? 100, 500))
    .all<NoteRow>();
  return results;
}

export async function deleteNote(db: D1Database, id: string, actor: Actor): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM notes WHERE id = ?').bind(id),
    activityStmt(db, actor, { action: 'delete', entity_type: 'note', entity_id: id }),
  ]);
}

// ---------------------------------------------------------------------------
// 阅读会话
// ---------------------------------------------------------------------------

export interface SessionRow {
  id: string;
  client: string | null;
  model: string | null;
  goal: string | null;
  started_at: string;
  ended_at: string | null;
  paper_ids: string[];
  summary: string | null;
  decisions: string | null;
  open_questions: string | null;
}

type RawSession = Omit<SessionRow, 'paper_ids'> & { paper_ids: string };
const toSession = (r: RawSession): SessionRow => ({ ...r, paper_ids: parseJson(r.paper_ids, []) });

export async function startSession(
  db: D1Database,
  goal: string | null,
  paperIds: string[],
  actor: Actor,
  projectId: string | null = null,
): Promise<string> {
  const id = newId('ss');
  await db.batch([
    db
      .prepare(
        'INSERT INTO reading_sessions (id, client, model, goal, started_at, paper_ids, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(id, actor.client, actor.model ?? null, goal, nowIso(), JSON.stringify(paperIds), projectId),
    activityStmt(db, actor, { action: 'start', entity_type: 'session', entity_id: id, summary: goal ?? '' }),
  ]);
  return id;
}

export async function endSession(
  db: D1Database,
  id: string,
  p: { summary: string; decisions?: string | null; open_questions?: string | null; paper_ids?: string[] },
  actor: Actor,
): Promise<boolean> {
  const cur = await db.prepare('SELECT * FROM reading_sessions WHERE id = ?').bind(id).first<RawSession>();
  if (!cur) return false;
  const paperIds = p.paper_ids ?? parseJson<string[]>(cur.paper_ids, []);
  await db.batch([
    db
      .prepare(
        `UPDATE reading_sessions SET ended_at = ?, summary = ?, decisions = ?, open_questions = ?, paper_ids = ? WHERE id = ?`,
      )
      .bind(nowIso(), p.summary, p.decisions ?? null, p.open_questions ?? null, JSON.stringify(paperIds), id),
    activityStmt(db, actor, { action: 'end', entity_type: 'session', entity_id: id, summary: p.summary }),
  ]);
  return true;
}

export async function listSessions(db: D1Database, limit = 20): Promise<SessionRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM reading_sessions ORDER BY started_at DESC LIMIT ?')
    .bind(Math.min(limit, 100))
    .all<RawSession>();
  return results.map(toSession);
}

/** 最近一次已结束的会话（用于新会话开场时接续遗留问题）。 */
export async function lastEndedSession(db: D1Database): Promise<SessionRow | null> {
  const r = await db
    .prepare('SELECT * FROM reading_sessions WHERE ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1')
    .first<RawSession>();
  return r ? toSession(r) : null;
}
