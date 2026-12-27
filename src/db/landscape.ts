import type { Actor } from '../env';
import { bigrams, containment, jaccard, normalizeTitle, parseRadarText, type RadarFormat } from '../domain/radar';
import { clip, d1LikePattern, newId, nowIso, parseJson } from '../lib/util';
import { PAPER_STATUS_LABELS, type PaperStatus } from '../shared/constants';
import { activityStmt } from './activity';
import { getJournalCorpusStats, getJournalProfileBundle } from './journals';
import type { Author } from './papers';
import { summarizeProjectExternalScan } from './sources';
import type { CompetingExplanation, EmpiricalCase, IndependentVar, MechanismStep } from './theory';
import { DomainValidationError } from './theory';

// ---------------------------------------------------------------------------
// 召回：关键词 → 相关论文 / 理论模型
// ---------------------------------------------------------------------------

const TRIGRAM_MIN = 3;
const DEEP_READ: PaperStatus[] = ['theory_done', 'style_done', 'reviewed'];

interface PaperHit {
  id: string;
  keywords: Set<string>;
  sources: Set<'meta' | 'analysis' | 'tag' | 'fulltext' | 'theory'>;
  fulltext_pages: number;
}

function cleanKeywords(kws: string[]): string[] {
  return [...new Set(kws.map((k) => k.replace(/[《》"'“”]/g, '').trim()).filter((k) => [...k].length >= 2))].slice(0, 10);
}

async function recallPapers(db: D1Database, keywords: string[]): Promise<Map<string, PaperHit>> {
  const hits = new Map<string, PaperHit>();
  const touch = (id: string, kw: string, src: PaperHit['sources'] extends Set<infer S> ? S : never, pages = 0) => {
    const h = hits.get(id) ?? { id, keywords: new Set(), sources: new Set(), fulltext_pages: 0 };
    h.keywords.add(kw);
    h.sources.add(src);
    h.fulltext_pages += pages;
    hits.set(id, h);
  };
  for (const kw of keywords) {
    const like = d1LikePattern(kw);
    const { results: meta } = await db
      .prepare(
        `SELECT p.id,
           (p.title LIKE ?1 OR coalesce(p.subtitle, '') LIKE ?1 OR p.keywords LIKE ?1 OR coalesce(p.abstract, '') LIKE ?1) AS m_meta,
           (coalesce(pa.core_question, '') LIKE ?1 OR coalesce(pa.core_argument, '') LIKE ?1 OR coalesce(pa.research_design, '') LIKE ?1) AS m_analysis,
           EXISTS (SELECT 1 FROM paper_tags pt JOIN taxonomy_terms tt ON tt.id = pt.term_id
                   WHERE pt.paper_id = p.id AND pt.review_status != 'rejected' AND (tt.name LIKE ?1 OR tt.aliases LIKE ?1)) AS m_tag
         FROM papers p LEFT JOIN paper_analysis pa ON pa.paper_id = p.id
         WHERE (p.title LIKE ?1 OR coalesce(p.subtitle, '') LIKE ?1 OR p.keywords LIKE ?1 OR coalesce(p.abstract, '') LIKE ?1
                OR coalesce(pa.core_question, '') LIKE ?1 OR coalesce(pa.core_argument, '') LIKE ?1 OR coalesce(pa.research_design, '') LIKE ?1
                OR EXISTS (SELECT 1 FROM paper_tags pt JOIN taxonomy_terms tt ON tt.id = pt.term_id
                           WHERE pt.paper_id = p.id AND pt.review_status != 'rejected' AND (tt.name LIKE ?1 OR tt.aliases LIKE ?1)))
         LIMIT 200`,
      )
      .bind(like)
      .all<{ id: string; m_meta: number; m_analysis: number; m_tag: number }>();
    for (const r of meta) {
      if (r.m_meta) touch(r.id, kw, 'meta');
      if (r.m_analysis) touch(r.id, kw, 'analysis');
      if (r.m_tag) touch(r.id, kw, 'tag');
    }

    // 全文：至少 2 页命中才计入，降低偶然提及噪声
    const ft =
      [...kw].length >= TRIGRAM_MIN
        ? await db
            .prepare(
              `SELECT paper_id, count(*) AS n FROM paper_pages_fts WHERE paper_pages_fts MATCH ? GROUP BY paper_id HAVING n >= 2 ORDER BY n DESC LIMIT 80`,
            )
            .bind(`"${kw.replace(/"/g, '""')}"`)
            .all<{ paper_id: string; n: number }>()
        : await db
            .prepare(
              `SELECT paper_id, count(*) AS n FROM paper_pages WHERE body_text LIKE ?1 OR footnote_text LIKE ?1 GROUP BY paper_id HAVING n >= 2 ORDER BY n DESC LIMIT 80`,
            )
            .bind(like)
            .all<{ paper_id: string; n: number }>();
    for (const r of ft.results) touch(r.paper_id, kw, 'fulltext', r.n);

    // 理论模型（FTS + LIKE）
    const isLong = [...kw].length >= TRIGRAM_MIN;
    const tmMatch = isLong
      ? `tm.rowid IN (SELECT rowid FROM theory_models_fts WHERE theory_models_fts MATCH ?1)`
      : `(tm.label LIKE ?1 OR tm.mechanism_chain LIKE ?1 OR coalesce(tm.dependent_var, '') LIKE ?1 OR tm.independent_vars LIKE ?1 OR coalesce(tm.scope_conditions, '') LIKE ?1)`;
    const { results: tms } = await db
      .prepare(`SELECT DISTINCT tm.paper_id FROM theory_models tm WHERE tm.review_status != 'rejected' AND ${tmMatch} LIMIT 100`)
      .bind(isLong ? `"${kw.replace(/"/g, '""')}"` : like)
      .all<{ paper_id: string }>();
    for (const r of tms) touch(r.paper_id, kw, 'theory');
  }
  return hits;
}

const relevanceScore = (h: PaperHit) =>
  h.keywords.size * 3 +
  (h.sources.has('analysis') ? 2 : 0) +
  (h.sources.has('theory') ? 2 : 0) +
  (h.sources.has('meta') ? 1.5 : 0) +
  (h.sources.has('tag') ? 1 : 0) +
  Math.min(Math.log2(1 + h.fulltext_pages), 3);

interface PaperInfo {
  id: string;
  title: string;
  subtitle: string | null;
  authors: string;
  status: PaperStatus;
  pub_year: number | null;
  journal_id: string | null;
  journal_name: string | null;
  abstract: string | null;
  core_question: string | null;
  core_argument: string | null;
}

async function loadPapers(db: D1Database, ids: string[]): Promise<Map<string, PaperInfo>> {
  if (!ids.length) return new Map();
  const { results } = await db
    .prepare(
      `SELECT p.id, p.title, p.subtitle, p.authors, p.status, p.pub_year, p.journal_id, j.name_zh AS journal_name, p.abstract,
              pa.core_question, pa.core_argument
       FROM papers p LEFT JOIN journals j ON j.id = p.journal_id LEFT JOIN paper_analysis pa ON pa.paper_id = p.id
       WHERE p.id IN (${ids.map(() => '?').join(',')})`,
    )
    .bind(...ids)
    .all<PaperInfo>();
  return new Map(results.map((r) => [r.id, r]));
}

interface ModelInfo {
  id: string;
  paper_id: string;
  label: string;
  paradigm: string | null;
  review_status: string;
  dependent_var: string | null;
  scope_conditions: string | null;
  ivs: IndependentVar[];
  mechs: MechanismStep[];
  comps: CompetingExplanation[];
  cases: EmpiricalCase[];
}

async function loadModels(db: D1Database, paperIds: string[]): Promise<ModelInfo[]> {
  if (!paperIds.length) return [];
  const { results } = await db
    .prepare(
      `SELECT tm.id, tm.paper_id, tm.label, t.name AS paradigm, tm.review_status, tm.dependent_var, tm.scope_conditions,
              tm.independent_vars, tm.mechanism_chain, tm.competing_explanations, tm.empirical_cases
       FROM theory_models tm LEFT JOIN taxonomy_terms t ON t.id = tm.paradigm_term_id
       WHERE tm.review_status != 'rejected' AND tm.paper_id IN (${paperIds.map(() => '?').join(',')})`,
    )
    .bind(...paperIds)
    .all<{
      id: string;
      paper_id: string;
      label: string;
      paradigm: string | null;
      review_status: string;
      dependent_var: string | null;
      scope_conditions: string | null;
      independent_vars: string;
      mechanism_chain: string;
      competing_explanations: string;
      empirical_cases: string;
    }>();
  return results.map((r) => ({
    id: r.id,
    paper_id: r.paper_id,
    label: r.label,
    paradigm: r.paradigm,
    review_status: r.review_status,
    dependent_var: r.dependent_var,
    scope_conditions: r.scope_conditions,
    ivs: parseJson<IndependentVar[]>(r.independent_vars, []),
    mechs: parseJson<MechanismStep[]>(r.mechanism_chain, []),
    comps: parseJson<CompetingExplanation[]>(r.competing_explanations, []),
    cases: parseJson<EmpiricalCase[]>(r.empirical_cases, []),
  }));
}

const chainOf = (m: ModelInfo) =>
  `${m.ivs.map((v) => v.name).join(' + ') || '（未单列 X）'} ⟹ ${m.mechs.map((s) => s.step).join(' → ') || '（未拆中介）'} ⟹ ${m.dependent_var ?? '（未单列 Y）'}`;

const paperTitle = (p: PaperInfo | undefined) => (p ? (p.subtitle ? `${p.title}——${p.subtitle}` : p.title) : '');

// ---------------------------------------------------------------------------
// 交叉表工具
// ---------------------------------------------------------------------------

function crossTable(pairs: { row: string; col: string; paper_id: string }[]) {
  const cells = new Map<string, Set<string>>();
  const rows = new Map<string, Set<string>>();
  const cols = new Map<string, Set<string>>();
  for (const p of pairs) {
    const k = `${p.row}\u0000${p.col}`;
    (cells.get(k) ?? cells.set(k, new Set()).get(k)!).add(p.paper_id);
    (rows.get(p.row) ?? rows.set(p.row, new Set()).get(p.row)!).add(p.paper_id);
    (cols.get(p.col) ?? cols.set(p.col, new Set()).get(p.col)!).add(p.paper_id);
  }
  const empty: { row: string; col: string; row_total: number; col_total: number }[] = [];
  for (const [r, rs] of rows) {
    for (const [c, cs] of cols) {
      if (!cells.has(`${r}\u0000${c}`)) empty.push({ row: r, col: c, row_total: rs.size, col_total: cs.size });
    }
  }
  empty.sort((a, b) => b.row_total + b.col_total - (a.row_total + a.col_total));
  return {
    rows: Object.fromEntries([...rows].map(([k, v]) => [k, v.size])),
    cols: Object.fromEntries([...cols].map(([k, v]) => [k, v.size])),
    filled: [...cells].map(([k, v]) => {
      const [row, col] = k.split('\u0000');
      return { row, col, count: v.size };
    }),
    empty_cells: empty.slice(0, 12),
  };
}

// ---------------------------------------------------------------------------
// S1 文献版图 + 七类缺口信号
// ---------------------------------------------------------------------------

export interface LandscapeInput {
  keywords: string[];
  direction?: string | null;
  journal_ids: string[];
  project_id?: string | null;
}

export async function buildTopicLandscape(db: D1Database, input: LandscapeInput) {
  const keywords = cleanKeywords(input.keywords);
  if (!keywords.length) throw new DomainValidationError('invalid_keywords', '请提供至少 1 个 ≥2 字的检索关键词。');

  const hits = await recallPapers(db, keywords);
  const ranked = [...hits.values()].sort((a, b) => relevanceScore(b) - relevanceScore(a)).slice(0, 80);
  const papers = await loadPapers(db, ranked.map((h) => h.id));
  const relIds = ranked.map((h) => h.id).filter((id) => papers.has(id));

  // 覆盖度
  const byStatus: Record<string, number> = {};
  for (const id of relIds) {
    const s = papers.get(id)!.status;
    byStatus[s] = (byStatus[s] ?? 0) + 1;
  }
  const compactHit = (h: PaperHit) => {
    const p = papers.get(h.id)!;
    return {
      id: p.id,
      title: paperTitle(p),
      authors: parseJson<Author[]>(p.authors, []).map((a) => a.name),
      journal: p.journal_name,
      pub_year: p.pub_year,
      status: p.status,
      status_label: PAPER_STATUS_LABELS[p.status],
      matched_keywords: [...h.keywords],
      matched_in: [...h.sources],
      relevance: Math.round(relevanceScore(h) * 10) / 10,
      core_question: p.core_question ? clip(p.core_question, 200) : null,
    };
  };
  const relevant = ranked.filter((h) => papers.has(h.id));

  // 理论模型（已有理论模型的论文视同已精读，即便状态未推进）
  const models = await loadModels(db, relIds);
  const modelPaperIds = new Set(models.filter((m) => m.review_status !== 'rejected').map((m) => m.paper_id));
  const isDeepRead = (id: string) => DEEP_READ.includes(papers.get(id)!.status) || modelPaperIds.has(id);
  const unread = relevant.filter((h) => !isDeepRead(h.id)).slice(0, 12).map(compactHit);
  const modelScore = new Map(relevant.map((h) => [h.id, relevanceScore(h)]));
  models.sort((a, b) => (modelScore.get(b.paper_id) ?? 0) - (modelScore.get(a.paper_id) ?? 0));
  const modelCompact = (m: ModelInfo) => ({
    model_id: m.id,
    paper_id: m.paper_id,
    paper_title: paperTitle(papers.get(m.paper_id)),
    label: m.label,
    paradigm: m.paradigm,
    review_status: m.review_status,
    causal_chain: chainOf(m),
  });

  // G1 机制冲突：相近被解释项 + 迥异中介机制
  const g1: unknown[] = [];
  for (let i = 0; i < models.length; i++) {
    for (let j = i + 1; j < models.length; j++) {
      const a = models[i]!;
      const b = models[j]!;
      if (a.paper_id === b.paper_id || !a.dependent_var || !b.dependent_var) continue;
      const dv = jaccard(bigrams(a.dependent_var), bigrams(b.dependent_var));
      const mech = jaccard(bigrams(a.mechs.map((s) => `${s.step} ${s.description}`).join(' ')), bigrams(b.mechs.map((s) => `${s.step} ${s.description}`).join(' ')));
      if (dv >= 0.2 && mech < 0.15) g1.push({ dv_similarity: Math.round(dv * 100) / 100, mechanism_overlap: Math.round(mech * 100) / 100, a: modelCompact(a), b: modelCompact(b) });
    }
  }
  (g1 as { dv_similarity: number; mechanism_overlap: number }[]).sort((x, y) => y.dv_similarity - y.mechanism_overlap - (x.dv_similarity - x.mechanism_overlap));

  // G2 边界外推
  const g2 = models
    .filter((m) => (m.scope_conditions ?? '').trim().length > 0)
    .slice(0, 8)
    .map((m) => ({ ...modelCompact(m), scope_conditions: clip(m.scope_conditions!, 400), cases: m.cases.map((c) => c.case).slice(0, 6) }));

  // G3 弱排他竞争性解释
  const g3 = models
    .flatMap((m) =>
      m.comps
        .filter((c) => (c.how_ruled_out ?? '').trim().length < 30 || !(c.evidence_pages ?? []).length)
        .map((c) => ({
          model_id: m.id,
          paper_id: m.paper_id,
          paper_title: paperTitle(papers.get(m.paper_id)),
          explanation: c.explanation,
          how_ruled_out: c.how_ruled_out,
          weakness: (c.how_ruled_out ?? '').trim().length < 30 ? '排他论证过简' : '排他论证缺少页码证据',
        })),
    )
    .slice(0, 10);

  // 标签：region / paradigm / subfield / methodology
  const tagRows = relIds.length
    ? (
        await db
          .prepare(
            `SELECT pt.paper_id, t.facet, t.name FROM paper_tags pt JOIN taxonomy_terms t ON t.id = pt.term_id
             WHERE pt.review_status != 'rejected' AND t.facet IN ('region', 'paradigm', 'subfield', 'methodology')
               AND pt.paper_id IN (${relIds.map(() => '?').join(',')})`,
          )
          .bind(...relIds)
          .all<{ paper_id: string; facet: string; name: string }>()
      ).results
    : [];
  const tagsOf = (pid: string, facet: string) => {
    const names = tagRows.filter((t) => t.paper_id === pid && t.facet === facet).map((t) => t.name);
    if (facet === 'paradigm') {
      for (const m of models) if (m.paper_id === pid && m.paradigm && !names.includes(m.paradigm)) names.push(m.paradigm);
    }
    return names;
  };
  const pairsFor = (rowFacet: string, colFacet: string) =>
    relIds.flatMap((pid) => tagsOf(pid, rowFacet).flatMap((r) => tagsOf(pid, colFacet).map((c) => ({ row: r, col: c, paper_id: pid }))));

  // G4 案例/区域缺口
  const { results: regionTerms } = await db
    .prepare("SELECT name FROM taxonomy_terms WHERE facet = 'region' AND status IN ('active', 'proposed')")
    .all<{ name: string }>();
  const coveredRegions = new Set(tagRows.filter((t) => t.facet === 'region').map((t) => t.name));
  const caseFreq = new Map<string, number>();
  for (const m of models) for (const c of m.cases) caseFreq.set(c.case, (caseFreq.get(c.case) ?? 0) + 1);
  const g4 = {
    paradigm_x_region: crossTable(pairsFor('paradigm', 'region')),
    uncovered_regions: regionTerms.map((r) => r.name).filter((n) => !coveredRegions.has(n)).slice(0, 15),
    case_frequency: [...caseFreq].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([c, n]) => ({ case: c, count: n })),
  };

  // 目标期刊画像
  const targetJournals = [];
  for (const [i, jid] of input.journal_ids.entries()) {
    const b = await getJournalProfileBundle(db, jid, { include_stats: false });
    if (!b) continue;
    const stats = await getJournalCorpusStats(db, jid);
    const p = b.current_profile;
    targetJournals.push({
      id: jid,
      name: b.journal.name_zh,
      role: i === 0 ? '主投' : '备投',
      profile: p
        ? {
            version: p.version,
            review_status: p.review_status,
            summary: p.summary ? clip(p.summary, 500) : null,
            taboos: p.taboos ? clip(p.taboos, 500) : null,
            structure_patterns: p.structure_patterns ? clip(p.structure_patterns, 500) : null,
          }
        : null,
      corpus: {
        paper_count: stats.paper_count,
        deep_read_paper_count: stats.deep_read_paper_count,
        top_methodologies: stats.top_methodologies.slice(0, 8),
        top_paradigms: stats.top_paradigms.slice(0, 8),
        top_rhetorical_moves: stats.top_rhetorical_moves.slice(0, 8),
      },
    });
  }

  // G5 方法移植
  const topicMethods = new Map<string, number>();
  for (const t of tagRows) if (t.facet === 'methodology') topicMethods.set(t.name, (topicMethods.get(t.name) ?? 0) + 1);
  const journalMethods = new Map<string, number>();
  for (const j of targetJournals) for (const m of j.corpus.top_methodologies) journalMethods.set(m.name, (journalMethods.get(m.name) ?? 0) + m.count);
  const g5 = {
    topic_methods: Object.fromEntries(topicMethods),
    target_journal_methods: Object.fromEntries(journalMethods),
    transplant_candidates: [...journalMethods]
      .filter(([name]) => !topicMethods.has(name))
      .sort((a, b) => b[1] - a[1])
      .map(([name, count]) => ({ method: name, target_journal_usage: count })),
  };

  // G6 范式交叉
  const topicParadigms = new Set(relIds.flatMap((pid) => tagsOf(pid, 'paradigm')));
  const g6 = {
    subfield_x_paradigm: crossTable(pairsFor('subfield', 'paradigm')),
    target_journal_paradigms_absent_in_topic: [
      ...new Set(targetJournals.flatMap((j) => j.corpus.top_paradigms.map((p) => p.name)).filter((n) => !topicParadigms.has(n))),
    ],
  };

  // G7 遗留问题与用户笔记
  const likeAny = keywords.map(() => 'content LIKE ?').join(' OR ');
  const kwLikes = keywords.map((k) => d1LikePattern(k));
  const [notesRes, sessRes, projNotesRes] = await db.batch([
    db.prepare(`SELECT id, target_type, target_id, kind, content, created_at FROM notes WHERE author = 'user' AND (${likeAny}) ORDER BY created_at DESC LIMIT 15`).bind(...kwLikes),
    db.prepare('SELECT id, ended_at, goal, open_questions FROM reading_sessions WHERE open_questions IS NOT NULL AND ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 12'),
    db.prepare("SELECT id, author, kind, content, created_at FROM notes WHERE project_id = ? ORDER BY created_at DESC LIMIT 20").bind(input.project_id ?? ''),
  ]);
  const sessions = (sessRes?.results ?? []) as { id: string; ended_at: string; goal: string | null; open_questions: string }[];
  const relatedSessions = sessions.filter((s) => keywords.some((k) => s.open_questions.includes(k) || (s.goal ?? '').includes(k)));
  const g7 = {
    open_questions: (relatedSessions.length ? relatedSessions : sessions.slice(0, 3)).map((s) => ({
      session_id: s.id,
      ended_at: s.ended_at,
      related: relatedSessions.includes(s),
      open_questions: clip(s.open_questions, 600),
    })),
    user_notes: notesRes?.results ?? [],
    project_notes: projNotesRes?.results ?? [],
  };

  // 外部雷达与立项近 3–5 年外部权威扫描台账
  const [radar, externalScan] = await Promise.all([
    searchRadar(db, keywords, input.project_id ?? null, 15),
    input.project_id ? summarizeProjectExternalScan(db, input.project_id) : Promise.resolve(null),
  ]);

  const gapSignals = [
    { code: 'G1', name: '机制冲突', hint: '相近被解释项却给出迥异中介机制：可做机制裁决或整合型解释。', count: g1.length, items: g1.slice(0, 6) },
    { code: 'G2', name: '边界外推', hint: '既有模型明示了适用边界：可检验边界外案例或修正边界条件。', count: g2.length, items: g2 },
    { code: 'G3', name: '弱排他竞争解释', hint: '竞争性解释排除得不充分：可把被草率排除的解释重新做成严肃对手假说。', count: g3.length, items: g3 },
    { code: 'G4', name: '案例/区域缺口', hint: '流派×区域交叉表中的空格与未覆盖区域：可做案例迁移或比较。', count: g4.paradigm_x_region.empty_cells.length + g4.uncovered_regions.length, items: g4 },
    { code: 'G5', name: '方法移植', hint: '目标期刊常用而本议题尚未使用的方法：可做方法创新切口。', count: g5.transplant_candidates.length, items: g5 },
    { code: 'G6', name: '范式交叉', hint: '子领域×流派稀疏格与目标期刊偏好但本议题缺席的流派：可做理论嫁接。', count: g6.subfield_x_paradigm.empty_cells.length + g6.target_journal_paradigms_absent_in_topic.length, items: g6 },
    { code: 'G7', name: 'Jasmine 的遗留问题与笔记', hint: '优先回应 Jasmine 本人此前记录的疑问与判断。', count: g7.open_questions.length + g7.user_notes.length + g7.project_notes.length, items: g7 },
  ];

  return {
    query: { direction: input.direction ?? null, keywords },
    coverage: {
      relevant_paper_count: relIds.length,
      by_status: byStatus,
      deep_read_count: relIds.filter((id) => isDeepRead(id)).length,
      theory_model_count: models.length,
      sufficiency:
        models.length >= 6 ? '充足' : models.length >= 3 ? '基本可用（建议补读未精读论文）' : '偏薄（选题前建议先精读下列未精读论文或导入外部雷达）',
    },
    relevant_papers: relevant.slice(0, 30).map(compactHit),
    unread_relevant_papers: unread,
    theory_models: models.slice(0, 20).map(modelCompact),
    gap_signals: gapSignals,
    target_journals: targetJournals,
    external_radar: radar,
    external_scan: externalScan
      ? {
          completed: externalScan.completed,
          total: externalScan.total,
          fetched_fulltext_count: externalScan.fetched_fulltext_count,
          paywall_needed_count: externalScan.paywall_needed_count,
          by_tier: externalScan.by_tier,
          paywall_items: externalScan.paywall_items,
          highlights: externalScan.items.slice(0, 12).map((it) => ({
            id: it.id,
            title: it.title,
            authors_or_org: it.authors_or_org,
            pub_year: it.pub_year,
            tier: it.tier,
            tier_label: it.tier_label,
            access_status: it.access_status,
            domain: it.domain,
            url: it.url,
            summary: clip(it.summary, 280),
          })),
        }
      : null,
    ideation_guidance:
      '选题须锚定至少 1 条缺口信号（G1–G7）、至少 1 篇库内论文（advances_paper_ids）以及近 3–5 年外部权威政策/报告的最新经验进展，并对齐主投期刊的方法/流派分布与引源偏好；对付费墙边界文献须明确提示 Jasmine 是否补充全文 PDF 入库。每个候选都要先 check_topic_novelty 查新再入候选清单。',
  };
}

export type Landscape = Awaited<ReturnType<typeof buildTopicLandscape>>;

export function renderLandscapeMd(l: Landscape, title?: string): string {
  const lines: string[] = [`# 文献版图${title ? `：${title}` : ''}`, '', `检索关键词：${l.query.keywords.join('、')}`, ''];
  lines.push('## 覆盖度', `相关论文 ${l.coverage.relevant_paper_count} 篇（已精读 ${l.coverage.deep_read_count} 篇），理论模型 ${l.coverage.theory_model_count} 个；判断：${l.coverage.sufficiency}。`, '');
  if (l.external_scan) {
    lines.push('## 近 3—5 年外部权威信源摸底');
    if (!l.external_scan.completed) {
      lines.push('- ⚠️ 尚未登记近 3—5 年外部权威政策、智库报告与主流媒体报道扫描台账，请立即执行外部权威检索并调用 `save_project_external_scan`。', '');
    } else {
      lines.push(
        `共登记近 3—5 年外部权威材料 ${l.external_scan.total} 条（已获取公开全文 ${l.external_scan.fetched_fulltext_count} 条，受限于付费墙待补全文 ${l.external_scan.paywall_needed_count} 条）。`,
        '',
      );
      for (const h of l.external_scan.highlights.slice(0, 8)) {
        lines.push(
          `- [${h.tier_label}] **${h.title}**（${h.authors_or_org ?? h.domain ?? '外部信源'}，${h.pub_year ?? '近年'}）：${h.summary}`,
        );
      }
      lines.push('');
      if (l.external_scan.paywall_items.length > 0) {
        lines.push('### 付费墙边界待补材料清单（需用户协助提供全文 PDF）');
        for (const pw of l.external_scan.paywall_items) {
          lines.push(
            `- **${pw.title}**（${pw.authors_or_org ?? pw.domain ?? '付费库'} ${pw.pub_year ?? ''}）｜${pw.paywall_notice ?? '受限于付费墙，若需核对正文页码引证，请协助提供全文。'}`,
          );
        }
        lines.push('');
      }
    }
  }
  if (l.unread_relevant_papers.length) {
    lines.push('## 建议补读（相关但尚未精读）');
    for (const p of l.unread_relevant_papers) lines.push(`- ${p.title}（${p.journal ?? '未标期刊'} ${p.pub_year ?? ''}，${p.status_label}）`);
    lines.push('');
  }
  lines.push('## 缺口信号');
  for (const g of l.gap_signals) lines.push(`- **${g.code} ${g.name}**（${g.count}）：${g.hint}`);
  lines.push('');
  if (l.target_journals.length) {
    lines.push('## 目标期刊');
    for (const j of l.target_journals) {
      lines.push(
        `- 《${j.name}》（${j.role}）：库内 ${j.corpus.paper_count} 篇，档案${j.profile ? ` v${j.profile.version}（${j.profile.review_status}）` : '缺失'}；常用方法：${j.corpus.top_methodologies.map((m) => m.name).join('、') || '—'}`,
      );
    }
    lines.push('');
  }
  if (l.external_radar.count) lines.push(`## 外部雷达`, `匹配外部题录 ${l.external_radar.count} 条（不进入正式文库）。`, '');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// 外部雷达：导入与检索
// ---------------------------------------------------------------------------

export async function importExternalRadar(
  db: D1Database,
  input: { text: string; format?: RadarFormat | 'auto'; project_id?: string | null },
  actor: Actor,
) {
  const { format, records } = parseRadarText(input.text, input.format ?? 'auto');
  if (!records.length) throw new DomainValidationError('radar_empty', '未能从文本中解析出任何题录。请确认是 CNKI 导出的 RefWorks / EndNote / NoteExpress / RIS 格式，或每条之间空一行的纯文本。');
  const capped = records.slice(0, 500);
  const projectId = input.project_id ?? null;
  const { results: existing } = await db
    .prepare(`SELECT title_norm FROM external_radar_items WHERE ${projectId ? '(project_id = ? OR project_id IS NULL)' : 'project_id IS NULL'}`)
    .bind(...(projectId ? [projectId] : []))
    .all<{ title_norm: string }>();
  const seen = new Set(existing.map((r) => r.title_norm));
  const now = nowIso();
  const stmts: D1PreparedStatement[] = [];
  let dup = 0;
  const inserted: string[] = [];
  for (const r of capped) {
    const norm = normalizeTitle(r.title);
    if (!norm || seen.has(norm)) {
      dup++;
      continue;
    }
    seen.add(norm);
    inserted.push(r.title);
    stmts.push(
      db
        .prepare(
          `INSERT INTO external_radar_items (id, project_id, title, title_norm, authors, journal, pub_year, abstract, keywords, source_format, raw, client, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(newId('rd'), projectId, r.title, norm, JSON.stringify(r.authors), r.journal, r.pub_year, r.abstract, JSON.stringify(r.keywords), format, r.raw, actor.client, now),
    );
  }
  if (stmts.length) {
    stmts.push(
      activityStmt(db, actor, {
        action: 'import',
        entity_type: 'external_radar',
        entity_id: projectId,
        summary: `导入外部雷达题录 ${inserted.length} 条（${format}，重复 ${dup} 条）`,
      }),
    );
    for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  }
  return {
    format_detected: format,
    parsed: records.length,
    inserted: inserted.length,
    duplicates: dup,
    truncated: records.length > capped.length,
    sample_titles: inserted.slice(0, 8),
  };
}

export async function searchRadar(db: D1Database, keywords: string[], projectId: string | null, limit = 15) {
  const scope = projectId ? '(r.project_id = ? OR r.project_id IS NULL)' : 'r.project_id IS NULL';
  const scopeParams = projectId ? [projectId] : [];
  const total = await db
    .prepare(`SELECT count(*) AS n FROM external_radar_items r WHERE ${scope}`)
    .bind(...scopeParams)
    .first<{ n: number }>();
  if (!total?.n || !keywords.length) return { pool_size: total?.n ?? 0, count: 0, items: [] as RadarHit[], year_distribution: {} };
  const kwLikes = keywords.map((k) => d1LikePattern(k));
  const anyLike = keywords.map(() => '(r.title LIKE ? OR coalesce(r.abstract, \'\') LIKE ? OR r.keywords LIKE ?)').join(' OR ');
  const { results } = await db
    .prepare(`SELECT r.id, r.title, r.authors, r.journal, r.pub_year, r.abstract, r.keywords FROM external_radar_items r WHERE ${scope} AND (${anyLike}) LIMIT 300`)
    .bind(...scopeParams, ...kwLikes.flatMap((l) => [l, l, l]))
    .all<{ id: string; title: string; authors: string; journal: string | null; pub_year: number | null; abstract: string | null; keywords: string }>();
  const scored: RadarHit[] = results.map((r) => {
    const text = `${r.title} ${r.abstract ?? ''} ${r.keywords}`;
    const matched = keywords.filter((k) => text.includes(k));
    return {
      id: r.id,
      title: r.title,
      authors: parseJson<string[]>(r.authors, []),
      journal: r.journal,
      pub_year: r.pub_year,
      keywords: parseJson<string[]>(r.keywords, []),
      abstract: r.abstract ? clip(r.abstract, 300) : null,
      matched_keywords: matched,
    };
  });
  scored.sort((a, b) => b.matched_keywords.length - a.matched_keywords.length || (b.pub_year ?? 0) - (a.pub_year ?? 0));
  const years: Record<string, number> = {};
  for (const s of scored) if (s.pub_year) years[s.pub_year] = (years[s.pub_year] ?? 0) + 1;
  return { pool_size: total.n, count: scored.length, items: scored.slice(0, limit), year_distribution: years };
}

interface RadarHit {
  id: string;
  title: string;
  authors: string[];
  journal: string | null;
  pub_year: number | null;
  keywords: string[];
  abstract: string | null;
  matched_keywords: string[];
}

// ---------------------------------------------------------------------------
// 选题查新
// ---------------------------------------------------------------------------

export interface NoveltyInput {
  title: string;
  puzzle: string;
  keywords: string[];
  mechanism?: string | null;
  project_id?: string | null;
}

export async function checkTopicNovelty(db: D1Database, input: NoveltyInput) {
  const keywords = cleanKeywords(input.keywords);
  if (!keywords.length) throw new DomainValidationError('invalid_keywords', '请提供至少 1 个 ≥2 字的关键词。');
  const q = bigrams(`${input.title} ${input.puzzle} ${input.mechanism ?? ''} ${keywords.join(' ')}`);

  const hits = await recallPapers(db, keywords);
  const ids = [...hits.values()].sort((a, b) => relevanceScore(b) - relevanceScore(a)).slice(0, 50).map((h) => h.id);
  const papers = await loadPapers(db, ids);
  const models = await loadModels(db, ids);

  const lib = ids
    .filter((id) => papers.has(id))
    .map((id) => {
      const p = papers.get(id)!;
      const ms = models.filter((m) => m.paper_id === id);
      const doc = bigrams(
        [p.title, p.subtitle, p.abstract ? clip(p.abstract, 800) : '', p.core_question, p.core_argument, ...ms.map((m) => `${m.label} ${chainOf(m)}`)].filter(Boolean).join(' '),
      );
      const kwRatio = hits.get(id)!.keywords.size / keywords.length;
      const score = 0.6 * containment(q, doc) + 0.4 * kwRatio;
      return {
        paper_id: id,
        title: paperTitle(p),
        journal: p.journal_name,
        pub_year: p.pub_year,
        status: p.status,
        similarity: Math.round(score * 100) / 100,
        matched_keywords: [...hits.get(id)!.keywords],
        core_question: p.core_question ? clip(p.core_question, 240) : null,
        causal_chains: ms.slice(0, 3).map(chainOf),
      };
    })
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 3);

  const radar = await searchRadar(db, keywords, input.project_id ?? null, 60);
  const radarScored = radar.items
    .map((r) => {
      const doc = bigrams(`${r.title} ${r.abstract ?? ''} ${r.keywords.join(' ')}`);
      const score = 0.6 * containment(q, doc) + 0.4 * (r.matched_keywords.length / keywords.length);
      return { ...r, similarity: Math.round(score * 100) / 100 };
    })
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 3);

  const top = Math.max(lib[0]?.similarity ?? 0, radarScored[0]?.similarity ?? 0);
  const verdict = top >= 0.55 ? 'high_overlap' : top >= 0.35 ? 'moderate_overlap' : 'low_overlap';
  return {
    verdict,
    verdict_label: { high_overlap: '高度重叠（需实质性差异化或放弃）', moderate_overlap: '部分重叠（须写清差异）', low_overlap: '重叠较低' }[verdict],
    top_similarity: top,
    closest_library: lib,
    closest_radar: radarScored,
    radar_pool_size: radar.pool_size,
    caveat: '相似度为确定性的双字组覆盖率 + 关键词命中率，仅作参考；库外文献以外部雷达导入为限，CNKI 全网查新仍需 Jasmine 另行确认。',
    difference_prompt:
      '请逐条说明本选题与上述最近文献在「研究问题 / 因果机制 / 案例与时段 / 方法」四个维度上的实质差异；若差异仅在于替换案例或时段，应视为高重叠并重构切口。',
  };
}
