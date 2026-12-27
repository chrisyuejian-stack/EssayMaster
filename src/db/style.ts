import {
  cleanExcerptText,
  normalizeConnectors,
  normalizeForExcerptMatch,
  validateSkeleton,
  verifyExcerptOnPages,
  type PageExcerptSource,
} from '../domain/excerpt';
import type { Actor } from '../env';
import { d1LikePattern, newId, nowIso, parseJson } from '../lib/util';
import type { StyleCardPayload } from '../schemas';
import type { ReviewStatus, SectionType } from '../shared/constants';
import { activityStmt } from './activity';
import type { PaperRow } from './papers';
import { rebuildSemanticVectors } from './semantic-index';
import { DomainValidationError, resolveActiveFacetTerm, type EmpiricalCase } from './theory';

export interface StyleCardRow {
  id: string;
  paper_id: string;
  paper_title?: string;
  pub_year?: number | null;
  journal_id: string | null;
  journal_name: string | null;
  language: 'zh' | 'en';
  section_type: SectionType;
  move_term_id: string | null;
  move_name: string | null;
  abstract_skeleton: string;
  original_excerpt: string;
  excerpt_pdf_page: number;
  printed_page: string | null;
  connectors: string[];
  usage_notes: string | null;
  created_by: 'user' | 'ai';
  client: string | null;
  model: string | null;
  review_status: ReviewStatus;
  validation_warnings: string[];
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
}

type RawStyleCard = Omit<StyleCardRow, 'connectors' | 'validation_warnings'> & {
  connectors: string;
  validation_warnings?: string | null;
};
const toStyleCard = (r: RawStyleCard): StyleCardRow => ({
  ...r,
  connectors: parseJson<string[]>(r.connectors, []),
  validation_warnings: parseJson<string[]>(r.validation_warnings, []),
});

const SELECT_CARD = `
  SELECT sc.*, t.name AS move_name, j.name_zh AS journal_name,
         p.title AS paper_title, p.pub_year, pg.printed_page
  FROM style_cards sc
  JOIN papers p ON p.id = sc.paper_id
  LEFT JOIN journals j ON j.id = sc.journal_id
  LEFT JOIN taxonomy_terms t ON t.id = sc.move_term_id
  LEFT JOIN paper_pages pg ON pg.paper_id = sc.paper_id AND pg.pdf_page = sc.excerpt_pdf_page
`;

export async function getStyleCard(db: D1Database, id: string): Promise<StyleCardRow | null> {
  const r = await db.prepare(`${SELECT_CARD} WHERE sc.id = ?`).bind(id).first<RawStyleCard>();
  return r ? toStyleCard(r) : null;
}

export async function listStyleCardsForPaper(db: D1Database, paperId: string): Promise<StyleCardRow[]> {
  const { results } = await db
    .prepare(`${SELECT_CARD} WHERE sc.paper_id = ? ORDER BY sc.excerpt_pdf_page ASC, sc.created_at ASC`)
    .bind(paperId)
    .all<RawStyleCard>();
  return results.map(toStyleCard);
}

export interface StyleCardFilters {
  paper_id?: string;
  journal_id?: string;
  section_type?: string;
  move_term_id?: string;
  review_status?: string;
  language?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

export async function listStyleCards(
  db: D1Database,
  f: StyleCardFilters,
): Promise<{ total: number; items: StyleCardRow[]; search_mode?: 'fts' | 'like' }> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.paper_id) (where.push('sc.paper_id = ?'), params.push(f.paper_id));
  if (f.journal_id) (where.push('sc.journal_id = ?'), params.push(f.journal_id));
  if (f.section_type) (where.push('sc.section_type = ?'), params.push(f.section_type));
  if (f.move_term_id) (where.push('sc.move_term_id = ?'), params.push(f.move_term_id));
  if (f.review_status) (where.push('sc.review_status = ?'), params.push(f.review_status));
  if (f.language) (where.push('sc.language = ?'), params.push(f.language));

  let searchMode: 'fts' | 'like' | undefined;
  const terms = (f.q ?? '')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 6);
  const longTerms = terms.filter((t) => [...t].length >= 3);
  const shortTerms = terms.filter((t) => [...t].length < 3);

  for (const term of shortTerms) {
    const like = d1LikePattern(term);
    where.push('(sc.abstract_skeleton LIKE ? OR sc.connectors LIKE ? OR sc.usage_notes LIKE ? OR sc.original_excerpt LIKE ?)');
    params.push(like, like, like, like);
  }

  if (longTerms.length > 0) {
    searchMode = 'fts';
    const match = longTerms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
    const ftsWhere = ['style_cards_fts MATCH ?', ...where].join(' AND ');
    const ftsParams = [match, ...params];
    const total =
      (
        await db
          .prepare(
            `SELECT count(*) AS n
             FROM style_cards_fts
             JOIN style_cards sc ON sc.rowid = style_cards_fts.rowid
             WHERE ${ftsWhere}`,
          )
          .bind(...ftsParams)
          .first<{ n: number }>()
      )?.n ?? 0;
    const { results } = await db
      .prepare(
        `SELECT sc.*, t.name AS move_name, j.name_zh AS journal_name,
                p.title AS paper_title, p.pub_year, pg.printed_page
         FROM style_cards_fts
         JOIN style_cards sc ON sc.rowid = style_cards_fts.rowid
         JOIN papers p ON p.id = sc.paper_id
         LEFT JOIN journals j ON j.id = sc.journal_id
         LEFT JOIN taxonomy_terms t ON t.id = sc.move_term_id
         LEFT JOIN paper_pages pg ON pg.paper_id = sc.paper_id AND pg.pdf_page = sc.excerpt_pdf_page
         WHERE ${ftsWhere}
         ORDER BY style_cards_fts.rank LIMIT ? OFFSET ?`,
      )
      .bind(...ftsParams, Math.min(f.limit ?? 50, 200), f.offset ?? 0)
      .all<RawStyleCard>();
    return { total, items: results.map(toStyleCard), search_mode: searchMode };
  }

  if (shortTerms.length > 0) {
    searchMode = 'like';
  }

  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total =
    (await db.prepare(`SELECT count(*) AS n FROM style_cards sc ${w}`).bind(...params).first<{ n: number }>())?.n ?? 0;
  const { results } = await db
    .prepare(`${SELECT_CARD} ${w} ORDER BY sc.updated_at DESC LIMIT ? OFFSET ?`)
    .bind(...params, Math.min(f.limit ?? 50, 200), f.offset ?? 0)
    .all<RawStyleCard>();
  return { total, items: results.map(toStyleCard), search_mode: searchMode };
}

async function loadPaperExcerptContext(db: D1Database, paperId: string): Promise<{
  pages: PageExcerptSource[];
  caseStrings: string[];
}> {
  const [pagesRes, theoriesRes] = await db.batch([
    db
      .prepare('SELECT pdf_page, body_text, footnote_text FROM paper_pages WHERE paper_id = ? ORDER BY pdf_page')
      .bind(paperId),
    db.prepare('SELECT empirical_cases FROM theory_models WHERE paper_id = ?').bind(paperId),
  ]);
  const pages = (pagesRes?.results ?? []) as PageExcerptSource[];
  const caseStrings: string[] = [];
  for (const r of (theoriesRes?.results ?? []) as { empirical_cases: string }[]) {
    for (const c of parseJson<EmpiricalCase[]>(r.empirical_cases, [])) {
      if (c?.case) caseStrings.push(c.case);
    }
  }
  return { pages, caseStrings };
}

export interface StyleCardSaveItemResult {
  index: number;
  ok: boolean;
  id?: string;
  created?: boolean;
  matched_pdf_page?: number;
  matched_in?: 'body' | 'footnote' | 'cross_page';
  adjusted_from_page?: number;
  warnings?: string[];
  duplicate?: boolean;
  found_pdf_page?: number;
  found_in?: 'body' | 'footnote';
  nearest_snippet?: string;
  code?: string;
  error?: string;
}

export async function saveStyleCardsBatch(
  db: D1Database,
  paper: PaperRow,
  cards: StyleCardPayload[],
  actor: Actor,
  opts: { overwrite_approved?: boolean; require_move?: boolean } = {},
): Promise<{ saved_count: number; failed_count: number; results: StyleCardSaveItemResult[] }> {
  const { pages, caseStrings } = await loadPaperExcerptContext(db, paper.id);
  if (pages.length === 0) {
    throw new DomainValidationError('no_pages', `论文 ${paper.id} 尚未写入分页原文，无法校验 original_excerpt。`);
  }

  const results: StyleCardSaveItemResult[] = [];
  const stmts: D1PreparedStatement[] = [];
  const now = nowIso();
  let savedCount = 0;
  const { results: existingExcerptRows } = await db
    .prepare('SELECT id, original_excerpt FROM style_cards WHERE paper_id = ?')
    .bind(paper.id)
    .all<{ id: string; original_excerpt: string }>();
  const existingByExcerpt = new Map<string, string>();
  for (const row of existingExcerptRows ?? []) {
    existingByExcerpt.set(normalizeForExcerptMatch(row.original_excerpt), row.id);
  }

  for (let i = 0; i < cards.length; i++) {
    const card = cards[i]!;
    try {
      const moveTerm = await resolveActiveFacetTerm(db, 'rhetorical_move', card.move_term_id, card.rhetorical_move, {
        required: opts.require_move ?? actor.actor === 'ai',
      });

      const excerptCheck = verifyExcerptOnPages(card.original_excerpt, card.excerpt_pdf_page, pages, paper.page_count);
      if (!excerptCheck.ok) {
        results.push({
          index: i,
          ok: false,
          code: excerptCheck.code,
          error: excerptCheck.reason,
          ...(excerptCheck.found_pdf_page ? { found_pdf_page: excerptCheck.found_pdf_page, found_in: excerptCheck.found_in } : {}),
          ...(excerptCheck.nearest_snippet ? { nearest_snippet: excerptCheck.nearest_snippet } : {}),
        });
        continue;
      }

      const skelCheck = validateSkeleton(card.abstract_skeleton, caseStrings);
      if (!skelCheck.ok) {
        results.push({ index: i, ok: false, code: skelCheck.code, error: skelCheck.reason });
        continue;
      }

      if (!card.id) {
        const dupId = existingByExcerpt.get(normalizeForExcerptMatch(card.original_excerpt));
        if (dupId) {
          savedCount++;
          results.push({
            index: i,
            ok: true,
            id: dupId,
            created: false,
            duplicate: true,
            matched_pdf_page: excerptCheck.matched_pdf_page,
            matched_in: excerptCheck.matched_in,
            ...(excerptCheck.adjusted_from ? { adjusted_from_page: excerptCheck.adjusted_from } : {}),
            ...(skelCheck.warnings.length ? { warnings: skelCheck.warnings } : {}),
          });
          continue;
        }
      }

      let existing: StyleCardRow | null = null;
      if (card.id) {
        existing = await getStyleCard(db, card.id);
        if (!existing) {
          results.push({ index: i, ok: false, code: 'not_found', error: `未找到文法卡片 ${card.id}。` });
          continue;
        }
        if (existing.paper_id !== paper.id) {
          results.push({ index: i, ok: false, code: 'paper_mismatch', error: `卡片 ${card.id} 不属于论文 ${paper.id}。` });
          continue;
        }
        if (existing.review_status === 'approved' && actor.actor === 'ai' && !opts.overwrite_approved) {
          results.push({
            index: i,
            ok: false,
            code: 'already_approved',
            error: `卡片 ${card.id} 已由用户审核认可。若用户要求覆盖，请传 overwrite_approved=true。`,
          });
          continue;
        }
      }

      const id = existing?.id ?? newId('sc');
      const matchedPage = excerptCheck.matched_pdf_page;
      const lang = card.language ?? paper.language ?? 'zh';
      const cleanedExcerpt = cleanExcerptText(card.original_excerpt);
      const cleanedConnectors = normalizeConnectors(card.connectors);
      // 若存在专有名词残留警告，强制保持 draft 以便用户人工核对（除非用户本人在后台保存）
      const review: ReviewStatus = actor.actor === 'user' ? 'approved' : 'draft';

      if (existing) {
        stmts.push(
          db
            .prepare(
              `UPDATE style_cards
               SET journal_id = ?, language = ?, section_type = ?, move_term_id = ?,
                   abstract_skeleton = ?, original_excerpt = ?, excerpt_pdf_page = ?,
                   connectors = ?, usage_notes = ?, created_by = ?, client = ?, model = ?,
                   review_status = ?, validation_warnings = ?, updated_at = ?, reviewed_at = ?
               WHERE id = ?`,
            )
            .bind(
              paper.journal_id,
              lang,
              card.section_type,
              moveTerm?.id ?? null,
              skelCheck.normalized_skeleton,
              cleanedExcerpt,
              matchedPage,
              JSON.stringify(cleanedConnectors),
              card.usage_notes ?? null,
              actor.actor,
              actor.client,
              actor.model ?? null,
              review,
              JSON.stringify(skelCheck.warnings),
              now,
              review === 'approved' ? now : null,
              id,
            ),
        );
      } else {
        stmts.push(
          db
            .prepare(
              `INSERT INTO style_cards (
                 id, paper_id, journal_id, language, section_type, move_term_id,
                 abstract_skeleton, original_excerpt, excerpt_pdf_page, connectors, usage_notes,
                 created_by, client, model, review_status, validation_warnings, created_at, updated_at, reviewed_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              id,
              paper.id,
              paper.journal_id,
              lang,
              card.section_type,
              moveTerm?.id ?? null,
              skelCheck.normalized_skeleton,
              cleanedExcerpt,
              matchedPage,
              JSON.stringify(cleanedConnectors),
              card.usage_notes ?? null,
              actor.actor,
              actor.client,
              actor.model ?? null,
              review,
              JSON.stringify(skelCheck.warnings),
              now,
              now,
              review === 'approved' ? now : null,
            ),
        );
        existingByExcerpt.set(normalizeForExcerptMatch(cleanedExcerpt), id);
      }

      savedCount++;
      results.push({
        index: i,
        ok: true,
        id,
        created: !existing,
        matched_pdf_page: matchedPage,
        matched_in: excerptCheck.matched_in,
        ...(excerptCheck.adjusted_from ? { adjusted_from_page: excerptCheck.adjusted_from } : {}),
        ...(skelCheck.warnings.length ? { warnings: skelCheck.warnings } : {}),
      });
    } catch (e) {
      if (e instanceof DomainValidationError) {
        results.push({ index: i, ok: false, code: e.code, error: e.message });
      } else {
        throw e;
      }
    }
  }

  if (stmts.length > 0) {
    const savedIds = results.filter((r) => r.ok && r.id).map((r) => r.id!);
    const warned = results.filter((r) => r.ok && r.warnings?.length);
    stmts.push(
      activityStmt(db, actor, {
        action: 'save_cards',
        entity_type: 'paper',
        entity_id: paper.id,
        summary: `保存 ${savedCount} 张文法卡片${warned.length ? `（${warned.length} 张含专名待审提示）` : ''}`,
        diff: { saved_ids: savedIds, warnings: warned.map((w) => ({ id: w.id, warnings: w.warnings })) },
      }),
    );
    const CHUNK = 30;
    for (let i = 0; i < stmts.length; i += CHUNK) {
      await db.batch(stmts.slice(i, i + CHUNK));
    }
    await rebuildSemanticVectors(db, {
      paper_id: paper.id,
      entity_types: ['style_card'],
    }).catch(() => {});
  }

  return {
    saved_count: savedCount,
    failed_count: cards.length - savedCount,
    results,
  };
}

export async function reviewStyleCard(
  db: D1Database,
  id: string,
  status: ReviewStatus,
  actor: Actor,
): Promise<StyleCardRow | null> {
  const existing = await getStyleCard(db, id);
  if (!existing) return null;
  const now = nowIso();
  await db.batch([
    db
      .prepare('UPDATE style_cards SET review_status = ?, reviewed_at = ?, updated_at = ? WHERE id = ?')
      .bind(status, now, now, id),
    activityStmt(db, actor, {
      action: status === 'approved' ? 'approve' : status === 'rejected' ? 'reject' : 'update',
      entity_type: 'style_card',
      entity_id: id,
      summary: `${existing.section_type} · ${existing.move_name ?? ''}`,
    }),
  ]);
  if (status === 'rejected') {
    await db
      .prepare("DELETE FROM semantic_vectors WHERE entity_type = 'style_card' AND entity_id = ?")
      .bind(id)
      .run()
      .catch(() => {});
  } else {
    await rebuildSemanticVectors(db, {
      paper_id: existing.paper_id,
      entity_types: ['style_card'],
    }).catch(() => {});
  }
  return getStyleCard(db, id);
}

const EXCERPT_STALE_PREFIX = '[excerpt_stale]';

function hasBlockingWarnings(raw: string | null | undefined): boolean {
  return parseJson<string[]>(raw, []).some((w) => w.trim().length > 0);
}

/** 一键认可某篇论文下所有处于 draft 且无校验警告的文法卡片。 */
export async function approveDraftStyleCardsForPaper(
  db: D1Database,
  paperId: string,
  actor: Actor,
): Promise<{ approved: number; skipped: number }> {
  const now = nowIso();
  const { results: drafts } = await db
    .prepare("SELECT id, validation_warnings FROM style_cards WHERE paper_id = ? AND review_status = 'draft'")
    .bind(paperId)
    .all<{ id: string; validation_warnings: string | null }>();
  const approvable = (drafts ?? []).filter((r) => !hasBlockingWarnings(r.validation_warnings));
  const skipped = (drafts ?? []).length - approvable.length;
  if (approvable.length > 0) {
    const stmts = approvable.map((r) =>
      db
        .prepare("UPDATE style_cards SET review_status = 'approved', reviewed_at = ?, updated_at = ? WHERE id = ? AND review_status = 'draft'")
        .bind(now, now, r.id),
    );
    const CHUNK = 30;
    for (let i = 0; i < stmts.length; i += CHUNK) {
      await db.batch(stmts.slice(i, i + CHUNK));
    }
    await activityStmt(db, actor, {
      action: 'approve_batch',
      entity_type: 'paper',
      entity_id: paperId,
      summary: `批量认可 ${approvable.length} 张草稿文法卡片${skipped ? `（跳过 ${skipped} 张含校验警告）` : ''}`,
    }).run();
  }
  return { approved: approvable.length, skipped };
}

/** 重提取分页文本后，复核既有文法卡片的 original_excerpt 是否仍能匹配。 */
export async function reverifyStyleCardsForPaper(
  db: D1Database,
  paperId: string,
  pageCount: number,
): Promise<{ reverified: number; stale: number }> {
  const { pages } = await loadPaperExcerptContext(db, paperId);
  const cards = await listStyleCardsForPaper(db, paperId);
  let stale = 0;
  const now = nowIso();
  const stmts: D1PreparedStatement[] = [];
  for (const card of cards) {
    const check = verifyExcerptOnPages(card.original_excerpt, card.excerpt_pdf_page, pages, pageCount);
    const kept = card.validation_warnings.filter((w) => !w.startsWith(EXCERPT_STALE_PREFIX));
    if (check.ok) {
      if (kept.length !== card.validation_warnings.length) {
        stmts.push(
          db.prepare('UPDATE style_cards SET validation_warnings = ?, updated_at = ? WHERE id = ?').bind(JSON.stringify(kept), now, card.id),
        );
      }
      continue;
    }
    stale++;
    const warning = `${EXCERPT_STALE_PREFIX} 重提取后原文示范句未能在 PDF 第 ${card.excerpt_pdf_page} 页（及相邻页）匹配：${check.reason}`;
    stmts.push(
      db
        .prepare(
          `UPDATE style_cards
           SET validation_warnings = ?, review_status = 'draft', reviewed_at = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .bind(JSON.stringify([...kept, warning]), now, card.id),
    );
  }
  const CHUNK = 30;
  for (let i = 0; i < stmts.length; i += CHUNK) {
    await db.batch(stmts.slice(i, i + CHUNK));
  }
  return { reverified: cards.length, stale };
}

export async function deleteStyleCard(
  db: D1Database,
  id: string,
  actor: Actor,
  opts: { overwrite_approved?: boolean } = {},
): Promise<boolean> {
  const existing = await getStyleCard(db, id);
  if (!existing) return false;
  if (existing.review_status === 'approved' && actor.actor === 'ai' && !opts.overwrite_approved) {
    throw new DomainValidationError(
      'already_approved',
      `文法卡片 ${id} 已由用户审核认可。若用户明确要求删除，请传 overwrite_approved=true。`,
    );
  }
  await db.batch([
    db.prepare("DELETE FROM notes WHERE target_type = 'style_card' AND target_id = ?").bind(id),
    db.prepare("DELETE FROM semantic_vectors WHERE entity_type = 'style_card' AND entity_id = ?").bind(id),
    db.prepare('DELETE FROM style_cards WHERE id = ?').bind(id),
    activityStmt(db, actor, {
      action: 'delete',
      entity_type: 'style_card',
      entity_id: id,
      summary: existing.abstract_skeleton,
    }),
  ]);
  return true;
}
