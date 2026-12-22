import type { Actor } from '../env';
import { newId, nowIso, parseJson } from '../lib/util';
import type { Facet, ReviewStatus } from '../shared/constants';
import { activityStmt } from './activity';

export interface TermRow {
  id: string;
  facet: Facet;
  name: string;
  description: string | null;
  parent_id: string | null;
  aliases: string[];
  status: 'active' | 'proposed' | 'deprecated';
  created_by: 'user' | 'ai';
  client: string | null;
  usage_count?: number;
}

type RawTerm = Omit<TermRow, 'aliases'> & { aliases: string };
const toTerm = (r: RawTerm): TermRow => ({ ...r, aliases: parseJson<string[]>(r.aliases, []) });

export async function listTerms(
  db: D1Database,
  opts: { facet?: string; statuses?: string[] } = {},
): Promise<TermRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.facet) {
    where.push('t.facet = ?');
    params.push(opts.facet);
  }
  const statuses = opts.statuses ?? ['active'];
  where.push(`t.status IN (${statuses.map(() => '?').join(',')})`);
  params.push(...statuses);
  const { results } = await db
    .prepare(
      `SELECT t.*,
         ((SELECT count(*) FROM paper_tags pt WHERE pt.term_id = t.id) +
          (SELECT count(*) FROM theory_models tm WHERE tm.paradigm_term_id = t.id) +
          (SELECT count(*) FROM style_cards sc WHERE sc.move_term_id = t.id)) AS usage_count
       FROM taxonomy_terms t WHERE ${where.join(' AND ')} ORDER BY t.facet, t.id`,
    )
    .bind(...params)
    .all<RawTerm>();
  return results.map(toTerm);
}

export async function getTerm(db: D1Database, id: string): Promise<TermRow | null> {
  const r = await db.prepare('SELECT * FROM taxonomy_terms WHERE id = ?').bind(id).first<RawTerm>();
  return r ? toTerm(r) : null;
}

/** 按名称或别名查找词条（同一 facet 内）。 */
export async function findTerm(db: D1Database, facet: string, name: string): Promise<TermRow | null> {
  const n = name.trim();
  const exact = await db
    .prepare('SELECT * FROM taxonomy_terms WHERE facet = ? AND name = ?')
    .bind(facet, n)
    .first<RawTerm>();
  if (exact) return toTerm(exact);
  const viaAlias = await db
    .prepare(
      `SELECT t.* FROM taxonomy_terms t, json_each(t.aliases) a
       WHERE t.facet = ? AND a.value = ? LIMIT 1`,
    )
    .bind(facet, n)
    .first<RawTerm>();
  return viaAlias ? toTerm(viaAlias) : null;
}

export async function createTerm(
  db: D1Database,
  p: { facet: Facet; name: string; description?: string | null; parent_id?: string | null; aliases?: string[] },
  status: 'active' | 'proposed',
  actor: Actor,
): Promise<string> {
  const id = newId('tm');
  const now = nowIso();
  await db.batch([
    db
      .prepare(
        `INSERT INTO taxonomy_terms (id, facet, name, description, parent_id, aliases, status, created_by, client, model, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        p.facet,
        p.name.trim(),
        p.description ?? null,
        p.parent_id ?? null,
        JSON.stringify(p.aliases ?? []),
        status,
        actor.actor,
        actor.client,
        actor.model ?? null,
        now,
        now,
      ),
    activityStmt(db, actor, {
      action: status === 'proposed' ? 'propose' : 'create',
      entity_type: 'term',
      entity_id: id,
      summary: `${p.facet}: ${p.name}`,
    }),
  ]);
  return id;
}

export async function updateTerm(
  db: D1Database,
  id: string,
  patch: { name?: string; description?: string | null; aliases?: string[]; status?: string; parent_id?: string | null },
  actor: Actor,
): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.name !== undefined) (sets.push('name = ?'), params.push(patch.name.trim()));
  if (patch.description !== undefined) (sets.push('description = ?'), params.push(patch.description));
  if (patch.aliases !== undefined) (sets.push('aliases = ?'), params.push(JSON.stringify(patch.aliases)));
  if (patch.status !== undefined) (sets.push('status = ?'), params.push(patch.status));
  if (patch.parent_id !== undefined) (sets.push('parent_id = ?'), params.push(patch.parent_id));
  if (!sets.length) return;
  sets.push('updated_at = ?');
  params.push(nowIso());
  await db.batch([
    db.prepare(`UPDATE taxonomy_terms SET ${sets.join(', ')} WHERE id = ?`).bind(...params, id),
    activityStmt(db, actor, { action: 'update', entity_type: 'term', entity_id: id, diff: patch }),
  ]);
}

// ---------------------------------------------------------------------------
// 论文标签
// ---------------------------------------------------------------------------

export interface PaperTag {
  term_id: string;
  facet: Facet;
  name: string;
  source: 'user' | 'ai';
  review_status: ReviewStatus;
}

export async function listPaperTags(db: D1Database, paperId: string): Promise<PaperTag[]> {
  const { results } = await db
    .prepare(
      `SELECT pt.term_id, t.facet, t.name, pt.source, pt.review_status
       FROM paper_tags pt JOIN taxonomy_terms t ON t.id = pt.term_id
       WHERE pt.paper_id = ? ORDER BY t.facet, t.name`,
    )
    .bind(paperId)
    .all<PaperTag>();
  return results;
}

export async function addPaperTags(
  db: D1Database,
  paperId: string,
  termIds: string[],
  actor: Actor,
): Promise<void> {
  if (!termIds.length) return;
  const now = nowIso();
  const source = actor.actor === 'user' ? 'user' : 'ai';
  const review = actor.actor === 'user' ? 'approved' : 'draft';
  const stmts = termIds.map((tid) =>
    db
      .prepare(
        `INSERT INTO paper_tags (paper_id, term_id, source, client, review_status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (paper_id, term_id) DO NOTHING`,
      )
      .bind(paperId, tid, source, actor.client, review, now),
  );
  stmts.push(
    activityStmt(db, actor, { action: 'tag', entity_type: 'paper', entity_id: paperId, diff: { add: termIds } }),
  );
  await db.batch(stmts);
}

export async function removePaperTag(db: D1Database, paperId: string, termId: string, actor: Actor): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM paper_tags WHERE paper_id = ? AND term_id = ?').bind(paperId, termId),
    activityStmt(db, actor, { action: 'untag', entity_type: 'paper', entity_id: paperId, diff: { remove: termId } }),
  ]);
}

export async function reviewPaperTag(
  db: D1Database,
  paperId: string,
  termId: string,
  status: ReviewStatus,
  actor: Actor,
): Promise<void> {
  await db.batch([
    db.prepare('UPDATE paper_tags SET review_status = ? WHERE paper_id = ? AND term_id = ?').bind(status, paperId, termId),
    activityStmt(db, actor, {
      action: status === 'approved' ? 'approve' : status === 'rejected' ? 'reject' : 'update',
      entity_type: 'paper_tag',
      entity_id: `${paperId}:${termId}`,
    }),
  ]);
}
