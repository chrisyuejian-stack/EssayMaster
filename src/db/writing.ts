import { normalizeForExcerptMatch } from '../domain/excerpt';
import { parseJson } from '../lib/util';
import type { SectionType } from '../shared/constants';
import { SECTION_LABELS } from '../shared/constants';
import { diversifyByJournalAndPaper } from './discourse-units';
import {
  findJournalByName,
  getJournal,
  getJournalCorpusStats,
  getJournalProfileBundle,
  isWepJournal,
  type JournalRow,
} from './journals';
import type { Author } from './papers';
import { searchSemanticIsomorphism, type SemanticIsomorphismHit } from './semantic-index';
import { annotateCards, rerankCards, resolveApplicableRules } from './style-memory';
import { findTerm } from './taxonomy';
import {
  DomainValidationError,
  type CompetingExplanation,
  type EmpiricalCase,
  type IndependentVar,
  type MechanismStep,
} from './theory';

// ---------------------------------------------------------------------------
// 1. 跨文献理论与因果机制对比矩阵（query_theory_matrix）
// ---------------------------------------------------------------------------

export interface TheoryMatrixQuery {
  topic?: string;
  paradigm?: string;
  subfield?: string;
  methodology?: string;
  journal?: string;
  only_approved?: boolean;
  limit?: number;
}

interface RawMatrixRow {
  id: string;
  paper_id: string;
  label: string;
  paradigm_term_id: string | null;
  paradigm_name: string | null;
  literature_critique: string | null;
  independent_vars: string;
  mechanism_chain: string;
  dependent_var: string | null;
  scope_conditions: string | null;
  competing_explanations: string;
  empirical_cases: string;
  review_status: string;
  paper_title: string;
  paper_subtitle: string | null;
  paper_authors: string;
  journal_name: string | null;
  pub_year: number | null;
  issue: string | null;
  page_start: string | null;
  page_end: string | null;
  printed_page_offset: number | null;
  core_question: string | null;
  core_argument: string | null;
  research_design: string | null;
}

function formatPrintedPage(pdfPage: number, offset: number | null): string {
  return offset !== null ? `PDF p.${pdfPage}（印 p.${pdfPage + offset}）` : `PDF p.${pdfPage}`;
}

export async function queryTheoryMatrix(db: D1Database, q: TheoryMatrixQuery) {
  const baseWhere: string[] = ["tm.review_status != 'rejected'"];
  const baseParams: unknown[] = [];

  if (q.only_approved) {
    baseWhere.push("tm.review_status = 'approved'");
  }
  if (q.journal) {
    const j = await findJournalByName(db, q.journal);
    if (!j) throw new DomainValidationError('journal_not_found', `未找到期刊“${q.journal}”。`);
    baseWhere.push('p.journal_id = ?');
    baseParams.push(j.id);
  }
  if (q.paradigm) {
    const t = await findTerm(db, 'paradigm', q.paradigm);
    if (!t) throw new DomainValidationError('term_not_found', `词表（paradigm）中未找到“${q.paradigm}”。`);
    baseWhere.push('(tm.paradigm_term_id = ? OR EXISTS (SELECT 1 FROM paper_tags pt WHERE pt.paper_id = p.id AND pt.term_id = ?))');
    baseParams.push(t.id, t.id);
  }
  if (q.subfield) {
    const t = await findTerm(db, 'subfield', q.subfield);
    if (!t) throw new DomainValidationError('term_not_found', `词表（subfield）中未找到“${q.subfield}”。`);
    baseWhere.push('EXISTS (SELECT 1 FROM paper_tags pt WHERE pt.paper_id = p.id AND pt.term_id = ?)');
    baseParams.push(t.id);
  }
  if (q.methodology) {
    const t = await findTerm(db, 'methodology', q.methodology);
    if (!t) throw new DomainValidationError('term_not_found', `词表（methodology）中未找到“${q.methodology}”。`);
    baseWhere.push('EXISTS (SELECT 1 FROM paper_tags pt WHERE pt.paper_id = p.id AND pt.term_id = ?)');
    baseParams.push(t.id);
  }

  const where = [...baseWhere];
  const params = [...baseParams];

  const tokens = (q.topic ?? '')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 8);
  const longTokens = tokens.filter((t) => [...t].length >= 3);
  const shortTokens = tokens.filter((t) => [...t].length < 3);

  // 联合检索：长词同时覆盖 theory_models_fts + 论文标题/关键词/摘要/研究问题/受控标签，最大化跨术语召回
  if (longTokens.length > 0) {
    const ftsMatch = longTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
    const paperMetaAnd = longTokens
      .map(
        () =>
          `(p.title LIKE ? OR coalesce(p.subtitle, '') LIKE ? OR p.keywords LIKE ? OR coalesce(p.abstract, '') LIKE ? OR coalesce(pa.core_question, '') LIKE ? OR coalesce(pa.core_argument, '') LIKE ? OR EXISTS (SELECT 1 FROM paper_tags pt JOIN taxonomy_terms tt ON tt.id = pt.term_id WHERE pt.paper_id = p.id AND (tt.name LIKE ? OR tt.aliases LIKE ?)))`,
      )
      .join(' AND ');
    where.push(`(tm.rowid IN (SELECT rowid FROM theory_models_fts WHERE theory_models_fts MATCH ?) OR (${paperMetaAnd}))`);
    params.push(ftsMatch);
    for (const t of longTokens) {
      const like = `%${t}%`;
      params.push(like, like, like, like, like, like, like, like);
    }
  }

  for (const t of shortTokens) {
    const like = `%${t}%`;
    where.push(
      `(tm.label LIKE ? OR coalesce(tm.literature_critique, '') LIKE ? OR tm.independent_vars LIKE ? OR tm.mechanism_chain LIKE ? OR coalesce(tm.dependent_var, '') LIKE ? OR coalesce(tm.scope_conditions, '') LIKE ? OR tm.competing_explanations LIKE ? OR p.title LIKE ? OR p.keywords LIKE ? OR coalesce(pa.core_question, '') LIKE ?)`,
    );
    params.push(like, like, like, like, like, like, like, like, like, like);
  }

  const limit = Math.min(Math.max(q.limit ?? 12, 1), 30);
  const selectSql = `SELECT tm.*, t.name AS paradigm_name,
              p.title AS paper_title, p.subtitle AS paper_subtitle, p.authors AS paper_authors,
              j.name_zh AS journal_name, p.pub_year, p.issue, p.page_start, p.page_end, p.printed_page_offset,
              pa.core_question, pa.core_argument, pa.research_design
       FROM theory_models tm
       JOIN papers p ON p.id = tm.paper_id
       LEFT JOIN journals j ON j.id = p.journal_id
       LEFT JOIN taxonomy_terms t ON t.id = tm.paradigm_term_id
       LEFT JOIN paper_analysis pa ON pa.paper_id = p.id`;

  const [{ results: literalResults }, isoRes] = await Promise.all([
    db
      .prepare(
        `${selectSql}
         WHERE ${where.join(' AND ')}
         ORDER BY CASE tm.review_status WHEN 'approved' THEN 0 ELSE 1 END, coalesce(p.pub_year, 0) DESC, tm.updated_at DESC
         LIMIT ?`,
      )
      .bind(...params, limit)
      .all<RawMatrixRow>(),
    q.topic?.trim()
      ? searchSemanticIsomorphism(db, {
          entity_type: 'theory_model',
          query_text: q.topic,
          top_k: Math.max(limit * 3, 24),
          min_similarity: 0.22,
        })
      : Promise.resolve({ query_axes: [] as string[], hits: [] as SemanticIsomorphismHit[] }),
  ]);

  const isoMap = new Map<string, SemanticIsomorphismHit>(isoRes.hits.map((h) => [h.entity_id, h]));
  const combinedRows: { row: RawMatrixRow; match_mode: 'exact_keyword' | 'causal_isomorphism' }[] =
    literalResults.map((row) => ({ row, match_mode: 'exact_keyword' }));

  // 当字面关键词检索未满 limit（尤其是跨国别/跨议题零字面交集，如“半导体出口管制 vs 俄罗斯航天禁运”）时，按去国别化因果机制同构向量补齐
  if (combinedRows.length < limit && isoRes.hits.length > 0) {
    const seenModelIds = new Set(combinedRows.map((x) => x.row.id));
    const requireAxisOverlap = isoRes.query_axes.length > 0;
    const candidateIds = isoRes.hits
      .filter((h) => !seenModelIds.has(h.entity_id) && (!requireAxisOverlap || h.shared_axes.length >= 1))
      .map((h) => h.entity_id)
      .slice(0, 40);
    if (candidateIds.length > 0) {
      const semWhere = [...baseWhere, `tm.id IN (${candidateIds.map(() => '?').join(',')})`];
      const { results: semRows } = await db
        .prepare(`${selectSql} WHERE ${semWhere.join(' AND ')}`)
        .bind(...baseParams, ...candidateIds)
        .all<RawMatrixRow>();
      semRows.sort((a, b) => {
        const simA = isoMap.get(a.id)?.similarity ?? 0;
        const simB = isoMap.get(b.id)?.similarity ?? 0;
        if (Math.abs(simB - simA) > 0.01) return simB - simA;
        return (a.review_status === 'approved' ? 0 : 1) - (b.review_status === 'approved' ? 0 : 1);
      });
      for (const row of semRows) {
        if (combinedRows.length >= limit) break;
        combinedRows.push({ row, match_mode: 'causal_isomorphism' });
      }
    }
  }

  const paradigmsSeen = new Map<string, number>();
  const items = combinedRows.map(({ row: r, match_mode }) => {
    const ivs = parseJson<IndependentVar[]>(r.independent_vars, []);
    const mechs = parseJson<MechanismStep[]>(r.mechanism_chain, []);
    const comps = parseJson<CompetingExplanation[]>(r.competing_explanations, []);
    const cases = parseJson<EmpiricalCase[]>(r.empirical_cases, []);
    const authors = parseJson<Author[]>(r.paper_authors, []).map((a) => a.name);
    const pName = r.paradigm_name ?? '综合/未标流派';
    paradigmsSeen.set(pName, (paradigmsSeen.get(pName) ?? 0) + 1);

    const xPart = ivs.map((v) => v.name).join(' + ') || '（未单列 X）';
    const mPart = mechs.map((m) => m.step).join(' → ') || '（直接关联/未拆中介）';
    const yPart = r.dependent_var ?? '（未单列 Y）';
    const isoHit = isoMap.get(r.id);

    return {
      model_id: r.id,
      review_status: r.review_status,
      match_mode,
      ...(isoHit ? { isomorphism_score: isoHit.similarity } : {}),
      ...(isoHit && isoHit.shared_axes.length > 0 ? { shared_causal_axes: isoHit.shared_axes } : {}),
      label: r.label,
      paradigm: r.paradigm_name,
      paper: {
        id: r.paper_id,
        title: r.paper_subtitle ? `${r.paper_title}——${r.paper_subtitle}` : r.paper_title,
        authors,
        journal: r.journal_name,
        pub_year: r.pub_year,
        issue: r.issue,
        page_range: r.page_start ? `${r.page_start}–${r.page_end ?? ''}` : null,
      },
      core_question: r.core_question,
      research_design: r.research_design,
      literature_critique: r.literature_critique,
      causal_chain_summary: `${xPart} ⟹ ${mPart} ⟹ ${yPart}`,
      independent_vars: ivs,
      mechanism_chain: mechs.map((m) => ({
        ...m,
        page_anchors: (m.evidence_pages ?? []).map((pg) => formatPrintedPage(pg, r.printed_page_offset)),
      })),
      dependent_var: r.dependent_var,
      scope_conditions: r.scope_conditions,
      competing_explanations: comps,
      empirical_cases: cases,
    };
  });

  return {
    count: items.length,
    ...(isoRes.query_axes.length > 0 ? { query_causal_axes: isoRes.query_axes } : {}),
    paradigm_breakdown: Object.fromEntries(paradigmsSeen.entries()),
    items,
    synthesis_guidance:
      '请按“解释路径编组 → 各路径因果机制与隐含前提（scope conditions）对比 → 既有解释未闭合的机制黑箱或边界错位”组织文献对话，严禁按“学者A认为……学者B认为……”逐篇罗列；所有正式引述请调用 verify_citation 核查原文与印刷页码。',
  };
}

// ---------------------------------------------------------------------------
// 2. 写作专用目标期刊句法卡调取（fetch_style_cards）
// ---------------------------------------------------------------------------

export interface FetchWritingCardsQuery {
  journal?: string;
  section_type?: SectionType;
  rhetorical_move?: string;
  q?: string;
  language?: 'zh' | 'en';
  only_approved?: boolean;
  allow_group_fallback?: boolean;
  limit?: number;
  /** 写作项目（用于叠加项目内候选行文规则） */
  project_id?: string;
}

interface RawWritingCard {
  id: string;
  paper_id: string;
  paper_title: string;
  pub_year: number | null;
  journal_id: string | null;
  journal_name: string | null;
  language: 'zh' | 'en';
  section_type: SectionType;
  move_name: string | null;
  abstract_skeleton: string;
  original_excerpt: string;
  excerpt_pdf_page: number;
  printed_page: string | null;
  connectors: string;
  usage_notes: string | null;
  review_status: string;
  validation_warnings: string | null;
}

/** 同组论文去重轮转采样：优先让不同论文轮流入选，避免 10 张卡全出自同一篇论文。 */
function diversifyByPaper<T extends { paper_id: string }>(rows: T[], limit: number): T[] {
  const buckets = new Map<string, T[]>();
  for (const r of rows) {
    const arr = buckets.get(r.paper_id) ?? [];
    arr.push(r);
    buckets.set(r.paper_id, arr);
  }
  const out: T[] = [];
  let added = true;
  while (out.length < limit && added) {
    added = false;
    for (const arr of buckets.values()) {
      if (arr.length > 0 && out.length < limit) {
        out.push(arr.shift()!);
        added = true;
      }
    }
  }
  return out;
}

export { isWepJournal } from './journals';

const WRITING_CONSTRAINTS = [
  '1. 【第一主基准：库内 C 刊重要文章文法】重点学习库内 CSSCI 核心期刊重要文章的 abstract_skeleton 句法推进骨架、单主干长复句分句结构、connectors 转折搭配及 reference_only_excerpt 的学术书面语密度，填入当前议题的全新论证内容。',
  '2. 【《世界经济与政治》跨刊隔离】《世界经济与政治》文风偏高度理论化与抽象化，仅在主投该刊时重点参考；投其他期刊或通用写作时优先学习目标刊与其他主流 C 刊文法，对该刊风格仅作次要参考。',
  '3. 【指令必执行、习惯必固化，个人文笔让位 C 刊文法】对话协同中 Jasmine 当场下达的指令与已固化行文要求必须严格执行，她提出的新习惯与要求必须原话留痕、沉淀并固化；同时个人随手文笔偏好让位于库内主流 C 刊成熟学术句法（即“按她的指令和固化要求改，用 C 刊的厚重学术复句写”），严禁照搬 reference_only_excerpt 中的具体国家、事件或连续超过 8 个汉字的原句表述。',
];

export async function fetchStyleCardsForWriting(db: D1Database, q: FetchWritingCardsQuery) {
  let targetJournal: JournalRow | null = null;
  if (q.journal) {
    targetJournal = await findJournalByName(db, q.journal);
    if (!targetJournal) throw new DomainValidationError('journal_not_found', `未找到期刊“${q.journal}”。`);
  }
  const targetIsWep = isWepJournal(targetJournal);

  let moveTermId: string | undefined;
  let moveResolvedName: string | undefined;
  if (q.rhetorical_move) {
    const t = await findTerm(db, 'rhetorical_move', q.rhetorical_move);
    if (!t) throw new DomainValidationError('term_not_found', `词表（rhetorical_move）中未找到“${q.rhetorical_move}”。`);
    moveTermId = t.id;
    moveResolvedName = t.name;
  }

  const limit = Math.min(Math.max(q.limit ?? 8, 1), 20);
  const tokens = (q.q ?? '')
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 6);
  const longTokens = tokens.filter((t) => [...t].length >= 3);
  const shortTokens = tokens.filter((t) => [...t].length < 3);

  async function runPoolQuery(journalScope: {
    mode: 'exact' | 'group_non_wep' | 'cssci_non_wep' | 'group_wep_only' | 'all';
  }): Promise<(RawWritingCard & { journal_tier: string | null; paper_status: string })[]> {
    const where: string[] = ["sc.review_status != 'rejected'"];
    const params: unknown[] = [];

    if (q.only_approved) where.push("sc.review_status = 'approved'");
    if (q.section_type) (where.push('sc.section_type = ?'), params.push(q.section_type));
    if (moveTermId) (where.push('sc.move_term_id = ?'), params.push(moveTermId));
    const lang = q.language ?? targetJournal?.language;
    if (lang) (where.push('sc.language = ?'), params.push(lang));

    if (journalScope.mode === 'exact' && targetJournal) {
      where.push('coalesce(sc.journal_id, p.journal_id) = ?');
      params.push(targetJournal.id);
    } else if (journalScope.mode === 'group_non_wep' && targetJournal) {
      where.push('coalesce(sc.journal_id, p.journal_id) != ?');
      params.push(targetJournal.id);
      where.push("(coalesce(sc.journal_id, p.journal_id, '') != 'jn_zh_001' AND coalesce(j.name_zh, '') != '世界经济与政治')");
      if (targetJournal.journal_group) {
        where.push('j.journal_group = ?');
        params.push(targetJournal.journal_group);
      } else {
        where.push('j.tier = ?');
        params.push(targetJournal.tier);
      }
    } else if (journalScope.mode === 'cssci_non_wep') {
      if (targetJournal) {
        where.push('coalesce(sc.journal_id, p.journal_id) != ?');
        params.push(targetJournal.id);
      }
      where.push("(coalesce(sc.journal_id, p.journal_id, '') != 'jn_zh_001' AND coalesce(j.name_zh, '') != '世界经济与政治')");
      where.push("j.tier IN ('CSSCI', 'SSCI', 'CSSCI_EXT')");
    } else if (journalScope.mode === 'group_wep_only' && targetJournal) {
      where.push('coalesce(sc.journal_id, p.journal_id) != ?');
      params.push(targetJournal.id);
      where.push("(coalesce(sc.journal_id, p.journal_id) = 'jn_zh_001' OR j.name_zh = '世界经济与政治')");
      if (targetJournal.journal_group) {
        where.push('j.journal_group = ?');
        params.push(targetJournal.journal_group);
      } else {
        where.push('j.tier = ?');
        params.push(targetJournal.tier);
      }
    }

    if (longTokens.length > 0) {
      const ftsMatch = longTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
      where.push('sc.rowid IN (SELECT rowid FROM style_cards_fts WHERE style_cards_fts MATCH ?)');
      params.push(ftsMatch);
    }
    for (const t of shortTokens) {
      const like = `%${t}%`;
      where.push("(sc.abstract_skeleton LIKE ? OR sc.connectors LIKE ? OR coalesce(sc.usage_notes, '') LIKE ?)");
      params.push(like, like, like);
    }

    const wepOrderClause = targetIsWep
      ? "CASE WHEN (coalesce(sc.journal_id, p.journal_id) = 'jn_zh_001' OR j.name_zh = '世界经济与政治') THEN 0 ELSE 1 END,"
      : "CASE WHEN (coalesce(sc.journal_id, p.journal_id) = 'jn_zh_001' OR j.name_zh = '世界经济与政治') THEN 1 ELSE 0 END,";

    const { results } = await db
      .prepare(
        `SELECT sc.id, sc.paper_id, p.title AS paper_title, p.pub_year, p.status AS paper_status,
                coalesce(sc.journal_id, p.journal_id) AS journal_id, j.name_zh AS journal_name, j.tier AS journal_tier,
                sc.language, sc.section_type, t.name AS move_name, sc.abstract_skeleton, sc.original_excerpt,
                sc.excerpt_pdf_page, pg.printed_page, sc.connectors, sc.usage_notes,
                sc.review_status, sc.validation_warnings
         FROM style_cards sc
         JOIN papers p ON p.id = sc.paper_id
         LEFT JOIN journals j ON j.id = coalesce(sc.journal_id, p.journal_id)
         LEFT JOIN taxonomy_terms t ON t.id = sc.move_term_id
         LEFT JOIN paper_pages pg ON pg.paper_id = sc.paper_id AND pg.pdf_page = sc.excerpt_pdf_page
         WHERE ${where.join(' AND ')}
         ORDER BY
           ${wepOrderClause}
           CASE j.tier WHEN 'CSSCI' THEN 0 WHEN 'SSCI' THEN 0 WHEN 'CSSCI_EXT' THEN 1 ELSE 2 END,
           CASE WHEN coalesce(sc.validation_warnings, '[]') = '[]' THEN 0 ELSE 1 END,
           CASE sc.review_status WHEN 'approved' THEN 0 ELSE 1 END,
           CASE p.status WHEN 'reviewed' THEN 0 WHEN 'style_done' THEN 1 ELSE 2 END,
           sc.updated_at DESC
         LIMIT ?`,
      )
      .bind(...params, limit * 5)
      .all<RawWritingCard & { journal_tier: string | null; paper_status: string }>();
    return results;
  }

  let chosen: {
    row: RawWritingCard & { journal_tier: string | null; paper_status: string };
    match_tier: 'target_journal' | 'same_journal_group' | 'corpus';
    tier_rank: number;
  }[] = [];

  if (targetJournal) {
    const exactPool = diversifyByPaper(await runPoolQuery({ mode: 'exact' }), limit);
    chosen = exactPool.map((row) => ({ row, match_tier: 'target_journal', tier_rank: 0 }));

    if (chosen.length < limit && q.allow_group_fallback !== false) {
      const seenIds = new Set(chosen.map((c) => c.row.id));
      // 1) 同组主流非《世界经济与政治》C刊优先均衡补齐（防单刊垄断）
      const nonWepGroup = diversifyByJournalAndPaper(
        (await runPoolQuery({ mode: 'group_non_wep' })).filter((r) => !seenIds.has(r.id)),
        limit - chosen.length,
        { targetJournalId: targetJournal.id, maxPerNonTargetJournal: 2 },
      );
      for (const row of nonWepGroup) {
        seenIds.add(row.id);
        chosen.push({ row, match_tier: 'same_journal_group', tier_rank: 1 });
      }

      // 2) 全库主流非《世界经济与政治》C刊（CSSCI / CSSCI_EXT）重要文章跨刊均衡补齐
      if (chosen.length < limit) {
        const nonWepCssci = diversifyByJournalAndPaper(
          (await runPoolQuery({ mode: 'cssci_non_wep' })).filter((r) => !seenIds.has(r.id)),
          limit - chosen.length,
          { targetJournalId: targetJournal.id, maxPerNonTargetJournal: 2 },
        );
        for (const row of nonWepCssci) {
          seenIds.add(row.id);
          chosen.push({ row, match_tier: 'corpus', tier_rank: 2 });
        }
      }

      // 3) 仅当主流非《世界经济与政治》C刊仍不足时，才将《世界经济与政治》作为次要兜底参考纳入
      if (chosen.length < limit && !targetIsWep) {
        const wepGroup = diversifyByPaper(
          (await runPoolQuery({ mode: 'group_wep_only' })).filter((r) => !seenIds.has(r.id)),
          limit - chosen.length,
        );
        for (const row of wepGroup) {
          seenIds.add(row.id);
          chosen.push({ row, match_tier: 'same_journal_group', tier_rank: 3 });
        }
        if (chosen.length < limit) {
          const allRemain = diversifyByJournalAndPaper(
            (await runPoolQuery({ mode: 'all' })).filter((r) => !seenIds.has(r.id)),
            limit - chosen.length,
            { targetJournalId: targetJournal.id, maxPerNonTargetJournal: 2 },
          );
          for (const row of allRemain) {
            seenIds.add(row.id);
            chosen.push({ row, match_tier: 'corpus', tier_rank: 4 });
          }
        }
      }
    }
  } else {
    const rawAll = await runPoolQuery({ mode: 'all' });
    const nonWepFirst = rawAll.filter((r) => !isWepJournal({ id: r.journal_id, name_zh: r.journal_name }));
    const wepTail = rawAll.filter((r) => isWepJournal({ id: r.journal_id, name_zh: r.journal_name }));
    const pickedNonWep = diversifyByJournalAndPaper(nonWepFirst, limit, { maxPerNonTargetJournal: 2 });
    chosen = pickedNonWep.map((row) => ({
      row,
      match_tier: 'corpus' as const,
      tier_rank: row.journal_tier === 'CSSCI' || row.journal_tier === 'SSCI' ? 1 : 2,
    }));
    if (chosen.length < limit) {
      const pickedWep = diversifyByPaper(wepTail, limit - chosen.length);
      chosen.push(...pickedWep.map((row) => ({ row, match_tier: 'corpus' as const, tier_rank: 3 })));
    }
  }

  // 当传入 q 检索句法/因果意图但字面 FTS5/LIKE 未凑够 limit 时，按去事实化句法骨架同构向量补齐
  const cardIsoMap = new Map<string, SemanticIsomorphismHit>();
  if (q.q?.trim() && chosen.length < limit) {
    const lang = (q.language ?? targetJournal?.language ?? null) as 'zh' | 'en' | null;
    const isoRes = await searchSemanticIsomorphism(db, {
      entity_type: 'style_card',
      query_text: q.q,
      language: lang,
      section_type: q.section_type ?? null,
      top_k: Math.max(limit * 4, 32),
      min_similarity: 0.14,
    });
    for (const h of isoRes.hits) cardIsoMap.set(h.entity_id, h);
    const seenIds = new Set(chosen.map((c) => c.row.id));
    const missingIds = isoRes.hits
      .map((h) => h.entity_id)
      .filter((id) => !seenIds.has(id))
      .slice(0, 40);

    if (missingIds.length > 0) {
      const semWhere: string[] = [
        "sc.review_status != 'rejected'",
        `sc.id IN (${missingIds.map(() => '?').join(',')})`,
      ];
      const semParams: unknown[] = [...missingIds];
      if (q.only_approved) semWhere.push("sc.review_status = 'approved'");
      if (q.section_type) (semWhere.push('sc.section_type = ?'), semParams.push(q.section_type));
      if (moveTermId) (semWhere.push('sc.move_term_id = ?'), semParams.push(moveTermId));
      if (lang) (semWhere.push('sc.language = ?'), semParams.push(lang));
      if (targetJournal && q.allow_group_fallback === false) {
        semWhere.push('coalesce(sc.journal_id, p.journal_id) = ?');
        semParams.push(targetJournal.id);
      }

      const { results: semRows } = await db
        .prepare(
          `SELECT sc.id, sc.paper_id, p.title AS paper_title, p.pub_year, p.status AS paper_status,
                  coalesce(sc.journal_id, p.journal_id) AS journal_id, j.name_zh AS journal_name, j.journal_group, j.tier AS journal_tier,
                  sc.language, sc.section_type, t.name AS move_name, sc.abstract_skeleton, sc.original_excerpt,
                  sc.excerpt_pdf_page, pg.printed_page, sc.connectors, sc.usage_notes,
                  sc.review_status, sc.validation_warnings
           FROM style_cards sc
           JOIN papers p ON p.id = sc.paper_id
           LEFT JOIN journals j ON j.id = coalesce(sc.journal_id, p.journal_id)
           LEFT JOIN taxonomy_terms t ON t.id = sc.move_term_id
           LEFT JOIN paper_pages pg ON pg.paper_id = sc.paper_id AND pg.pdf_page = sc.excerpt_pdf_page
           WHERE ${semWhere.join(' AND ')}`,
        )
        .bind(...semParams)
        .all<RawWritingCard & { journal_group: string | null; journal_tier: string | null; paper_status: string }>();

      semRows.sort((a, b) => (cardIsoMap.get(b.id)?.similarity ?? 0) - (cardIsoMap.get(a.id)?.similarity ?? 0));

      const exactSem = targetJournal ? semRows.filter((r) => r.journal_id === targetJournal.id) : [];
      const nonWepSem = semRows.filter(
        (r) =>
          (!targetJournal || r.journal_id !== targetJournal.id) &&
          !isWepJournal({ id: r.journal_id, name_zh: r.journal_name }),
      );
      const wepSem = semRows.filter(
        (r) =>
          (!targetJournal || r.journal_id !== targetJournal.id) &&
          isWepJournal({ id: r.journal_id, name_zh: r.journal_name }),
      );

      for (const row of diversifyByPaper(exactSem, limit - chosen.length)) {
        chosen.push({ row, match_tier: 'target_journal', tier_rank: 0 });
      }
      if (chosen.length < limit) {
        const pickedSem = diversifyByJournalAndPaper(nonWepSem, limit - chosen.length, {
          targetJournalId: targetJournal?.id ?? null,
          maxPerNonTargetJournal: 2,
        });
        for (const row of pickedSem) {
          const sameGroup = Boolean(
            targetJournal &&
              ((targetJournal.journal_group && row.journal_group === targetJournal.journal_group) ||
                (!targetJournal.journal_group && row.journal_tier === targetJournal.tier)),
          );
          chosen.push({
            row,
            match_tier: sameGroup ? 'same_journal_group' : 'corpus',
            tier_rank: sameGroup ? 1 : 2,
          });
        }
      }
      if (chosen.length < limit && wepSem.length > 0) {
        for (const row of diversifyByPaper(wepSem, limit - chosen.length)) {
          chosen.push({
            row,
            match_tier: targetJournal ? 'same_journal_group' : 'corpus',
            tier_rank: targetIsWep ? 0 : 3,
          });
        }
      }
    }
  }

  const profileBundle = targetJournal ? await getJournalProfileBundle(db, targetJournal.id, { include_stats: false }) : null;
  const activeProfile = profileBundle?.current_profile;

  // P5 行文记忆：强制排除 3 次坚决否定卡；排序保持「目标刊 > 主流非WEP核心C刊 > WEP次要参考」，个人偏好分仅在同层级内作次要排序
  const applicableRules = await resolveApplicableRules(db, {
    journal_id: targetJournal?.id ?? null,
    section_type: q.section_type ?? null,
    language: q.language ?? targetJournal?.language ?? 'zh',
    project_id: q.project_id ?? null,
  });
  const annotations = await annotateCards(db, chosen.map((c) => c.row.id), applicableRules);
  const reranked = rerankCards(
    chosen.map((c) => ({ ...c, id: c.row.id })),
    annotations,
  );
  chosen = reranked.kept;

  return {
    target: {
      journal: targetJournal?.name_zh ?? null,
      section_type: q.section_type ?? null,
      section_label: q.section_type ? SECTION_LABELS[q.section_type] : null,
      rhetorical_move: moveResolvedName ?? null,
      exact_journal_matches: chosen.filter((c) => c.match_tier === 'target_journal').length,
      fallback_group_matches: chosen.filter((c) => c.match_tier === 'same_journal_group').length,
    },
    ...(activeProfile
      ? {
          journal_profile_guidance: {
            version: activeProfile.version,
            review_status: activeProfile.review_status,
            summary: activeProfile.summary,
            stylistic_traits: activeProfile.stylistic_traits,
            taboos: activeProfile.taboos,
          },
        }
      : {}),
    writing_constraints: WRITING_CONSTRAINTS,
    ...(reranked.excluded.length
      ? { excluded_by_style_memory: { count: reranked.excluded.length, reason: '与 Jasmine 多次明确否定的写法冲突，已从检索结果排除。' } }
      : {}),
    cards: chosen.map(({ row, match_tier }) => {
      const cardIsWep = isWepJournal({ id: row.journal_id, name_zh: row.journal_name });
      const isoHit = cardIsoMap.get(row.id);
      return {
        id: row.id,
        match_tier,
        ...(isoHit ? { isomorphism_score: isoHit.similarity } : {}),
        ...(isoHit && isoHit.shared_axes.length > 0 ? { shared_logic_axes: isoHit.shared_axes } : {}),
        ...(!targetIsWep && cardIsWep
          ? {
              register_caution:
                '《世界经济与政治》文风偏高度理论化与抽象化，非投该刊时仅作次要句法参考，请优先对齐目标刊及主流C刊的语域尺度。',
            }
          : {}),
        style_memory: (() => {
          const a = annotations.get(row.id);
          if (!a || (!a.tension.length && !a.exemplifies.length && !a.exceptions.length && !a.preference_score)) return undefined;
          return {
            preference_score: a.preference_score,
            ...(a.tension.length ? { tension_with_rules: a.tension } : {}),
            ...(a.exemplifies.length ? { matches_your_preferences: a.exemplifies } : {}),
            ...(a.exceptions.length ? { allowed_exceptions: a.exceptions } : {}),
          };
        })(),
        review_status: row.review_status,
        journal: row.journal_name,
        section_type: row.section_type,
        rhetorical_move: row.move_name,
        abstract_skeleton: row.abstract_skeleton,
        connectors: parseJson<string[]>(row.connectors, []),
        usage_notes: row.usage_notes,
        warnings: parseJson<string[]>(row.validation_warnings, []),
        reference_only_excerpt: {
          do_not_copy: true,
          text: row.original_excerpt,
          source_paper: row.paper_title,
          pub_year: row.pub_year,
          pdf_page: row.excerpt_pdf_page,
          printed_page: row.printed_page,
        },
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// 3. 跨期刊风格与结构对比（compare_journals）
// ---------------------------------------------------------------------------

export interface CompareJournalsQuery {
  journals: string[];
  section_type?: SectionType;
  rhetorical_move?: string;
}

export async function compareJournals(db: D1Database, q: CompareJournalsQuery) {
  if (q.journals.length < 2 || q.journals.length > 5) {
    throw new DomainValidationError('invalid_journal_count', 'compare_journals 需要指定 2–5 本期刊进行对比。');
  }

  let moveTermId: string | undefined;
  let moveName: string | undefined;
  if (q.rhetorical_move) {
    const t = await findTerm(db, 'rhetorical_move', q.rhetorical_move);
    if (!t) throw new DomainValidationError('term_not_found', `词表（rhetorical_move）中未找到“${q.rhetorical_move}”。`);
    moveTermId = t.id;
    moveName = t.name;
  }

  const resolvedJournals: JournalRow[] = [];
  const seen = new Set<string>();
  for (const raw of q.journals) {
    const byId = await getJournal(db, raw);
    const j = byId ?? (await findJournalByName(db, raw));
    if (!j) throw new DomainValidationError('journal_not_found', `未找到期刊“${raw}”。`);
    if (!seen.has(j.id)) {
      seen.add(j.id);
      resolvedJournals.push(j);
    }
  }
  if (resolvedJournals.length < 2) {
    throw new DomainValidationError('invalid_journal_count', '请提供至少 2 本不同的期刊进行对比。');
  }

  const comparisons = [];
  for (const j of resolvedJournals) {
    const [bundle, stats] = await Promise.all([
      getJournalProfileBundle(db, j.id, { include_stats: false }),
      getJournalCorpusStats(db, j.id),
    ]);

    const cardWhere = ["sc.journal_id = ?", "sc.review_status != 'rejected'"];
    const cardParams: unknown[] = [j.id];
    if (q.section_type) (cardWhere.push('sc.section_type = ?'), cardParams.push(q.section_type));
    if (moveTermId) (cardWhere.push('sc.move_term_id = ?'), cardParams.push(moveTermId));

    const [focusMovesRes, sampleCardsRes] = await db.batch([
      db
        .prepare(
          `SELECT coalesce(t.name, '未分类动作') AS move_name, count(*) AS count
           FROM style_cards sc LEFT JOIN taxonomy_terms t ON t.id = sc.move_term_id
           WHERE ${cardWhere.join(' AND ')}
           GROUP BY move_name ORDER BY count DESC LIMIT 8`,
        )
        .bind(...cardParams),
      db
        .prepare(
          `SELECT sc.id, sc.section_type, t.name AS move_name, sc.abstract_skeleton, sc.connectors, sc.usage_notes, sc.review_status
           FROM style_cards sc LEFT JOIN taxonomy_terms t ON t.id = sc.move_term_id
           WHERE ${cardWhere.join(' AND ')}
           ORDER BY
             CASE WHEN coalesce(sc.validation_warnings, '[]') = '[]' THEN 0 ELSE 1 END,
             CASE sc.review_status WHEN 'approved' THEN 0 ELSE 1 END,
             sc.updated_at DESC
           LIMIT 4`,
        )
        .bind(...cardParams),
    ]);

    const prof = bundle?.current_profile;
    comparisons.push({
      journal: {
        id: j.id,
        name_zh: j.name_zh,
        name_en: j.name_en,
        tier: j.tier,
        group: j.journal_group,
        sponsor: j.sponsor,
        citation_style: j.citation_style,
        submission_notes: j.submission_notes,
      },
      profile: prof && {
        version: prof.version,
        review_status: prof.review_status,
        based_on_count: prof.based_on_paper_ids.length,
        summary: prof.summary,
        structure_patterns: prof.structure_patterns,
        preferred_moves: prof.preferred_moves,
        stylistic_traits: prof.stylistic_traits,
        taboos: prof.taboos,
        citation_format: prof.citation_format,
      },
      corpus_metrics: {
        paper_count: stats.paper_count,
        avg_page_count: stats.avg_page_count,
        theory_model_count: stats.theory_model_count,
        style_card_count: stats.style_card_count,
        top_paradigms: stats.top_paradigms.slice(0, 5),
        top_methodologies: stats.top_methodologies.slice(0, 5),
        section_distribution: stats.section_distribution,
        focused_moves: (focusMovesRes?.results ?? []) as { move_name: string; count: number }[],
      },
      representative_skeletons: ((sampleCardsRes?.results ?? []) as {
        id: string;
        section_type: string;
        move_name: string | null;
        abstract_skeleton: string;
        connectors: string;
        usage_notes: string | null;
        review_status: string;
      }[]).map((c) => ({
        id: c.id,
        section_type: c.section_type,
        rhetorical_move: c.move_name,
        abstract_skeleton: c.abstract_skeleton,
        connectors: parseJson<string[]>(c.connectors, []),
        usage_notes: c.usage_notes,
        review_status: c.review_status,
      })),
    });
  }

  return {
    focus: {
      section_type: q.section_type ?? null,
      section_label: q.section_type ? SECTION_LABELS[q.section_type] : null,
      rhetorical_move: moveName ?? null,
    },
    journals: comparisons,
  };
}

// ---------------------------------------------------------------------------
// 4. 引文与论点防幻觉核查 + 目标期刊注释格式化（verify_citation）
// ---------------------------------------------------------------------------

export interface VerifyCitationQuery {
  claim_or_query: string;
  author?: string;
  pub_year?: number;
  paper_id?: string;
  source_journal?: string;
  target_journal?: string;
  limit?: number;
}

interface RawCitationCandidate {
  paper_id: string;
  title: string;
  subtitle: string | null;
  title_en: string | null;
  authors: string;
  journal_name: string | null;
  journal_name_en: string | null;
  pub_year: number | null;
  volume: string | null;
  issue: string | null;
  page_start: string | null;
  page_end: string | null;
  doi: string | null;
  language: 'zh' | 'en';
  pdf_page: number;
  printed_page: string | null;
  quality: string;
  text_source: string;
  body_text: string;
  footnote_text: string;
}

function buildExcerptSnippet(text: string, terms: string[], radius = 85): string {
  for (const t of terms) {
    const idx = text.toLowerCase().indexOf(t.toLowerCase());
    if (idx >= 0) {
      const s = Math.max(0, idx - radius);
      const e = Math.min(text.length, idx + t.length + radius);
      return `${s > 0 ? '…' : ''}${text.slice(s, e)}${e < text.length ? '…' : ''}`;
    }
  }
  return text.length > radius * 2 ? `${text.slice(0, radius * 2)}…` : text;
}

/** 生成国内国关 CSSCI 通用页下注格式（《世界经济与政治》《中国社会科学》体例）及英文 Chicago/SSCI 格式。 */
export function formatAcademicCitations(c: {
  language: 'zh' | 'en';
  title: string;
  subtitle: string | null;
  authors: Author[];
  journal_name: string | null;
  journal_name_en: string | null;
  pub_year: number | null;
  volume: string | null;
  issue: string | null;
  page_start: string | null;
  page_end: string | null;
  printed_page: string | null;
  pdf_page: number;
}): {
  cssci_footnote: string;
  ssci_footnote: string;
  inline_author_year: string;
  cssci_bibliography: string;
  ssci_bibliography: string;
  cssci_short: string;
  ssci_short: string;
  page_warning?: string;
} {
  const pageWarning = !c.printed_page
    ? `该页尚未标定期刊印刷页码（当前仅知 PDF 第 ${c.pdf_page} 页），正式投稿前请核对原刊页码。`
    : undefined;

  const fullTitle = c.subtitle ? `${c.title}——${c.subtitle}` : c.title;
  const names = c.authors.map((a) => a.name).filter(Boolean);
  const englishSurname = (name: string) => {
    const trimmed = name.trim();
    if (trimmed.includes(',')) return trimmed.split(',')[0]!.trim() || trimmed;
    return trimmed.split(/\s+/).pop() ?? trimmed;
  };

  if (c.language === 'en') {
    const authorStr = names.length ? names.join(', ') : 'Unknown Author';
    const jName = c.journal_name_en || c.journal_name || 'Unknown Journal';
    const volPart = c.volume ? `, Vol. ${c.volume}` : '';
    const noPart = c.issue ? `, No. ${c.issue}` : '';
    const yearPart = c.pub_year ? ` (${c.pub_year})` : '';
    const pgPart = c.printed_page ? `, p. ${c.printed_page}` : c.page_start ? `, pp. ${c.page_start}–${c.page_end ?? ''}` : '';
    const bibPg = c.page_start ? `, pp. ${c.page_start}–${c.page_end ?? ''}` : '';
    const firstSurname = names[0] ? englishSurname(names[0]) : 'Author';
    const inlineAuthor = names.length > 2 ? `${firstSurname} et al.` : names.length === 2 ? `${firstSurname} and ${englishSurname(names[1]!)}` : firstSurname;
    const shortPage = c.printed_page ? `, p. ${c.printed_page}` : '';
    return {
      cssci_footnote: `${authorStr}, “${fullTitle},” ${jName}${volPart}${noPart}${yearPart}${pgPart}.`,
      ssci_footnote: `${authorStr}, "${fullTitle}," ${jName}${volPart}${noPart}${yearPart}${pgPart}.`,
      inline_author_year: `(${inlineAuthor} ${c.pub_year ?? 'n.d.'}${c.printed_page ? `, ${c.printed_page}` : ''})`,
      cssci_bibliography: `${authorStr}, “${fullTitle},” ${jName}${volPart}${noPart}${yearPart}${bibPg}.`,
      ssci_bibliography: `${authorStr}, "${fullTitle}," ${jName}${volPart}${noPart}${yearPart}${bibPg}.`,
      cssci_short: `${inlineAuthor}, “${fullTitle},”${shortPage || ` ${jName}`}.`,
      ssci_short: `${inlineAuthor}, "${fullTitle},"${shortPage || ` ${jName}`}.`,
      ...(pageWarning ? { page_warning: pageWarning } : {}),
    };
  }

  const authorZh = names.length > 3 ? `${names.slice(0, 3).join('、')}等` : names.join('、') || '佚名';
  const jZh = c.journal_name ? `《${c.journal_name}》` : '（未标期刊）';
  const yrIssue = `${c.pub_year ? `${c.pub_year}年` : ''}${c.issue ? `第${c.issue}期` : ''}`;
  const pageZh = c.printed_page
    ? `第${c.printed_page}页`
    : c.page_start
      ? `第${c.page_start}—${c.page_end ?? ''}页（待核具体页）`
      : `（PDF第${c.pdf_page}页，待核原刊印刷页码）`;

  const bibPageZh = c.page_start ? `第${c.page_start}—${c.page_end ?? ''}页` : '';
  const shortPageZh = c.printed_page ? `第${c.printed_page}页` : '';
  const shortAuthor = names[0] ?? '佚名';

  return {
    cssci_footnote: `${authorZh}：《${fullTitle}》，载${jZh}${yrIssue ? `${yrIssue}，` : ''}${pageZh}。`,
    ssci_footnote: `${authorZh}, "${fullTitle}," ${c.journal_name_en || c.journal_name || ''} ${c.pub_year ?? ''}${c.issue ? `(${c.issue})` : ''}${c.printed_page ? `: ${c.printed_page}` : ''}.`,
    inline_author_year: `（${shortAuthor}${names.length > 1 ? '等' : ''}，${c.pub_year ?? ''}${c.printed_page ? `：${c.printed_page}` : ''}）`,
    cssci_bibliography: `${authorZh}：《${fullTitle}》，载${jZh}${yrIssue ? `${yrIssue}` : ''}${bibPageZh ? `，${bibPageZh}` : ''}。`,
    ssci_bibliography: `${authorZh}, "${fullTitle}," ${c.journal_name_en || c.journal_name || ''} ${c.pub_year ?? ''}${c.issue ? `(${c.issue})` : ''}${c.page_start ? `: ${c.page_start}–${c.page_end ?? ''}` : ''}.`,
    cssci_short: `${shortAuthor}${names.length > 1 ? '等' : ''}：《${fullTitle}》${shortPageZh ? `，${shortPageZh}` : ''}。`,
    ssci_short: `${shortAuthor}${names.length > 1 ? ' et al.' : ''}, "${fullTitle},"${c.printed_page ? ` p. ${c.printed_page}` : ''}.`,
    ...(pageWarning ? { page_warning: pageWarning } : {}),
  };
}

export interface ExternalBibliography {
  authors?: string[];
  title?: string | null;
  container_title?: string | null;
  year?: number | null;
  volume?: string | null;
  issue?: string | null;
  pages?: string | null;
  publisher?: string | null;
  place?: string | null;
  doi?: string | null;
  url?: string | null;
  language?: 'zh' | 'en' | null;
  item_type?: 'journal' | 'book' | 'chapter' | 'report' | 'web' | 'other' | null;
}

/** 由结构化库外题录生成脚注、参考文献表与再次引用短格式；字段不足时回退到 source_citation。 */
export function formatExternalCitations(
  bib: ExternalBibliography | null | undefined,
  fallbackCitation: string,
  printedPage?: string | null,
): Record<string, string> {
  const fallback = fallbackCitation.trim();
  const authors = (bib?.authors ?? []).map((a) => a.trim()).filter(Boolean);
  const title = bib?.title?.trim() || '';
  if (!title && !authors.length) {
    return {
      cssci_footnote: fallback,
      ssci_footnote: fallback,
      cssci_bibliography: fallback,
      ssci_bibliography: fallback,
      cssci_short: fallback,
      ssci_short: fallback,
      inline_author_year: fallback,
    };
  }

  const lang = bib?.language === 'en' ? 'en' : 'zh';
  const container = bib?.container_title?.trim() || '';
  const year = bib?.year ?? null;
  const pages = printedPage?.trim() || bib?.pages?.trim() || '';
  const itemType = bib?.item_type ?? (container ? 'journal' : 'other');

  if (lang === 'en') {
    const authorStr = authors.length ? authors.join(', ') : 'Unknown Author';
    const surnameOf = (name: string) => {
      const trimmed = name.trim();
      if (trimmed.includes(',')) return trimmed.split(',')[0]!.trim() || trimmed;
      return trimmed.split(/\s+/).pop() ?? trimmed;
    };
    const firstSurname = authors[0] ? surnameOf(authors[0]) : 'Author';
    const inlineAuthor = authors.length > 2 ? `${firstSurname} et al.` : authors.length === 2 ? `${firstSurname} and ${surnameOf(authors[1]!)}` : firstSurname;
    const volPart = bib?.volume ? `, Vol. ${bib.volume}` : '';
    const noPart = bib?.issue ? `, No. ${bib.issue}` : '';
    const yearPart = year ? ` (${year})` : '';
    const pagePart = pages ? `, p. ${pages}` : '';
    const containerPart = container ? `, ${container}` : bib?.publisher ? `, ${bib.publisher}` : '';
    const footnote = `${authorStr}, "${title || fallback},"${containerPart}${volPart}${noPart}${yearPart}${pagePart}.`;
    const bibliography = `${authorStr}, "${title || fallback},"${containerPart}${volPart}${noPart}${yearPart}${bib?.pages ? `, pp. ${bib.pages}` : ''}.`;
    return {
      cssci_footnote: footnote,
      ssci_footnote: footnote,
      cssci_bibliography: bibliography,
      ssci_bibliography: bibliography,
      cssci_short: `${inlineAuthor}, "${title || fallback},"${pages ? ` p. ${pages}` : ''}.`,
      ssci_short: `${inlineAuthor}, "${title || fallback},"${pages ? ` p. ${pages}` : ''}.`,
      inline_author_year: `(${inlineAuthor} ${year ?? 'n.d.'}${pages ? `, ${pages}` : ''})`,
    };
  }

  const authorZh = authors.length > 3 ? `${authors.slice(0, 3).join('、')}等` : authors.join('、') || '佚名';
  const shortAuthor = authors[0] ?? '佚名';
  const yrIssue = `${year ? `${year}年` : ''}${bib?.issue ? `第${bib.issue}期` : ''}`;
  const pageZh = pages ? `第${pages}页` : '';
  let locus = '';
  if (itemType === 'book' || itemType === 'report') {
    locus = `${bib?.place ? `${bib.place}：` : ''}${bib?.publisher ?? ''}${year ? `，${year}年` : ''}`;
  } else if (container) {
    locus = `载《${container}》${yrIssue}`;
  } else if (bib?.url) {
    locus = bib.url;
  }
  const footnote = `${authorZh}：《${title || fallback}》${locus ? `，${locus}` : ''}${pageZh ? `，${pageZh}` : ''}。`;
  const bibliography = `${authorZh}：《${title || fallback}》${locus ? `，${locus}` : ''}${bib?.pages ? `，第${bib.pages}页` : ''}。`;
  return {
    cssci_footnote: footnote,
    ssci_footnote: `${authorZh}, "${title || fallback}," ${container} ${year ?? ''}${pages ? `: ${pages}` : ''}.`.replace(/\s+/g, ' ').trim(),
    cssci_bibliography: bibliography,
    ssci_bibliography: `${authorZh}, "${title || fallback}," ${container} ${year ?? ''}${bib?.pages ? `: ${bib.pages}` : ''}.`.replace(/\s+/g, ' ').trim(),
    cssci_short: `${shortAuthor}${authors.length > 1 ? '等' : ''}：《${title || fallback}》${pageZh ? `，${pageZh}` : ''}。`,
    ssci_short: `${shortAuthor}${authors.length > 1 ? ' et al.' : ''}, "${title || fallback},"${pages ? ` p. ${pages}` : ''}.`,
    inline_author_year: `（${shortAuthor}${authors.length > 1 ? '等' : ''}，${year ?? ''}${pages ? `：${pages}` : ''}）`,
  };
}

export async function verifyCitation(db: D1Database, q: VerifyCitationQuery) {
  const rawQuery = q.claim_or_query.trim();
  if (!rawQuery) throw new DomainValidationError('empty_query', 'claim_or_query 不能为空。');

  let sourceJournalId: string | undefined;
  if (q.source_journal) {
    const j = await findJournalByName(db, q.source_journal);
    if (!j) throw new DomainValidationError('journal_not_found', `未找到来源期刊“${q.source_journal}”。`);
    sourceJournalId = j.id;
  }

  let targetJournalGuidance: {
    journal: string;
    citation_style: string | null;
    profile_citation_format: string | null;
  } | null = null;
  if (q.target_journal) {
    const tj = await findJournalByName(db, q.target_journal);
    if (!tj) throw new DomainValidationError('journal_not_found', `未找到目标投稿期刊“${q.target_journal}”。`);
    const bundle = await getJournalProfileBundle(db, tj.id, { include_stats: false });
    targetJournalGuidance = {
      journal: tj.name_zh,
      citation_style: tj.citation_style,
      profile_citation_format: bundle?.current_profile?.citation_format ?? null,
    };
  }

  // 若输入是一整句带标点原句，先按标点与空白切出检索词，同时保留整句做逐字核验
  const splitTerms = rawQuery
    .split(/[\s,，。；;：:？！?!“”‘’"''()（）【】[\]—…]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
    .slice(0, 8);
  const terms = splitTerms.length > 0 ? splitTerms : [rawQuery];
  const longTerms = terms.filter((t) => [...t].length >= 3);
  const shortTerms = terms.filter((t) => [...t].length < 3);

  const filters: string[] = [];
  const fparams: unknown[] = [];
  if (q.paper_id) (filters.push('pg.paper_id = ?'), fparams.push(q.paper_id));
  if (sourceJournalId) (filters.push('p.journal_id = ?'), fparams.push(sourceJournalId));
  if (q.pub_year) (filters.push('p.pub_year = ?'), fparams.push(q.pub_year));
  if (q.author && q.author.trim()) (filters.push('p.authors LIKE ?'), fparams.push(`%${q.author.trim()}%`));

  const limit = Math.min(Math.max(q.limit ?? 8, 1), 20);
  let candidates: RawCitationCandidate[] = [];

  const selectCols = `
    SELECT pg.paper_id, p.title, p.subtitle, p.title_en, p.authors,
           j.name_zh AS journal_name, j.name_en AS journal_name_en,
           p.pub_year, p.volume, p.issue, p.page_start, p.page_end, p.doi, p.language,
           pg.pdf_page, pg.printed_page, pg.quality, pg.text_source, pg.body_text, pg.footnote_text
  `;

  if (longTerms.length > 0) {
    const ftsMatch = longTerms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' ');
    const shortSql = shortTerms.map(() => 'AND (pg.body_text LIKE ? OR pg.footnote_text LIKE ?)').join(' ');
    const shortBinds = shortTerms.flatMap((t) => [`%${t}%`, `%${t}%`]);
    const { results } = await db
      .prepare(
        `${selectCols}
         FROM paper_pages_fts
         JOIN paper_pages pg ON pg.rowid = paper_pages_fts.rowid
         JOIN papers p ON p.id = pg.paper_id
         LEFT JOIN journals j ON j.id = p.journal_id
         WHERE paper_pages_fts MATCH ? ${shortSql} ${filters.map((f) => `AND ${f}`).join(' ')}
         ORDER BY paper_pages_fts.rank
         LIMIT ?`,
      )
      .bind(ftsMatch, ...shortBinds, ...fparams, limit)
      .all<RawCitationCandidate>();
    candidates = results;
  } else {
    const likeSql = terms.map(() => '(pg.body_text LIKE ? OR pg.footnote_text LIKE ?)').join(' AND ');
    const likeBinds = terms.flatMap((t) => [`%${t}%`, `%${t}%`]);
    const { results } = await db
      .prepare(
        `${selectCols}
         FROM paper_pages pg
         JOIN papers p ON p.id = pg.paper_id
         LEFT JOIN journals j ON j.id = p.journal_id
         WHERE ${likeSql} ${filters.map((f) => `AND ${f}`).join(' ')}
         ORDER BY coalesce(p.pub_year, 0) DESC, pg.paper_id ASC, pg.pdf_page ASC
         LIMIT ?`,
      )
      .bind(...likeBinds, ...fparams, limit)
      .all<RawCitationCandidate>();
    candidates = results;
  }

  const normClaim = normalizeForExcerptMatch(rawQuery);
  const checkExact = normClaim.length >= 8;

  const hits = candidates.map((c) => {
    const authors = parseJson<Author[]>(c.authors, []);
    const normBody = checkExact ? normalizeForExcerptMatch(c.body_text) : '';
    const normFn = checkExact ? normalizeForExcerptMatch(c.footnote_text) : '';
    const exactInBody = checkExact && normBody.includes(normClaim);
    const exactInFn = checkExact && !exactInBody && normFn.includes(normClaim);
    const matchedIn: 'body' | 'footnote' =
      exactInFn || (!exactInBody && terms.some((t) => !c.body_text.includes(t) && c.footnote_text.includes(t)))
        ? 'footnote'
        : 'body';
    const sourceText = matchedIn === 'footnote' ? c.footnote_text : c.body_text;

    const citations = formatAcademicCitations({
      language: c.language,
      title: c.title,
      subtitle: c.subtitle,
      authors,
      journal_name: c.journal_name,
      journal_name_en: c.journal_name_en,
      pub_year: c.pub_year,
      volume: c.volume,
      issue: c.issue,
      page_start: c.page_start,
      page_end: c.page_end,
      printed_page: c.printed_page,
      pdf_page: c.pdf_page,
    });

    const warnings: string[] = [];
    if (c.quality !== 'ok') {
      warnings.push(`该页文本质量标记为 ${c.quality}（来源：${c.text_source}），直接引述前请提醒用户核对 PDF 原件。`);
    }
    if (citations.page_warning) warnings.push(citations.page_warning);

    return {
      paper_id: c.paper_id,
      title: c.subtitle ? `${c.title}——${c.subtitle}` : c.title,
      authors: authors.map((a) => a.name),
      journal: c.journal_name ?? c.journal_name_en,
      pub_year: c.pub_year,
      issue: c.issue,
      doi: c.doi,
      pdf_page: c.pdf_page,
      printed_page: c.printed_page,
      matched_in: matchedIn,
      exact_quote_verified: Boolean(exactInBody || exactInFn),
      evidence_snippet: buildExcerptSnippet(sourceText, terms),
      formatted_citations: {
        cssci_footnote: citations.cssci_footnote,
        ssci_footnote: citations.ssci_footnote,
        inline_author_year: citations.inline_author_year,
        cssci_bibliography: citations.cssci_bibliography,
        ssci_bibliography: citations.ssci_bibliography,
        cssci_short: citations.cssci_short,
        ssci_short: citations.ssci_short,
      },
      ...(warnings.length ? { warnings } : {}),
    };
  });

  return {
    query: rawQuery,
    hit_count: hits.length,
    ...(targetJournalGuidance ? { target_journal_citation_guidance: targetJournalGuidance } : {}),
    anti_hallucination_rule:
      '仅当 exact_quote_verified=true 时方可使用双引号直接引述原句；若为关键词/观点命中（exact_quote_verified=false），必须采用间接转述（如“参见……”）并严格使用返回的 printed_page，严禁凭记忆编造页码或改动引文措辞。',
    hits,
  };
}
