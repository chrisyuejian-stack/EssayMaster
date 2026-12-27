import type { Actor, Env } from '../env';
import { d1LikePattern, newId, nowIso, parseJson } from '../lib/util';
import type { PaperStatus } from '../shared/constants';
import { PAPER_STATUSES } from '../shared/constants';
import type { BibliographicPatch, CreatePaperInput, PageInput } from '../schemas';
import { activityStmt } from './activity';

export interface Author {
  name: string;
  affiliation?: string | null;
}

export interface PaperRow {
  id: string;
  file_sha256: string;
  title: string;
  title_en: string | null;
  subtitle: string | null;
  authors: Author[];
  journal_id: string | null;
  journal_name: string | null;
  pub_year: number | null;
  volume: string | null;
  issue: string | null;
  page_start: string | null;
  page_end: string | null;
  doi: string | null;
  clc_code: string | null;
  fund: string | null;
  keywords: string[];
  abstract: string | null;
  language: 'zh' | 'en';
  page_count: number;
  printed_page_offset: number | null;
  r2_key: string | null;
  file_size: number | null;
  status: PaperStatus;
  status_updated_at: string;
  created_at: string;
  updated_at: string;
}

type RawPaper = Omit<PaperRow, 'authors' | 'keywords'> & { authors: string; keywords: string };
const toPaper = (r: RawPaper): PaperRow => ({
  ...r,
  authors: parseJson<Author[]>(r.authors, []),
  keywords: parseJson<string[]>(r.keywords, []),
});

const SELECT_PAPER = `SELECT p.*, j.name_zh AS journal_name FROM papers p LEFT JOIN journals j ON j.id = p.journal_id`;

export async function findPaperBySha(db: D1Database, sha: string): Promise<{ id: string; title: string; status: string } | null> {
  return db.prepare('SELECT id, title, status FROM papers WHERE file_sha256 = ?').bind(sha).first();
}

export async function getPaper(db: D1Database, id: string): Promise<PaperRow | null> {
  const r = await db.prepare(`${SELECT_PAPER} WHERE p.id = ?`).bind(id).first<RawPaper>();
  return r ? toPaper(r) : null;
}

export interface PaperFilters {
  journal_id?: string;
  status?: string;
  year_from?: number;
  year_to?: number;
  term_id?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export async function listPapers(db: D1Database, f: PaperFilters): Promise<{ total: number; items: PaperRow[] }> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.journal_id) (where.push('p.journal_id = ?'), params.push(f.journal_id));
  if (f.status) (where.push('p.status = ?'), params.push(f.status));
  if (f.year_from) (where.push('p.pub_year >= ?'), params.push(f.year_from));
  if (f.year_to) (where.push('p.pub_year <= ?'), params.push(f.year_to));
  if (f.term_id) (where.push('EXISTS (SELECT 1 FROM paper_tags pt WHERE pt.paper_id = p.id AND pt.term_id = ?)'), params.push(f.term_id));
  if (f.q) {
    where.push('(p.title LIKE ? OR p.authors LIKE ? OR p.keywords LIKE ? OR p.abstract LIKE ?)');
    const like = d1LikePattern(f.q);
    params.push(like, like, like, like);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (await db.prepare(`SELECT count(*) AS n FROM papers p ${w}`).bind(...params).first<{ n: number }>())?.n ?? 0;
  const { results } = await db
    .prepare(`${SELECT_PAPER} ${w} ORDER BY p.created_at DESC LIMIT ? OFFSET ?`)
    .bind(...params, Math.min(f.limit ?? 50, 200), f.offset ?? 0)
    .all<RawPaper>();
  return { total, items: results.map(toPaper) };
}

export async function createPaper(db: D1Database, input: CreatePaperInput, actor: Actor): Promise<string> {
  const id = newId('pp');
  const now = nowIso();
  await db.batch([
    db
      .prepare(
        `INSERT INTO papers (id, file_sha256, title, title_en, subtitle, authors, journal_id, pub_year, volume, issue,
                             page_start, page_end, doi, clc_code, fund, keywords, abstract, language, page_count,
                             printed_page_offset, file_size, status, status_updated_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploaded', ?, ?, ?)`,
      )
      .bind(
        id,
        input.sha256,
        input.title,
        input.title_en ?? null,
        input.subtitle ?? null,
        JSON.stringify(input.authors ?? []),
        input.journal_id ?? null,
        input.pub_year ?? null,
        input.volume ?? null,
        input.issue ?? null,
        input.page_start ?? null,
        input.page_end ?? null,
        input.doi ?? null,
        input.clc_code ?? null,
        input.fund ?? null,
        JSON.stringify(input.keywords ?? []),
        input.abstract ?? null,
        input.language ?? 'zh',
        input.page_count,
        input.printed_page_offset ?? null,
        input.file_size,
        now,
        now,
        now,
      ),
    activityStmt(db, actor, { action: 'create', entity_type: 'paper', entity_id: id, summary: input.title }),
  ]);
  return id;
}

const JSON_FIELDS = new Set(['authors', 'keywords']);
const BIB_FIELDS = [
  'title',
  'title_en',
  'subtitle',
  'authors',
  'journal_id',
  'pub_year',
  'volume',
  'issue',
  'page_start',
  'page_end',
  'doi',
  'clc_code',
  'fund',
  'keywords',
  'abstract',
  'language',
  'printed_page_offset',
] as const;

/** 更新题录；若页码 offset 变化，同步重算各页印刷页码。返回实际变更的字段。 */
export async function updatePaper(db: D1Database, id: string, patch: BibliographicPatch, actor: Actor): Promise<string[]> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const changed: string[] = [];
  for (const f of BIB_FIELDS) {
    const v = patch[f];
    if (v === undefined) continue;
    sets.push(`${f} = ?`);
    params.push(JSON_FIELDS.has(f) ? JSON.stringify(v) : v);
    changed.push(f);
  }
  if (!sets.length) return [];
  sets.push('updated_at = ?');
  params.push(nowIso());
  const stmts: D1PreparedStatement[] = [
    db.prepare(`UPDATE papers SET ${sets.join(', ')} WHERE id = ?`).bind(...params, id),
  ];
  if (patch.printed_page_offset !== undefined) {
    stmts.push(
      patch.printed_page_offset === null
        ? db.prepare('UPDATE paper_pages SET printed_page = NULL WHERE paper_id = ?').bind(id)
        : db
            .prepare('UPDATE paper_pages SET printed_page = CAST(pdf_page + ? AS TEXT) WHERE paper_id = ?')
            .bind(patch.printed_page_offset, id),
    );
  }
  stmts.push(activityStmt(db, actor, { action: 'update', entity_type: 'paper', entity_id: id, diff: patch }));
  await db.batch(stmts);
  return changed;
}

/** 状态只允许前进（除非 force），避免 AI 误把已审核论文退回。 */
export async function advanceStatus(
  db: D1Database,
  id: string,
  target: PaperStatus,
  actor: Actor,
  opts: { force?: boolean } = {},
): Promise<boolean> {
  const cur = await db.prepare('SELECT status FROM papers WHERE id = ?').bind(id).first<{ status: PaperStatus }>();
  if (!cur) return false;
  const from = PAPER_STATUSES.indexOf(cur.status);
  const to = PAPER_STATUSES.indexOf(target);
  if (!opts.force && to <= from) return false;
  const now = nowIso();
  await db.batch([
    db.prepare('UPDATE papers SET status = ?, status_updated_at = ?, updated_at = ? WHERE id = ?').bind(target, now, now, id),
    activityStmt(db, actor, {
      action: 'status',
      entity_type: 'paper',
      entity_id: id,
      summary: `${cur.status} → ${target}`,
    }),
  ]);
  return true;
}

export async function setR2Key(db: D1Database, id: string, key: string, size: number): Promise<void> {
  await db.prepare('UPDATE papers SET r2_key = ?, file_size = ?, updated_at = ? WHERE id = ?').bind(key, size, nowIso(), id).run();
}

/** 整体替换分页文本（重新提取时使用）。UPSERT 写入，默认保留 text_source=manual 的页面。 */
export async function replacePages(
  db: D1Database,
  id: string,
  pages: PageInput[],
  offset: number | null,
  actor: Actor,
  opts: { overwrite_manual?: boolean } = {},
): Promise<{ pages: number; preserved_manual: number }> {
  const sorted = [...pages].sort((a, b) => a.pdf_page - b.pdf_page);
  const maxPage = sorted.reduce((m, p) => Math.max(m, p.pdf_page), 0);
  const overwriteManual = opts.overwrite_manual === true;

  const { results: manualRows } = await db
    .prepare(`SELECT pdf_page FROM paper_pages WHERE paper_id = ? AND text_source = 'manual'`)
    .bind(id)
    .all<{ pdf_page: number }>();
  const manualPages = new Set((manualRows ?? []).map((r) => r.pdf_page));
  const toWrite = overwriteManual ? sorted : sorted.filter((pg) => !manualPages.has(pg.pdf_page));
  const preservedManual = overwriteManual ? 0 : sorted.filter((pg) => manualPages.has(pg.pdf_page)).length;

  const upsertSql = overwriteManual
    ? `INSERT INTO paper_pages (paper_id, pdf_page, printed_page, body_text, footnote_text, text_source, quality)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(paper_id, pdf_page) DO UPDATE SET
         printed_page = excluded.printed_page,
         body_text = excluded.body_text,
         footnote_text = excluded.footnote_text,
         text_source = excluded.text_source,
         quality = excluded.quality`
    : `INSERT INTO paper_pages (paper_id, pdf_page, printed_page, body_text, footnote_text, text_source, quality)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(paper_id, pdf_page) DO UPDATE SET
         printed_page = excluded.printed_page,
         body_text = excluded.body_text,
         footnote_text = excluded.footnote_text,
         text_source = excluded.text_source,
         quality = excluded.quality
       WHERE paper_pages.text_source != 'manual'`;

  const CHUNK = 40;
  for (let i = 0; i < toWrite.length; i += CHUNK) {
    const chunk = toWrite.slice(i, i + CHUNK);
    await db.batch(
      chunk.map((pg) =>
        db
          .prepare(upsertSql)
          .bind(
            id,
            pg.pdf_page,
            pg.printed_page ?? (offset === null ? null : String(pg.pdf_page + offset)),
            pg.body_text,
            pg.footnote_text ?? '',
            pg.text_source ?? 'pdfjs',
            pg.quality ?? 'ok',
          ),
      ),
    );
  }

  const now = nowIso();
  const stats = summarizeQuality(sorted);
  await db.batch([
    db.prepare('DELETE FROM paper_pages WHERE paper_id = ? AND pdf_page > ?').bind(id, maxPage),
    db.prepare('UPDATE papers SET page_count = ?, updated_at = ? WHERE id = ?').bind(sorted.length, now, id),
    activityStmt(db, actor, {
      action: 'pages',
      entity_type: 'paper',
      entity_id: id,
      summary: `写入 ${toWrite.length} 页文本${preservedManual ? `（保留 ${preservedManual} 页人工修订）` : ''}`,
      diff: { ...stats, preserved_manual: preservedManual, overwrite_manual: overwriteManual },
    }),
  ]);
  return { pages: sorted.length, preserved_manual: preservedManual };
}

function summarizeQuality(pages: PageInput[]) {
  const out: Record<string, number> = {};
  for (const p of pages) {
    const k = `${p.text_source ?? 'pdfjs'}/${p.quality ?? 'ok'}`;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

export interface PageRow {
  pdf_page: number;
  printed_page: string | null;
  body_text: string;
  footnote_text: string;
  text_source: string;
  quality: string;
}

export async function readPages(db: D1Database, id: string, from: number, to: number): Promise<PageRow[]> {
  const { results } = await db
    .prepare(
      `SELECT pdf_page, printed_page, body_text, footnote_text, text_source, quality
       FROM paper_pages WHERE paper_id = ? AND pdf_page BETWEEN ? AND ? ORDER BY pdf_page`,
    )
    .bind(id, from, to)
    .all<PageRow>();
  return results;
}

export async function pageQualitySummary(db: D1Database, id: string) {
  const { results } = await db
    .prepare(
      `SELECT text_source, quality, count(*) AS n, group_concat(pdf_page) AS pages
       FROM paper_pages WHERE paper_id = ? GROUP BY text_source, quality`,
    )
    .bind(id)
    .all<{ text_source: string; quality: string; n: number; pages: string }>();
  return results;
}

/** 删除论文：R2 文件 + 所有关联行（外键级联）。 */
export async function deletePaper(env: Env, id: string, actor: Actor): Promise<boolean> {
  const p = await getPaper(env.DB, id);
  if (!p) return false;
  if (p.r2_key) await env.PAPERS.delete(p.r2_key);
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM notes
       WHERE (target_type = 'paper' AND target_id = ?)
          OR (target_type = 'theory_model' AND target_id IN (SELECT id FROM theory_models WHERE paper_id = ?))
          OR (target_type = 'style_card' AND target_id IN (SELECT id FROM style_cards WHERE paper_id = ?))`,
    ).bind(id, id, id),
    env.DB.prepare('DELETE FROM papers WHERE id = ?').bind(id),
    activityStmt(env.DB, actor, { action: 'delete', entity_type: 'paper', entity_id: id, summary: p.title }),
  ]);
  return true;
}

/** 论文在 R2 中的存储键。 */
export const r2KeyFor = (id: string): string => `papers/${id}/original.pdf`;
