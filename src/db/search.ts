import { d1LikePattern } from '../lib/util';
import { PAPER_STATUSES } from '../shared/constants';

export interface SearchHit {
  paper_id: string;
  title: string;
  journal: string | null;
  pub_year: number | null;
  pdf_page: number;
  printed_page: string | null;
  snippet: string;
}

const TRIGRAM_MIN = 3;

function likeSnippet(text: string, terms: string[], radius = 60): string {
  for (const t of terms) {
    const i = text.indexOf(t);
    if (i >= 0) {
      const s = Math.max(0, i - radius);
      const e = Math.min(text.length, i + t.length + radius);
      return `${s > 0 ? '…' : ''}${text.slice(s, i)}【${t}】${text.slice(i + t.length, e)}${e < text.length ? '…' : ''}`;
    }
  }
  return text.slice(0, radius * 2);
}

function likeClause(termCount: number): string {
  return Array.from({ length: termCount }, () => '(pg.body_text LIKE ? OR pg.footnote_text LIKE ?)').join(' AND ');
}

function likeBind(terms: string[]): string[] {
  return terms.flatMap((t) => [d1LikePattern(t), d1LikePattern(t)]);
}

function likeFrequencyOrder(terms: string[]): { sql: string; params: unknown[] } {
  const parts = terms.map(
    () =>
      `((length(pg.body_text) - length(replace(pg.body_text, ?, ''))) + (length(pg.footnote_text) - length(replace(pg.footnote_text, ?, ''))))`,
  );
  return {
    sql: `(${parts.join(' + ')}) DESC, coalesce(p.pub_year, 0) DESC, pg.paper_id ASC, pg.pdf_page ASC`,
    params: terms.flatMap((t) => [t, t]),
  };
}

/**
 * 全文检索。≥3 字检索词走 FTS5（trigram）缩小候选；<3 字检索词叠加 LIKE。
 * 全部为短词时退化为 LIKE，并按匹配频次 / 发表年 / 论文与页码稳定排序。
 * 多个检索词以空格分隔，按 AND 组合。
 */
export async function searchFulltext(
  db: D1Database,
  query: string,
  opts: { paper_id?: string; journal_id?: string; limit?: number } = {},
): Promise<{ mode: 'fts' | 'like'; hits: SearchHit[] }> {
  const terms = query
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 8);
  if (!terms.length) return { mode: 'fts', hits: [] };
  const limit = Math.min(opts.limit ?? 20, 100);
  const filters: string[] = [];
  const fparams: unknown[] = [];
  if (opts.paper_id) (filters.push('pg.paper_id = ?'), fparams.push(opts.paper_id));
  if (opts.journal_id) (filters.push('p.journal_id = ?'), fparams.push(opts.journal_id));

  const longTerms = terms.filter((t) => [...t].length >= TRIGRAM_MIN);
  const shortTerms = terms.filter((t) => [...t].length < TRIGRAM_MIN);

  if (longTerms.length > 0) {
    const match = longTerms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
    const shortSql = shortTerms.length ? `AND ${likeClause(shortTerms.length)}` : '';
    const { results } = await db
      .prepare(
        `SELECT pg.paper_id, p.title, j.name_zh AS journal, p.pub_year, pg.pdf_page, pg.printed_page,
                snippet(paper_pages_fts, -1, '【', '】', '…', 32) AS snippet
         FROM paper_pages_fts
         JOIN paper_pages pg ON pg.rowid = paper_pages_fts.rowid
         JOIN papers p ON p.id = pg.paper_id
         LEFT JOIN journals j ON j.id = p.journal_id
         WHERE paper_pages_fts MATCH ? ${shortSql} ${filters.map((f) => `AND ${f}`).join(' ')}
         ORDER BY rank LIMIT ?`,
      )
      .bind(match, ...likeBind(shortTerms), ...fparams, limit)
      .all<SearchHit>();
    return { mode: 'fts', hits: results };
  }

  const order = likeFrequencyOrder(terms);
  const { results } = await db
    .prepare(
      `SELECT pg.paper_id, p.title, j.name_zh AS journal, p.pub_year, pg.pdf_page, pg.printed_page,
              pg.body_text, pg.footnote_text
       FROM paper_pages pg
       JOIN papers p ON p.id = pg.paper_id
       LEFT JOIN journals j ON j.id = p.journal_id
       WHERE ${likeClause(terms.length)} ${filters.map((f) => `AND ${f}`).join(' ')}
       ORDER BY ${order.sql}
       LIMIT ?`,
    )
    .bind(...likeBind(terms), ...fparams, ...order.params, limit)
    .all<SearchHit & { body_text: string; footnote_text: string }>();
  return {
    mode: 'like',
    hits: results.map(({ body_text, footnote_text, ...rest }) => ({
      ...rest,
      snippet: likeSnippet(`${body_text}\n${footnote_text}`, terms),
    })),
  };
}

/** 文库总览统计。 */
export async function corpusOverview(db: D1Database) {
  const [byStatus, byJournal, byTier, tagTop, recentPapers, recentActivity, pending] = await db.batch([
    db.prepare('SELECT status, count(*) AS n FROM papers GROUP BY status'),
    db.prepare(
      `SELECT j.id, j.name_zh AS journal, j.tier, count(p.id) AS n
       FROM papers p JOIN journals j ON j.id = p.journal_id GROUP BY j.id ORDER BY n DESC LIMIT 30`,
    ),
    db.prepare(
      `SELECT coalesce(j.tier, 'UNASSIGNED') AS tier, count(*) AS n
       FROM papers p LEFT JOIN journals j ON j.id = p.journal_id GROUP BY tier`,
    ),
    db.prepare(
      `SELECT t.facet, t.name, count(*) AS n FROM paper_tags pt JOIN taxonomy_terms t ON t.id = pt.term_id
       WHERE pt.review_status != 'rejected' GROUP BY t.id ORDER BY n DESC LIMIT 40`,
    ),
    db.prepare(
      `SELECT p.id, p.title, j.name_zh AS journal, p.pub_year, p.status, p.created_at
       FROM papers p LEFT JOIN journals j ON j.id = p.journal_id ORDER BY p.created_at DESC LIMIT 10`,
    ),
    db.prepare('SELECT ts, actor, client, action, entity_type, entity_id, summary FROM activity_log ORDER BY ts DESC LIMIT 10'),
    db.prepare(
      `SELECT
         (SELECT count(*) FROM taxonomy_terms WHERE status = 'proposed') AS proposed_terms,
         (SELECT count(*) FROM paper_analysis WHERE review_status = 'draft') AS draft_analyses,
         (SELECT count(*) FROM paper_tags WHERE review_status = 'draft') AS draft_tags,
         (SELECT count(*) FROM theory_models) AS total_theory_models,
         (SELECT count(*) FROM theory_models WHERE review_status = 'draft') AS draft_theory_models,
         (SELECT count(*) FROM style_cards) AS total_style_cards,
         (SELECT count(*) FROM style_cards WHERE review_status = 'draft') AS draft_style_cards,
         (SELECT count(*) FROM journal_profiles WHERE is_current = 1) AS total_journal_profiles,
         (SELECT count(*) FROM journal_profiles WHERE review_status = 'draft') AS draft_journal_profiles,
         (SELECT count(*) FROM papers WHERE journal_id IS NULL) AS papers_without_journal,
         (SELECT count(*) FROM papers) AS total_papers,
         (SELECT count(*) FROM paper_pages) AS total_pages,
         (SELECT count(*) FROM paper_pages WHERE quality != 'ok') AS low_quality_pages`,
    ),
  ]);
  const statusCounts: Record<string, number> = Object.fromEntries(PAPER_STATUSES.map((s) => [s, 0]));
  for (const r of (byStatus?.results ?? []) as { status: string; n: number }[]) statusCounts[r.status] = r.n;
  return {
    totals: pending?.results?.[0] ?? {},
    by_status: statusCounts,
    by_journal: byJournal?.results ?? [],
    by_tier: byTier?.results ?? [],
    top_tags: tagTop?.results ?? [],
    recent_papers: recentPapers?.results ?? [],
    recent_activity: recentActivity?.results ?? [],
  };
}
