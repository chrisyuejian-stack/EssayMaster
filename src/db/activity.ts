import type { Actor } from '../env';
import { clip, newId, nowIso } from '../lib/util';

export interface ActivityEntry {
  action: string;
  entity_type: string;
  entity_id?: string | null;
  summary?: string;
  diff?: unknown;
}

/** 构造一条活动日志语句（可放进 batch）。 */
export function activityStmt(db: D1Database, actor: Actor, e: ActivityEntry): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO activity_log (id, ts, actor, client, model, action, entity_type, entity_id, summary, diff)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      newId('act'),
      nowIso(),
      actor.actor,
      actor.client,
      actor.model ?? null,
      e.action,
      e.entity_type,
      e.entity_id ?? null,
      e.summary ? clip(e.summary, 300) : null,
      e.diff === undefined ? null : JSON.stringify(e.diff),
    );
}

export async function logActivity(db: D1Database, actor: Actor, e: ActivityEntry): Promise<void> {
  await activityStmt(db, actor, e).run();
}

export async function listActivity(
  db: D1Database,
  opts: { limit?: number; offset?: number; entity_type?: string; entity_id?: string; client?: string },
) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.entity_type) {
    where.push('entity_type = ?');
    params.push(opts.entity_type);
  }
  if (opts.entity_id) {
    where.push('entity_id = ?');
    params.push(opts.entity_id);
  }
  if (opts.client) {
    where.push('client = ?');
    params.push(opts.client);
  }
  const sql = `SELECT * FROM activity_log ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
               ORDER BY ts DESC LIMIT ? OFFSET ?`;
  const { results } = await db
    .prepare(sql)
    .bind(...params, Math.min(opts.limit ?? 50, 200), opts.offset ?? 0)
    .all();
  return results;
}
