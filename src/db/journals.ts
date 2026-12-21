import type { Actor } from '../env';
import { newId, nowIso } from '../lib/util';
import type { z } from 'zod';
import type { journalPayloadSchema } from '../schemas';
import { activityStmt } from './activity';

export interface JournalRow {
  id: string;
  name_zh: string;
  name_en: string | null;
  language: 'zh' | 'en';
  tier: string;
  tier_list_version: string | null;
  journal_group: string | null;
  sponsor: string | null;
  citation_style: string | null;
  submission_notes: string | null;
  created_at: string;
  updated_at: string;
  paper_count?: number;
}

export async function listJournals(db: D1Database, opts: { tier?: string; group?: string } = {}): Promise<JournalRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.tier) {
    where.push('j.tier = ?');
    params.push(opts.tier);
  }
  if (opts.group) {
    where.push('j.journal_group = ?');
    params.push(opts.group);
  }
  const { results } = await db
    .prepare(
      `SELECT j.*, (SELECT count(*) FROM papers p WHERE p.journal_id = j.id) AS paper_count
       FROM journals j ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY j.language DESC, CASE j.tier WHEN 'CSSCI' THEN 0 WHEN 'CSSCI_EXT' THEN 1 WHEN 'SSCI' THEN 2 ELSE 3 END, j.id`,
    )
    .bind(...params)
    .all<JournalRow>();
  return results;
}

export async function getJournal(db: D1Database, id: string): Promise<JournalRow | null> {
  return db.prepare('SELECT * FROM journals WHERE id = ?').bind(id).first<JournalRow>();
}

/** 按中文名或英文名（忽略大小写、书名号）查找期刊。 */
export async function findJournalByName(db: D1Database, name: string): Promise<JournalRow | null> {
  const n = name.replace(/[《》<>]/g, '').trim();
  if (!n) return null;
  return db
    .prepare('SELECT * FROM journals WHERE name_zh = ?1 OR lower(name_en) = lower(?1) OR lower(name_zh) = lower(?1) LIMIT 1')
    .bind(n)
    .first<JournalRow>();
}

type JournalPayload = z.infer<typeof journalPayloadSchema>;

export async function createJournal(db: D1Database, p: JournalPayload, actor: Actor): Promise<string> {
  const id = newId('jn');
  const now = nowIso();
  await db.batch([
    db
      .prepare(
        `INSERT INTO journals (id, name_zh, name_en, language, tier, tier_list_version, journal_group, sponsor,
                               citation_style, submission_notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        p.name_zh,
        p.name_en ?? null,
        p.language,
        p.tier,
        p.tier_list_version ?? null,
        p.journal_group ?? null,
        p.sponsor ?? null,
        p.citation_style ?? null,
        p.submission_notes ?? null,
        now,
        now,
      ),
    activityStmt(db, actor, { action: 'create', entity_type: 'journal', entity_id: id, summary: p.name_zh }),
  ]);
  return id;
}

const JOURNAL_FIELDS = [
  'name_zh',
  'name_en',
  'language',
  'tier',
  'tier_list_version',
  'journal_group',
  'sponsor',
  'citation_style',
  'submission_notes',
] as const;

export async function updateJournal(db: D1Database, id: string, patch: Partial<JournalPayload>, actor: Actor): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const f of JOURNAL_FIELDS) {
    if (patch[f] !== undefined) {
      sets.push(`${f} = ?`);
      params.push(patch[f]);
    }
  }
  if (!sets.length) return;
  sets.push('updated_at = ?');
  params.push(nowIso());
  await db.batch([
    db.prepare(`UPDATE journals SET ${sets.join(', ')} WHERE id = ?`).bind(...params, id),
    activityStmt(db, actor, { action: 'update', entity_type: 'journal', entity_id: id, diff: patch }),
  ]);
}
