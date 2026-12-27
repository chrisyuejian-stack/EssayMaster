import {
  analyzeParagraphDiscourseTopology,
  type AnchorCardHint,
  type CadenceType,
  type SentenceDiscourseRole,
} from '../domain/discourse-topology';
import { countChars, parseDetector, runDetector } from '../domain/style-detectors';
import { newId, nowIso, parseJson } from '../lib/util';
import { SECTION_LABELS, type SectionType } from '../shared/constants';
import { findJournalByName, getJournal, isWepJournal, type JournalRow } from './journals';
import {
  rebuildSemanticVectors,
  searchSemanticIsomorphism,
  type SemanticIsomorphismHit,
} from './semantic-index';
import { resolveApplicableRules } from './style-memory';
import { findTerm } from './taxonomy';
import { DomainValidationError } from './theory';

// ---------------------------------------------------------------------------
// 1. 跨刊反单刊垄断均衡抽样器（Inverse-Journal-Dominance Balanced Sampler）
// ---------------------------------------------------------------------------

/**
 * 跨刊与跨篇双层均衡轮转抽样：
 * - 目标期刊自身样本（journal_id === targetJournalId）不受跨刊名额限制，仅在同刊内按不同论文轮转；
 * - 非目标期刊的参照样本按「先跨不同期刊轮转、同刊内再跨不同论文轮转」抽取，
 *   第一轮将单本非目标期刊名额限制在 maxPerNonTargetJournal（默认 2）以内，防止《现代国际关系》等大样本刊垄断跨刊参照池；
 * - 若第一轮后仍不足 limit（例如小库或仅少数期刊有匹配），第二轮再用剩余候选补足，绝不人为饿死结果。
 */
export function diversifyByJournalAndPaper<
  T extends { paper_id: string; journal_id?: string | null },
>(
  rows: T[],
  limit: number,
  opts: { targetJournalId?: string | null; maxPerNonTargetJournal?: number } = {},
): T[] {
  if (rows.length <= 1 || limit <= 0) return rows.slice(0, Math.max(0, limit));
  const targetId = opts.targetJournalId ?? null;
  const maxPerNonTarget = opts.maxPerNonTargetJournal ?? 2;

  // 按 journalKey -> paper_id -> T[] 建立双层桶，保持输入优先级顺序
  const journalBuckets = new Map<string, Map<string, T[]>>();
  for (const r of rows) {
    const jKey = r.journal_id || `__paper_${r.paper_id}`;
    let pMap = journalBuckets.get(jKey);
    if (!pMap) {
      pMap = new Map<string, T[]>();
      journalBuckets.set(jKey, pMap);
    }
    const arr = pMap.get(r.paper_id) ?? [];
    arr.push(r);
    pMap.set(r.paper_id, arr);
  }

  // 每个期刊桶内部先按论文轮转展平为队列
  const journalQueues = new Map<string, T[]>();
  for (const [jKey, pMap] of journalBuckets.entries()) {
    const flat: T[] = [];
    let moved = true;
    while (moved) {
      moved = false;
      for (const arr of pMap.values()) {
        if (arr.length > 0) {
          flat.push(arr.shift()!);
          moved = true;
        }
      }
    }
    journalQueues.set(jKey, flat);
  }

  const out: T[] = [];
  const takenPerJournal = new Map<string, number>();

  // Pass 1：目标刊优先按论文轮转取，非目标刊跨不同期刊轮转且受 maxPerNonTarget 限额约束
  if (targetId && journalQueues.has(targetId)) {
    const q = journalQueues.get(targetId)!;
    while (q.length > 0 && out.length < limit) {
      out.push(q.shift()!);
      takenPerJournal.set(targetId, (takenPerJournal.get(targetId) ?? 0) + 1);
    }
  }

  let progress = true;
  while (out.length < limit && progress) {
    progress = false;
    for (const [jKey, q] of journalQueues.entries()) {
      if (jKey === targetId || q.length === 0) continue;
      const used = takenPerJournal.get(jKey) ?? 0;
      if (used >= maxPerNonTarget) continue;
      out.push(q.shift()!);
      takenPerJournal.set(jKey, used + 1);
      progress = true;
      if (out.length >= limit) break;
    }
  }

  // Pass 2：若其他期刊已抽干仍未满 limit，放开单刊限额补齐剩余席位
  progress = true;
  while (out.length < limit && progress) {
    progress = false;
    for (const q of journalQueues.values()) {
      if (q.length === 0) continue;
      out.push(q.shift()!);
      progress = true;
      if (out.length >= limit) break;
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// 2. 从已精读论文语料回溯提炼完整自然段句群拓扑（mineDiscourseUnitsFromCorpus）
// ---------------------------------------------------------------------------

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * 从单页（及必要时跨页拼接）正文中提取完整自然段列表，并围绕锚点原句定位其所在自然段。
 */
export function extractCleanParagraphsFromPageText(bodyText: string): string[] {
  const normalized = bodyText.replace(/\r\n/g, '\n');
  // 1) 优先按空行或首行缩进（全角空格 / 两个以上半角空格）切段
  const rawBlocks = normalized
    .split(/\n\s*\n|\n(?=\u3000|\s{2,})/)
    .map((b) => b.trim())
    .filter(Boolean);

  const out: string[] = [];
  for (const block of rawBlocks) {
    // 若 PDF 提取未保留缩进，单个 block 可能包含多个以句号+换行分隔的自然段
    if (countChars(block) > 560 && /[。！？!?]\s*\n/.test(block)) {
      const subLines = block.split(/(?<=[。！？!?])\s*\n/).map((s) => s.trim()).filter(Boolean);
      let acc = '';
      for (const line of subLines) {
        if (!acc) {
          acc = line;
        } else if (countChars(acc) < 160) {
          acc = `${acc}${line}`;
        } else {
          out.push(acc);
          acc = line;
        }
      }
      if (acc) out.push(acc);
    } else {
      out.push(block.replace(/\n+/g, ' ').trim());
    }
  }
  return out.filter((p) => countChars(p) >= 100 && countChars(p) <= 680);
}

function stripSpaceAndFn(s: string): string {
  return s.replace(/[\s①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮]/g, '');
}

/** 在页面自然段列表中定位包含卡片原句的完整自然段；若跨行断裂则在整页文本周围按句号边界截取自然段窗口。 */
function locateEnclosingParagraph(
  paragraphs: string[],
  fullPageText: string,
  excerpt: string,
): string | null {
  const needle = stripSpaceAndFn(excerpt).slice(0, 36);
  if (needle.length < 10) return null;
  for (const p of paragraphs) {
    if (stripSpaceAndFn(p).includes(needle)) return p;
  }
  // 回退：在去除换行的整页正文中定位原句并向前后扩展至段首/句群边界（约 3–6 句）
  const flat = fullPageText.replace(/\r\n/g, '\n');
  const shortProbe = excerpt.replace(/\s+/g, '').slice(0, 14);
  const idx = flat.replace(/\s+/g, '').indexOf(shortProbe);
  if (idx < 0) return null;

  // 在原串中近似定位
  const firstChunk = excerpt.trim().slice(0, 10);
  const rawIdx = flat.indexOf(firstChunk);
  if (rawIdx < 0) return null;

  let start = rawIdx;
  let backStops = 0;
  while (start > 0) {
    const ch = flat[start - 1]!;
    if (ch === '\n' && (flat[start] === '\u3000' || flat[start - 2] === '。' || flat[start - 2] === '\n')) break;
    if ('。！？'.includes(ch)) {
      backStops++;
      if (backStops >= 2 && rawIdx - start >= 80) break;
    }
    if (rawIdx - start > 260) break;
    start--;
  }

  let end = rawIdx + excerpt.length;
  let fwdStops = 0;
  while (end < flat.length) {
    const ch = flat[end]!;
    if ('。！？'.includes(ch)) {
      fwdStops++;
      if (flat[end + 1] === '\n' || (fwdStops >= 2 && end - start >= 180)) {
        end++;
        break;
      }
    }
    if (end - start > 580) break;
    end++;
  }

  const candidate = flat.slice(start, end).replace(/\s+/g, ' ').trim();
  return countChars(candidate) >= 100 && countChars(candidate) <= 680 ? candidate : null;
}

export interface MineDiscourseResult {
  papers_scanned: number;
  units_upserted: number;
  by_section: Record<string, number>;
}

export async function mineDiscourseUnitsFromCorpus(
  db: D1Database,
  opts: { paper_id?: string | null; journal_id?: string | null; max_per_paper?: number } = {},
): Promise<MineDiscourseResult> {
  const maxPerPaper = Math.min(Math.max(opts.max_per_paper ?? 8, 2), 20);
  const where = ["p.status IN ('theory_done', 'style_done', 'reviewed')"];
  const binds: unknown[] = [];
  if (opts.paper_id) (where.push('p.id = ?'), binds.push(opts.paper_id));
  if (opts.journal_id) (where.push('p.journal_id = ?'), binds.push(opts.journal_id));

  const { results: papers } = await db
    .prepare(
      `SELECT p.id, p.journal_id, p.language, pa.section_outline
       FROM papers p
       LEFT JOIN paper_analysis pa ON pa.paper_id = p.id
       WHERE ${where.join(' AND ')}
       ORDER BY CASE p.status WHEN 'reviewed' THEN 0 WHEN 'style_done' THEN 1 ELSE 2 END, p.updated_at DESC`,
    )
    .bind(...binds)
    .all<{ id: string; journal_id: string | null; language: 'zh' | 'en'; section_outline: string | null }>();

  // 加载强抑制（suppression_level >= 2）规则检测器，防止把 Jasmine 坚决否定的句式挖进正向段落示范库
  const { results: suppressedRules } = await db
    .prepare(
      `SELECT detector FROM style_rules
       WHERE status IN ('active', 'narrowed') AND suppression_level >= 2 AND detector IS NOT NULL`,
    )
    .all<{ detector: string }>();
  const suppressedDetectors = suppressedRules
    .map((r) => parseDetector(r.detector))
    .filter((d): d is NonNullable<ReturnType<typeof parseDetector>> => Boolean(d));

  let unitsUpserted = 0;
  const bySection: Record<string, number> = {};
  const now = nowIso();

  for (const p of papers) {
    const [{ results: pages }, { results: cards }] = await Promise.all([
      db
        .prepare(
          `SELECT pdf_page, printed_page, body_text
           FROM paper_pages
           WHERE paper_id = ? AND quality != 'garbled'
           ORDER BY pdf_page ASC`,
        )
        .bind(p.id)
        .all<{ pdf_page: number; printed_page: string | null; body_text: string }>(),
      db
        .prepare(
          `SELECT sc.id, sc.section_type, sc.original_excerpt, sc.abstract_skeleton, sc.excerpt_pdf_page,
                  sc.review_status, sc.validation_warnings, t.name AS move_name
           FROM style_cards sc
           LEFT JOIN taxonomy_terms t ON t.id = sc.move_term_id
           WHERE sc.paper_id = ? AND sc.review_status != 'rejected'
           ORDER BY CASE sc.review_status WHEN 'approved' THEN 0 ELSE 1 END,
                    CASE WHEN coalesce(sc.validation_warnings, '[]') = '[]' THEN 0 ELSE 1 END,
                    sc.excerpt_pdf_page ASC`,
        )
        .bind(p.id)
        .all<{
          id: string;
          section_type: SectionType;
          original_excerpt: string;
          abstract_skeleton: string;
          excerpt_pdf_page: number;
          review_status: string;
          validation_warnings: string | null;
          move_name: string | null;
        }>(),
    ]);

    if (!pages.length) continue;
    const pageMap = new Map(pages.map((pg) => [pg.pdf_page, pg]));
    const pageParasCache = new Map<number, string[]>();
    const getParas = (pdfPage: number) => {
      if (!pageParasCache.has(pdfPage)) {
        const pg = pageMap.get(pdfPage);
        pageParasCache.set(pdfPage, pg ? extractCleanParagraphsFromPageText(pg.body_text) : []);
      }
      return pageParasCache.get(pdfPage)!;
    };

    const cardsByPage = new Map<number, AnchorCardHint[]>();
    for (const c of cards) {
      const list = cardsByPage.get(c.excerpt_pdf_page) ?? [];
      list.push({
        id: c.id,
        original_excerpt: c.original_excerpt,
        abstract_skeleton: c.abstract_skeleton,
        move_name: c.move_name,
      });
      cardsByPage.set(c.excerpt_pdf_page, list);
    }

    const candidates: {
      section_type: SectionType;
      move_name: string | null;
      anchor_card_id: string | null;
      pdf_page: number;
      printed_page: string | null;
      paragraph: string;
      topo: NonNullable<ReturnType<typeof analyzeParagraphDiscourseTopology>>;
    }[] = [];
    const seenParaNorm = new Set<string>();

    // 路径 A：优先围绕已入库文法卡回溯其所在的完整原刊自然段
    for (const c of cards) {
      if (c.section_type === 'footnote_debate' || c.section_type === 'abstract') continue;
      const tryPages = [c.excerpt_pdf_page, c.excerpt_pdf_page - 1, c.excerpt_pdf_page + 1];
      let foundPara: string | null = null;
      let hitPage = c.excerpt_pdf_page;
      for (const pgNo of tryPages) {
        const pg = pageMap.get(pgNo);
        if (!pg) continue;
        const enc = locateEnclosingParagraph(getParas(pgNo), pg.body_text, c.original_excerpt);
        if (enc) {
          foundPara = enc;
          hitPage = pgNo;
          break;
        }
      }
      if (!foundPara) continue;
      const normKey = stripSpaceAndFn(foundPara).slice(0, 64);
      if (seenParaNorm.has(normKey)) continue;
      if (suppressedDetectors.some((det) => runDetector(det, foundPara!).hits.length > 0)) continue;

      const topo = analyzeParagraphDiscourseTopology(foundPara, cardsByPage.get(hitPage) ?? []);
      if (!topo) continue;
      seenParaNorm.add(normKey);
      candidates.push({
        section_type: c.section_type,
        move_name: c.move_name,
        anchor_card_id: c.id,
        pdf_page: hitPage,
        printed_page: pageMap.get(hitPage)?.printed_page ?? null,
        paragraph: foundPara,
        topo,
      });
    }

    // 路径 B：若该篇通过卡片锚定的段落不足，再按 section_outline 补充典型章节自然段
    if (candidates.length < Math.min(4, maxPerPaper) && p.section_outline) {
      const outline = parseJson<{ heading?: string; section_type?: SectionType; pdf_page_start?: number; pdf_page_end?: number }[]>(
        p.section_outline,
        [],
      );
      for (const sec of outline) {
        if (!sec.section_type || sec.section_type === 'abstract' || sec.section_type === 'footnote_debate') continue;
        const pStart = sec.pdf_page_start ?? 1;
        const pEnd = Math.min(sec.pdf_page_end ?? pStart, pStart + 4);
        for (const pgNo of Array.from({ length: Math.max(0, pEnd - pStart + 1) }, (_, i) => pStart + i)) {
          const pg = pageMap.get(pgNo);
          if (!pg) continue;
          for (const para of getParas(pgNo)) {
            const normKey = stripSpaceAndFn(para).slice(0, 64);
            if (seenParaNorm.has(normKey)) continue;
            if (suppressedDetectors.some((det) => runDetector(det, para).hits.length > 0)) continue;
            const topo = analyzeParagraphDiscourseTopology(para, cardsByPage.get(pgNo) ?? []);
            if (!topo || topo.quality_score < 16) continue;
            seenParaNorm.add(normKey);
            candidates.push({
              section_type: sec.section_type,
              move_name: null,
              anchor_card_id: null,
              pdf_page: pgNo,
              printed_page: pg.printed_page,
              paragraph: para,
              topo,
            });
            break;
          }
        }
      }
    }

    if (!candidates.length) continue;

    // 每篇论文跨不同 section_type 轮转挑选最高分段落，避免单篇全部集中在同一章节
    candidates.sort((a, b) => b.topo.quality_score - a.topo.quality_score);
    const secBuckets = new Map<string, typeof candidates>();
    for (const cand of candidates) {
      const arr = secBuckets.get(cand.section_type) ?? [];
      arr.push(cand);
      secBuckets.set(cand.section_type, arr);
    }
    const picked: typeof candidates = [];
    let added = true;
    while (picked.length < maxPerPaper && added) {
      added = false;
      for (const arr of secBuckets.values()) {
        if (arr.length > 0 && picked.length < maxPerPaper) {
          picked.push(arr.shift()!);
          added = true;
        }
      }
    }

    const stmts = [];
    for (const item of picked) {
      const hash = await sha256Hex(`${p.id}|${item.section_type}|${stripSpaceAndFn(item.paragraph).slice(0, 160)}`);
      stmts.push(
        db
          .prepare(
            `INSERT INTO style_discourse_units (
               id, content_hash, paper_id, journal_id, anchor_card_id, language, section_type, move_name,
               pdf_page, printed_page, sentence_count, char_count, cadence_type, cadence_label,
               sentence_lengths, role_sequence, inter_sentence_links, paragraph_skeleton, original_paragraph,
               quality_score, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (content_hash) DO UPDATE SET
               journal_id = excluded.journal_id,
               anchor_card_id = coalesce(excluded.anchor_card_id, style_discourse_units.anchor_card_id),
               move_name = coalesce(excluded.move_name, style_discourse_units.move_name),
               cadence_type = excluded.cadence_type,
               cadence_label = excluded.cadence_label,
               sentence_lengths = excluded.sentence_lengths,
               role_sequence = excluded.role_sequence,
               inter_sentence_links = excluded.inter_sentence_links,
               paragraph_skeleton = excluded.paragraph_skeleton,
               quality_score = excluded.quality_score,
               updated_at = excluded.updated_at`,
          )
          .bind(
            newId('sdu'),
            hash,
            p.id,
            p.journal_id,
            item.anchor_card_id,
            p.language ?? 'zh',
            item.section_type,
            item.move_name,
            item.pdf_page,
            item.printed_page,
            item.topo.sentence_count,
            item.topo.char_count,
            item.topo.cadence_type,
            item.topo.cadence_label,
            JSON.stringify(item.topo.sentence_lengths),
            JSON.stringify(item.topo.role_sequence),
            JSON.stringify(item.topo.inter_sentence_links),
            item.topo.paragraph_skeleton,
            item.paragraph,
            item.topo.quality_score,
            now,
            now,
          ),
      );
      bySection[item.section_type] = (bySection[item.section_type] ?? 0) + 1;
      unitsUpserted++;
    }
    if (stmts.length) await db.batch(stmts);
  }

  if (unitsUpserted > 0) {
    await rebuildSemanticVectors(db, {
      paper_id: opts.paper_id ?? null,
      journal_id: opts.journal_id ?? null,
      entity_types: ['discourse_unit'],
    }).catch(() => {});
  }

  return {
    papers_scanned: papers.length,
    units_upserted: unitsUpserted,
    by_section: bySection,
  };
}

// ---------------------------------------------------------------------------
// 3. 写作与改写专用段落句群拓扑调取（fetchDiscourseUnitsForWriting）
// ---------------------------------------------------------------------------

interface RawDiscourseUnitRow {
  id: string;
  paper_id: string;
  paper_title: string;
  pub_year: number | null;
  paper_status: string;
  journal_id: string | null;
  journal_name: string | null;
  journal_tier: string | null;
  language: 'zh' | 'en';
  section_type: SectionType;
  move_name: string | null;
  pdf_page: number;
  printed_page: string | null;
  sentence_count: number;
  char_count: number;
  cadence_type: CadenceType;
  cadence_label: string;
  sentence_lengths: string;
  role_sequence: string;
  inter_sentence_links: string;
  paragraph_skeleton: string;
  original_paragraph: string;
  quality_score: number;
}

export interface DiscourseUnitForWriting {
  id: string;
  match_role: '目标期刊段落拓扑' | '主流C刊均衡段落拓扑' | '《世界经济与政治》次要段落参考';
  journal: string | null;
  section_type: SectionType;
  section_label: string;
  rhetorical_move: string | null;
  sentence_count: number;
  cadence_label: string;
  role_sequence: SentenceDiscourseRole[];
  inter_sentence_links: string[];
  paragraph_skeleton: string;
  isomorphism_score?: number;
  shared_logic_axes?: string[];
  register_caution?: string;
  reference_only_paragraph: {
    do_not_copy: true;
    source: string;
    text: string;
  };
}

export async function fetchDiscourseUnitsForWriting(
  db: D1Database,
  q: {
    journal?: string | null;
    journal_id?: string | null;
    section_type?: SectionType | null;
    rhetorical_move?: string | null;
    query_text?: string | null;
    language?: 'zh' | 'en' | null;
    limit?: number;
    project_id?: string | null;
  },
): Promise<{
  count: number;
  journals_represented: string[];
  units: DiscourseUnitForWriting[];
}> {
  let targetJournal: JournalRow | null = null;
  if (q.journal_id) {
    targetJournal = await getJournal(db, q.journal_id);
  } else if (q.journal) {
    targetJournal = await findJournalByName(db, q.journal);
    if (!targetJournal) throw new DomainValidationError('journal_not_found', `未找到期刊“${q.journal}”。`);
  }
  const targetIsWep = isWepJournal(targetJournal);
  const lang = q.language ?? targetJournal?.language ?? 'zh';
  const limit = Math.min(Math.max(q.limit ?? 3, 1), 8);

  let resolvedMoveName: string | null = null;
  if (q.rhetorical_move) {
    const t = await findTerm(db, 'rhetorical_move', q.rhetorical_move);
    resolvedMoveName = t?.name ?? q.rhetorical_move;
  }

  // 若当前库尚未回溯生成过段落拓扑（例如全新测试库刚插入论文），自动对库内精读论文做一次轻量即时挖掘
  const totalRow = await db
    .prepare('SELECT COUNT(*) AS cnt FROM style_discourse_units WHERE language = ?')
    .bind(lang)
    .first<{ cnt: number }>();
  if ((totalRow?.cnt ?? 0) === 0) {
    await mineDiscourseUnitsFromCorpus(db, { max_per_paper: 6 });
  }

  const where = ['du.language = ?'];
  const binds: unknown[] = [lang];
  if (q.section_type) {
    where.push('du.section_type = ?');
    binds.push(q.section_type);
  }

  const journalExpr = 'coalesce(du.journal_id, p.journal_id)';
  const selectCols = `SELECT du.id, du.paper_id, p.title AS paper_title, p.pub_year, p.status AS paper_status,
              ${journalExpr} AS journal_id, j.name_zh AS journal_name, j.tier AS journal_tier,
              du.language, du.section_type, du.move_name, du.pdf_page, du.printed_page,
              du.sentence_count, du.char_count, du.cadence_type, du.cadence_label,
              du.sentence_lengths, du.role_sequence, du.inter_sentence_links,
              du.paragraph_skeleton, du.original_paragraph, du.quality_score
       FROM style_discourse_units du
       JOIN papers p ON p.id = du.paper_id
       LEFT JOIN journals j ON j.id = ${journalExpr}`;

  const [{ results: initialRows }, isoRes] = await Promise.all([
    db
      .prepare(
        `${selectCols}
         WHERE ${where.join(' AND ')}
         ORDER BY
           CASE WHEN ${journalExpr} = ? THEN 0
                WHEN (? = 0 AND (${journalExpr} = 'jn_zh_001' OR j.name_zh = '世界经济与政治')) THEN 3
                WHEN j.tier IN ('CSSCI', 'SSCI') THEN 1
                WHEN j.tier = 'CSSCI_EXT' THEN 2
                ELSE 4
           END,
           CASE WHEN (? != '' AND du.move_name = ?) THEN 0 ELSE 1 END,
           CASE p.status WHEN 'reviewed' THEN 0 WHEN 'style_done' THEN 1 ELSE 2 END,
           du.quality_score DESC,
           du.updated_at DESC
         LIMIT 60`,
      )
      .bind(...binds, targetJournal?.id ?? '', targetIsWep ? 1 : 0, resolvedMoveName ?? '', resolvedMoveName ?? '')
      .all<RawDiscourseUnitRow>(),
    q.query_text?.trim()
      ? searchSemanticIsomorphism(db, {
          entity_type: 'discourse_unit',
          query_text: q.query_text,
          language: lang,
          section_type: q.section_type ?? null,
          top_k: 60,
          min_similarity: 0.05,
        })
      : Promise.resolve({ query_axes: [] as string[], hits: [] as SemanticIsomorphismHit[] }),
  ]);

  const isoMap = new Map<string, SemanticIsomorphismHit>(isoRes.hits.map((h) => [h.entity_id, h]));
  const rawRows = [...initialRows];
  if (isoRes.hits.length > 0) {
    const haveIds = new Set(rawRows.map((r) => r.id));
    const missingIsoIds = isoRes.hits
      .slice(0, 24)
      .map((h) => h.entity_id)
      .filter((id) => !haveIds.has(id));
    if (missingIsoIds.length > 0) {
      const extraWhere = ['du.language = ?', `du.id IN (${missingIsoIds.map(() => '?').join(',')})`];
      const extraBinds: unknown[] = [lang, ...missingIsoIds];
      if (q.section_type) {
        extraWhere.push('du.section_type = ?');
        extraBinds.push(q.section_type);
      }
      const { results: extraRows } = await db
        .prepare(`${selectCols} WHERE ${extraWhere.join(' AND ')}`)
        .bind(...extraBinds)
        .all<RawDiscourseUnitRow>();
      rawRows.push(...extraRows);
    }
  }

  // 运行时强抑制规则过滤：确保当前情境下被 Jasmine 3 次坚决否定的写法绝不进入段落拓扑推荐
  const applicable = await resolveApplicableRules(db, {
    journal_id: targetJournal?.id ?? null,
    section_type: q.section_type ?? null,
    language: lang,
    project_id: q.project_id ?? null,
  });
  const hardSuppressed = applicable
    .filter((a) => !a.exempt_here && a.rule.suppression_level >= 2 && a.rule.detector)
    .map((a) => a.rule.detector!);

  const cleanRows = rawRows.filter(
    (r) => !hardSuppressed.some((det) => runDetector(det, r.original_paragraph).hits.length > 0),
  );

  // 若传入 query_text，在严格守住「目标刊 > 主流非WEP核心C刊 > WEP次要兜底」层级的前提下，按因果/句群逻辑骨型同构度重排各刊内部候选
  if (isoMap.size > 0) {
    const tierRankOf = (r: RawDiscourseUnitRow): number => {
      if (targetJournal && r.journal_id === targetJournal.id) return 0;
      if (!targetIsWep && isWepJournal({ id: r.journal_id, name_zh: r.journal_name })) return 3;
      if (r.journal_tier === 'CSSCI' || r.journal_tier === 'SSCI') return 1;
      if (r.journal_tier === 'CSSCI_EXT') return 2;
      return 4;
    };
    const compositeOf = (r: RawDiscourseUnitRow): number => {
      const hit = isoMap.get(r.id);
      const simBoost = hit ? hit.similarity * 26 + Math.min(6, hit.shared_axes.length * 1.8) : 0;
      const moveBoost = resolvedMoveName && r.move_name === resolvedMoveName ? 8 : 0;
      return r.quality_score + simBoost + moveBoost;
    };
    cleanRows.sort((a, b) => tierRankOf(a) - tierRankOf(b) || compositeOf(b) - compositeOf(a));
  }

  // 分离「主流非《世界经济与政治》池」与「《世界经济与政治》次要兜底池」（主投《世经政》时不分离）
  let picked: RawDiscourseUnitRow[];
  if (targetIsWep) {
    picked = diversifyByJournalAndPaper(cleanRows, limit, {
      targetJournalId: targetJournal?.id ?? null,
      maxPerNonTargetJournal: 1,
    });
  } else {
    const primaryNonWep = cleanRows.filter(
      (r) => !isWepJournal({ id: r.journal_id, name_zh: r.journal_name }),
    );
    const secondaryWep = cleanRows.filter((r) =>
      isWepJournal({ id: r.journal_id, name_zh: r.journal_name }),
    );
    picked = diversifyByJournalAndPaper(primaryNonWep, limit, {
      targetJournalId: targetJournal?.id ?? null,
      maxPerNonTargetJournal: 1, // 段落拓扑默认取 2-3 个，每本非目标主流 C 刊先各占 1 席，实现最大化多刊均衡！
    });
    if (picked.length < limit && secondaryWep.length > 0) {
      picked.push(
        ...diversifyByJournalAndPaper(secondaryWep, limit - picked.length, {
          maxPerNonTargetJournal: 1,
        }),
      );
    }
  }

  const units: DiscourseUnitForWriting[] = picked.map((r) => {
    const unitIsWep = isWepJournal({ id: r.journal_id, name_zh: r.journal_name });
    const isTarget = Boolean(targetJournal && r.journal_id === targetJournal.id);
    const matchRole = isTarget
      ? '目标期刊段落拓扑'
      : unitIsWep && !targetIsWep
        ? '《世界经济与政治》次要段落参考'
        : '主流C刊均衡段落拓扑';
    const isoHit = isoMap.get(r.id);
    return {
      id: r.id,
      match_role: matchRole,
      journal: r.journal_name,
      section_type: r.section_type,
      section_label: SECTION_LABELS[r.section_type] ?? r.section_type,
      rhetorical_move: r.move_name,
      sentence_count: r.sentence_count,
      cadence_label: r.cadence_label,
      role_sequence: parseJson<SentenceDiscourseRole[]>(r.role_sequence, []),
      inter_sentence_links: parseJson<string[]>(r.inter_sentence_links, []),
      paragraph_skeleton: r.paragraph_skeleton,
      ...(isoHit ? { isomorphism_score: isoHit.similarity } : {}),
      ...(isoHit && isoHit.shared_axes.length > 0 ? { shared_logic_axes: isoHit.shared_axes } : {}),
      ...(!targetIsWep && unitIsWep
        ? {
            register_caution:
              '《世界经济与政治》段落抽象度较高，非投该刊时仅作末位句群衔接参考，请优先对齐目标刊与其他主流 C 刊的实证—理论平衡尺度。',
          }
        : {}),
      reference_only_paragraph: {
        do_not_copy: true,
        source: `${r.journal_name ? `《${r.journal_name}》` : ''}${r.paper_title}${r.pub_year ? `（${r.pub_year}）` : ''}，${r.printed_page ? `第${r.printed_page}页` : `PDF 第${r.pdf_page}页`}`,
        text: r.original_paragraph,
      },
    };
  });

  return {
    count: units.length,
    journals_represented: [...new Set(units.map((u) => u.journal).filter((j): j is string => Boolean(j)))],
    units,
  };
}
