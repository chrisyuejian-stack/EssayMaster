import type { JournalSectionShareBaseline, JournalWordLengthBaseline } from '../domain/manuscript-coherence';
import type { StyleBaseline } from '../domain/style-detectors';
import { guessSectionType } from '../domain/style-detectors';
import { clip, parseJson } from '../lib/util';
import type { SectionType } from '../shared/constants';
import { SECTION_LABELS } from '../shared/constants';
import { findJournalByName, isWepJournal } from './journals';

export interface SectionOutlineSample {
  source_tag: '本刊实测' | '库内C刊参照';
  journal: string | null;
  paper_title: string;
  pub_year: number | null;
  matched_heading: string;
  position_in_paper: string;
  page_share_pct: number;
  full_outline_progression: string[];
}

export interface ParagraphArcGuide {
  section_type: SectionType;
  section_label: string;
  four_step_progression: string[];
  rhythm_baseline: {
    basis: string;
    avg_sentence_chars_p50: number;
    avg_sentence_chars_p90: number;
    avg_paragraph_chars_p50: number;
    enumeration_density_p50: number;
    guidance: string;
  };
  substantive_openers: {
    rhetorical_move: string | null;
    opener_skeleton: string;
    journal: string | null;
  }[];
  inter_paragraph_transition: string;
}

export interface SectionArchitectureBlueprint {
  target_journal: string | null;
  section_type: SectionType;
  section_label: string;
  sample_basis: {
    target_journal_papers: number;
    reference_corpus_papers: number;
  };
  outline_blueprints: SectionOutlineSample[];
  paragraph_arc: ParagraphArcGuide;
}

const PARAGRAPH_ARC_TEMPLATES: Record<SectionType, { steps: string[]; transition: string }> = {
  abstract: {
    steps: [
      '1. 研究议题与经验反差直入（首句直接点明核心政治现象或结构性约束，不作泛泛背景寒暄）',
      '2. 分析框架与核心中介机制（用一至两句浓缩 X 通过何种制度/资源/认知中介塑造 Y）',
      '3. 关键经验发现与比较/分化特征（点出实证追踪揭示的具体演化态势或能力差异）',
      '4. 战略限度或理论/政策意涵收束（落脚于解释边界或现实演进约束）',
    ],
    transition: '摘要单段成篇，句间以“因果核心词回指”紧凑咬合，不出现任何套话过渡词。',
  },
  introduction: {
    steps: [
      '1. 政策事实或经验反差破题（以具体战略转向、制度异动或现实悖论起笔，不用空泛时代宏大叙事）',
      '2. 既有解释视角的解释力边界定位（浓缩既有文献的核心归因，指出其未能解释的中介环节或分化现象）',
      '3. 核心研究问题与本文分析切口（正面提出本文追问的条件性机制命题，避免施工步骤清单）',
      '4. 核心论点预告与论证推进线索（用紧凑复句交代全文解释逻辑及学理/现实意义）',
    ],
    transition: '引言段间遵循“现象反差 → 既有盲区 → 核心追问 → 解释逻辑”逐层收窄，上一句揭示的未解张力直接构成下一段首句的主语锚点。',
  },
  literature_review: {
    steps: [
      '1. 按解释逻辑或理论路径归类起笔（以学派命题或归因维度作段首主语，严禁按“甲认为、乙指出”人名流水账罗列）',
      '2. 重构该路径的核心因果假说与代表性证据（准确呈现既有研究如何建立自变量与结果之间的联系）',
      '3. 锁定该路径的机制黑箱或适用边界缺口（指出其在何种经验变异、制度条件或跨层次传导上解释力不足）',
      '4. 向下一竞争路径或本文机制增量自然搭桥（以未决问题引出新维度的对话需要）',
    ],
    transition: '各文献评述段以“解释维度的递进或竞争”衔接，段末收束于既有文献的共同盲区，水到渠成引出本文理论框架。',
  },
  theory_framework: {
    steps: [
      '1. 核心概念内涵与分析边界界定（段首直接确立本段负责界定的变量、机制环节或类型学维度）',
      '2. X → M → Y 中介传导机制拆解（阐明外部约束或动因通过何种组织权限、资源筛选或战略认知转化为政策产出）',
      '3. 条件组合与分化推演（说明在不同约束强度或能力禀赋下，行为体将呈现何种差异化路径）',
      '4. 排他性与适用边界锚定（明确本机制区别于竞争性解释的可观察推论及生效前提条件）',
    ],
    transition: '框架各段按“概念界定 → 传导机制 → 分化推演 → 适用边界”锁链推进，避免把并列维度写成互不咬合的平行清单。',
  },
  research_design: {
    steps: [
      '1. 案例选择或识别策略的学理依据起笔（围绕理论适用条件与控制竞争性解释展开）',
      '2. 自变量、中介变量与结果变量的可观察指标操作化（明确拿什么一手材料测量机制是否发生）',
      '3. 时段切分或跨案例比较的控制逻辑（交代组内纵向对比与跨组横向对比的判别力）',
      '4. 一手史料/官方文件与数据的信度边界说明（诚实交代识别边界与资料交叉核验方式）',
    ],
    transition: '研究设计段间围绕“理论命题如何落地为可证伪经验观察”递进，直接为下文实证章节铺设路标。',
  },
  case_tracing: {
    steps: [
      '1. 以阶段性机制命题起段（首句点明本段检验的机制判断或能力/政策分化命题，忌以纯年份时间流水账起笔）',
      '2. 关键战略文本、法案条款、预算配置或项目成败的一手事实嵌入（保留精确机构主体与法律技术颗粒度，不堆砌无关工程细节）',
      '3. 由经验事实回扣中介传导逻辑（剖析上述事实如何印证资源挤出、权限掣肘或路径锁定，回答“何以如此”）',
      '4. 阶段性实际效度与深层掣肘收束（点出政策宣示与落地能力之间的落差，为下一段或下一节埋下承接钩子）',
    ],
    transition: '实证追踪切忌“事实堆一段、议论贴一段”；每段内部完成“机制主句 → 一手证据 → 因果回扣”，相邻段以政策调整引发的新约束尾首咬合。',
  },
  quantitative_discussion: {
    steps: [
      '1. 以待检验假说或识别检验目标起段（首句说明本组模型旨在验证的核心效应或排除的内生性威胁）',
      '2. 核心系数方向、显著性与实质政治边际效应解读（把统计数值转化为国际关系实质幅度，不作表格报数）',
      '3. 稳健性、安慰剂或异质性分组的机制互证（揭示效应在何种子样本或制度条件下显著增强/衰减）',
      '4. 统计发现与理论机制链的回扣及识别边界（明确数据能证明什么、不能外推什么）',
    ],
    transition: '按“基准效应 → 机制异质性 → 内生性与稳健性排除”层层收紧识别链条。',
  },
  conclusion: {
    steps: [
      '1. 核心因果命题与实证发现升华回扣（提炼全文主论点如何解答引言谜题，严禁逐字复述摘要或各节小标题）',
      '2. 中层理论边际贡献与跨议题外推条件（阐明本文机制对同类中型强国/大国竞争/技术治理议题的启发与边界）',
      '3. 现实战略限度与中长期演进态势研判（基于结构性约束给出克制、有学理支撑的趋势判断）',
      '4. 中国学者研究视角下的政策意涵或后续研究议程留白（由前文论证自然推出，忌空喊口号）',
    ],
    transition: '结语从“本文个案因果闭合”逐段放大至“中层理论对话”与“现实战略意涵”，收尾凝练有力。',
  },
  footnote_debate: {
    steps: [
      '1. 明确界定正文中需补充辨析的概念译名、史料异文或学术商榷对象',
      '2. 对照中外文权威一手文献或不同学派界定给出精确出处与差异点',
      '3. 说明本文采取特定界定或取舍的学理与证据理由',
      '4. 简明收束，不喧宾夺主干扰正文主线',
    ],
    transition: '页下注辨析紧扣正文锚点，言简意赅。',
  },
};

interface RawOutlineEntry {
  heading?: string;
  section_type?: string;
  pdf_page_start?: number;
  pdf_page_end?: number;
}

function extractOpenerClause(skeleton: string): string {
  const cleaned = skeleton.replace(/\s+/g, ' ').trim();
  const idx = cleaned.search(/[，；。！？]/);
  if (idx > 6 && idx <= 56) {
    return `${cleaned.slice(0, idx + 1)}……`;
  }
  return clip(cleaned, 56);
}

/**
 * 从库内已精读论文的章节大纲、语料统计基线与无张力认可卡片中，
 * 为指定「目标期刊 × 章节类型」自动组装章节二级结构样本与自然段四步论证弧线蓝图。
 */
export async function buildSectionArchitectureBlueprint(
  db: D1Database,
  opts: {
    journal_id?: string | null;
    journal_name?: string | null;
    section_type: SectionType;
    language?: 'zh' | 'en';
  },
): Promise<SectionArchitectureBlueprint> {
  const secLabel = SECTION_LABELS[opts.section_type] ?? opts.section_type;
  let journalId = opts.journal_id ?? null;
  let journalName = opts.journal_name ?? null;
  let journalLang: 'zh' | 'en' | null = null;
  if (journalId) {
    const j = await db
      .prepare('SELECT id, name_zh, name_en, language FROM journals WHERE id = ?')
      .bind(journalId)
      .first<{ id: string; name_zh: string; name_en: string | null; language: 'zh' | 'en' }>();
    if (j) {
      journalName = j.name_zh;
      journalLang = j.language;
    }
  } else if (journalName?.trim()) {
    const j = await findJournalByName(db, journalName.trim());
    if (j) {
      journalId = j.id;
      journalName = j.name_zh;
      journalLang = j.language;
    }
  }
  const lang = opts.language ?? journalLang ?? 'zh';

  const targetIsWep = isWepJournal({ id: journalId, name_zh: journalName });

  // 1. 拉取已精读论文的 section_outline（优先目标期刊 → 主流非《世界经济与政治》C刊重要文章 → 次要考虑《世界经济与政治》）
  const { results: outlineRows } = await db
    .prepare(
      `SELECT p.id, p.title, p.pub_year, p.page_count, p.journal_id, j.name_zh AS journal_name, j.tier AS journal_tier, pa.section_outline
       FROM papers p
       JOIN paper_analysis pa ON pa.paper_id = p.id
       LEFT JOIN journals j ON j.id = p.journal_id
       WHERE p.language = ? AND p.status IN ('text_ready', 'triaged', 'theory_done', 'style_done', 'reviewed')
         AND pa.review_status != 'rejected'
         AND pa.section_outline IS NOT NULL AND pa.section_outline != '[]'
       ORDER BY CASE
                  WHEN p.journal_id = ? THEN 0
                  WHEN (? = 0 AND (p.journal_id = 'jn_zh_001' OR j.name_zh = '世界经济与政治')) THEN 3
                  WHEN j.tier IN ('CSSCI', 'SSCI') THEN 1
                  WHEN j.tier = 'CSSCI_EXT' THEN 2
                  ELSE 4
                END,
                CASE p.status WHEN 'reviewed' THEN 0 WHEN 'style_done' THEN 1 ELSE 2 END,
                CASE pa.review_status WHEN 'approved' THEN 0 ELSE 1 END,
                p.pub_year DESC
       LIMIT 45`,
    )
    .bind(lang, journalId ?? '', targetIsWep ? 1 : 0)
    .all<{
      id: string;
      title: string;
      pub_year: number | null;
      page_count: number | null;
      journal_id: string | null;
      journal_name: string | null;
      journal_tier: string | null;
      section_outline: string;
    }>();

  const outlineBlueprints: SectionOutlineSample[] = [];
  let targetPaperHits = 0;
  let refPaperHits = 0;

  for (const row of outlineRows) {
    const outline = parseJson<RawOutlineEntry[]>(row.section_outline, []).filter((s) => s && typeof s.heading === 'string');
    if (outline.length < 2) continue;
    const isTarget = Boolean(journalId && row.journal_id === journalId);
    if (isTarget) targetPaperHits++;
    else refPaperHits++;

    const matchedIdx = outline.findIndex((s) => guessSectionType(s.heading ?? '', s.section_type) === opts.section_type);
    if (matchedIdx < 0) continue;
    if (outlineBlueprints.length >= 4) continue;
    if (!isTarget && outlineBlueprints.filter((b) => b.source_tag === '本刊实测').length >= 3) continue;

    const matched = outline[matchedIdx]!;
    const totalPages = Math.max(1, row.page_count ?? outline.reduce((m, s) => Math.max(m, s.pdf_page_end ?? 1), 1));
    const secPages = Math.max(1, (matched.pdf_page_end ?? matched.pdf_page_start ?? 1) - (matched.pdf_page_start ?? 1) + 1);
    const sharePct = Math.min(100, Math.round((secPages / totalPages) * 100));

    outlineBlueprints.push({
      source_tag: isTarget ? '本刊实测' : '库内C刊参照',
      journal: row.journal_name,
      paper_title: row.title,
      pub_year: row.pub_year,
      matched_heading: String(matched.heading ?? secLabel),
      position_in_paper: `第 ${matchedIdx + 1}/${outline.length} 节`,
      page_share_pct: sharePct,
      full_outline_progression: outline.slice(0, 7).map((s, idx) => {
        const st = guessSectionType(s.heading ?? '', s.section_type);
        return `${idx + 1}.${SECTION_LABELS[st as SectionType] ?? st}（${clip(String(s.heading ?? ''), 22)}）`;
      }),
    });
  }

  // 2. 拉取句长、段长与并列密度基线（优先目标期刊同章节；回退全库主流 C 刊均值时，非投《世界经济与政治》不混入该刊独特长抽象句基线）
  let avgSentP50 = 38;
  let avgSentP90 = 54;
  let avgParaP50 = 240;
  let enumP50 = 1.6;
  let rhythmBasis = `库内中文核心期刊「${secLabel}」通用基线`;

  if (journalId) {
    const jb = await db
      .prepare('SELECT metrics_json FROM journal_style_metrics WHERE journal_id = ? AND section_type = ?')
      .bind(journalId, opts.section_type)
      .first<{ metrics_json: string }>();
    const parsed = jb ? parseJson<StyleBaseline | null>(jb.metrics_json, null) : null;
    if (parsed && parsed.samples >= 1) {
      avgSentP50 = Math.round(parsed.avg_sentence_len?.mean || avgSentP50);
      avgSentP90 = Math.round(parsed.avg_sentence_len?.p90 || avgSentP90);
      avgParaP50 = Math.max(160, Math.round(avgSentP50 * 5.5));
      enumP50 = Math.round((parsed.densities?.dense_enumeration?.p50 ?? enumP50) * 100) / 100;
      rhythmBasis = `《${journalName ?? journalId}》「${secLabel}」实测基线（${parsed.samples} 篇）`;
    }
  }
  if (rhythmBasis.includes('通用基线')) {
    const { results: allMetrics } = await db
      .prepare(
        `SELECT m.metrics_json, m.journal_id, j.name_zh, j.tier
         FROM journal_style_metrics m
         LEFT JOIN journals j ON j.id = m.journal_id
         WHERE m.section_type = ?
         ORDER BY CASE WHEN j.tier IN ('CSSCI', 'SSCI') THEN 0 WHEN j.tier = 'CSSCI_EXT' THEN 1 ELSE 2 END
         LIMIT 30`,
      )
      .bind(opts.section_type)
      .all<{ metrics_json: string; journal_id: string; name_zh: string | null; tier: string | null }>();
    const filteredRows = targetIsWep
      ? allMetrics
      : allMetrics.filter((r) => !isWepJournal({ id: r.journal_id, name_zh: r.name_zh }));
    const useRows = filteredRows.length > 0 ? filteredRows : allMetrics;
    const parsedList = useRows
      .map((r) => parseJson<StyleBaseline | null>(r.metrics_json, null))
      .filter((x): x is StyleBaseline => Boolean(x && x.samples > 0));
    if (parsedList.length > 0) {
      const mean = (fn: (b: StyleBaseline) => number | undefined, fallback: number) => {
        const vals = parsedList.map(fn).filter((v): v is number => typeof v === 'number' && v > 0);
        return vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 10) / 10 : fallback;
      };
      avgSentP50 = Math.round(mean((b) => b.avg_sentence_len?.mean, avgSentP50));
      avgSentP90 = Math.round(mean((b) => b.avg_sentence_len?.p90, avgSentP90));
      avgParaP50 = Math.max(160, Math.round(avgSentP50 * 5.5));
      enumP50 = mean((b) => b.densities?.dense_enumeration?.p50, enumP50);
      rhythmBasis = `库内 ${parsedList.length} 本主流核心期刊「${secLabel}」实测均值基线`;
    }
  }

  // 3. 抽取无规则张力的实质命题起段句法（优先目标期刊 → 主流非《世界经济与政治》C刊重要文章 → 次要《世界经济与政治》）
  const { results: openerCards } = await db
    .prepare(
      `SELECT sc.abstract_skeleton, t.name AS move_name, j.name_zh AS journal_name
       FROM style_cards sc
       JOIN papers p ON p.id = sc.paper_id
       LEFT JOIN taxonomy_terms t ON t.id = sc.move_term_id
       LEFT JOIN journals j ON j.id = coalesce(sc.journal_id, p.journal_id)
       WHERE sc.language = ? AND sc.section_type = ? AND sc.review_status != 'rejected'
         AND NOT EXISTS (
           SELECT 1 FROM style_rule_card_links l
           JOIN style_rules r ON r.id = l.rule_id
           WHERE l.card_id = sc.id AND l.relation = 'tension' AND r.status IN ('active', 'narrowed')
         )
       ORDER BY CASE
                  WHEN coalesce(sc.journal_id, p.journal_id) = ? THEN 0
                  WHEN (? = 0 AND (coalesce(sc.journal_id, p.journal_id) = 'jn_zh_001' OR j.name_zh = '世界经济与政治')) THEN 3
                  WHEN j.tier IN ('CSSCI', 'SSCI') THEN 1
                  WHEN j.tier = 'CSSCI_EXT' THEN 2
                  ELSE 4
                END,
                CASE sc.review_status WHEN 'approved' THEN 0 ELSE 1 END,
                CASE p.status WHEN 'reviewed' THEN 0 WHEN 'style_done' THEN 1 ELSE 2 END,
                sc.updated_at DESC
       LIMIT 16`,
    )
    .bind(lang, opts.section_type, journalId ?? '', targetIsWep ? 1 : 0)
    .all<{ abstract_skeleton: string; move_name: string | null; journal_name: string | null }>();

  const seenOpeners = new Set<string>();
  const substantiveOpeners: ParagraphArcGuide['substantive_openers'] = [];
  for (const c of openerCards) {
    const op = extractOpenerClause(c.abstract_skeleton);
    if (op.length < 8 || seenOpeners.has(op)) continue;
    seenOpeners.add(op);
    substantiveOpeners.push({
      rhetorical_move: c.move_name,
      opener_skeleton: op,
      journal: c.journal_name,
    });
    if (substantiveOpeners.length >= 4) break;
  }

  const tpl = PARAGRAPH_ARC_TEMPLATES[opts.section_type] ?? PARAGRAPH_ARC_TEMPLATES.case_tracing;

  return {
    target_journal: journalName,
    section_type: opts.section_type,
    section_label: secLabel,
    sample_basis: {
      target_journal_papers: targetPaperHits,
      reference_corpus_papers: refPaperHits,
    },
    outline_blueprints: outlineBlueprints,
    paragraph_arc: {
      section_type: opts.section_type,
      section_label: secLabel,
      four_step_progression: tpl.steps,
      rhythm_baseline: {
        basis: rhythmBasis,
        avg_sentence_chars_p50: avgSentP50,
        avg_sentence_chars_p90: avgSentP90,
        avg_paragraph_chars_p50: avgParaP50,
        enumeration_density_p50: enumP50,
        guidance: `自然段建议围绕单一核心命题展开完整复句链（参考段长中位数约 ${avgParaP50} 字，句均有效字数中位数约 ${avgSentP50} 字、P90 约 ${avgSentP90} 字）：既避免多层无关并列长句堆砌，也严禁把因果复句切碎成 15–20 字以下的浅白短句。`,
      },
      substantive_openers: substantiveOpeners,
      inter_paragraph_transition: tpl.transition,
    },
  };
}

/**
 * 从 journal_style_metrics 语料实测统计中提取目标期刊（或主流非《世经政》C 刊语料库）的四大模块篇幅占比基线。
 */
export async function loadJournalSectionShareBaseline(
  db: D1Database,
  opts: { journal_id?: string | null; journal_name?: string | null } = {},
): Promise<JournalSectionShareBaseline | null> {
  let journalId = opts.journal_id ?? null;
  let journalName = opts.journal_name ?? null;
  if (!journalId && journalName?.trim()) {
    const j = await findJournalByName(db, journalName.trim());
    if (j) {
      journalId = j.id;
      journalName = j.name_zh;
    }
  }
  const targetIsWep = isWepJournal({ id: journalId, name_zh: journalName });

  const summarizeRows = (
    rows: { section_type: string; paper_count: number; char_count: number }[],
    label: string,
  ): JournalSectionShareBaseline | null => {
    let front = 0;
    let theory = 0;
    let emp = 0;
    let conc = 0;
    for (const r of rows) {
      if (r.paper_count <= 0 || r.char_count <= 0) continue;
      const avgPerPaper = r.char_count / r.paper_count;
      if (r.section_type === 'introduction' || r.section_type === 'literature_review') front += avgPerPaper;
      else if (r.section_type === 'theory_framework' || r.section_type === 'research_design') theory += avgPerPaper;
      else if (r.section_type === 'case_tracing' || r.section_type === 'quantitative_discussion') emp += avgPerPaper;
      else if (r.section_type === 'conclusion') conc += avgPerPaper;
    }
    const sum = front + theory + emp + conc;
    if (sum < 1000 || emp <= 0) return null;
    return {
      source_label: label,
      front_setup_pct: Math.round((front / sum) * 100),
      theory_design_pct: Math.round((theory / sum) * 100),
      empirical_pct: Math.round((emp / sum) * 100),
      conclusion_pct: Math.max(5, Math.round((conc / sum) * 100)),
    };
  };

  if (journalId) {
    const { results: ownRows } = await db
      .prepare('SELECT section_type, paper_count, char_count FROM journal_style_metrics WHERE journal_id = ?')
      .bind(journalId)
      .all<{ section_type: string; paper_count: number; char_count: number }>();
    const maxPapers = ownRows.reduce((m, r) => Math.max(m, r.paper_count), 0);
    if (ownRows.length >= 3 && maxPapers >= 2) {
      const ownBaseline = summarizeRows(ownRows, `《${journalName ?? journalId}》库内实测章节配比`);
      if (ownBaseline) return ownBaseline;
    }
  }

  const wepFilter = targetIsWep ? '' : "AND m.journal_id != 'jn_zh_001' AND coalesce(j.name_zh, '') != '世界经济与政治'";
  const { results: corpusRows } = await db
    .prepare(
      `SELECT m.section_type, SUM(m.paper_count) AS paper_count, SUM(m.char_count) AS char_count
       FROM journal_style_metrics m
       LEFT JOIN journals j ON j.id = m.journal_id
       WHERE j.tier IN ('CSSCI', 'SSCI', 'CSSCI_EXT') ${wepFilter}
       GROUP BY m.section_type`,
    )
    .all<{ section_type: string; paper_count: number; char_count: number }>();
  if (corpusRows.length >= 3) {
    return summarizeRows(corpusRows, '库内主流核心期刊实测章节配比');
  }
  return null;
}

function percentileSorted(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return Math.round((sorted[lo] ?? 0) * (1 - frac) + (sorted[hi] ?? 0) * frac);
}

/**
 * 从库内已精读论文的纯正文（物理剥离页下注 footnote_text 与卷末英文要目跳页）及结语章节统计中，
 * 动态提取目标期刊（或通用核心期刊语料）的纯正文字数区间与结语篇幅上限基线。
 *
 * 优先级：项目显式设定（preferences.word_target / conclusion_max_words） > 目标期刊实测基线 > 通用核心期刊基线。
 */
export async function loadJournalWordLengthBaseline(
  db: D1Database,
  opts: { journal_id?: string | null; journal_name?: string | null; language?: 'zh' | 'en' } = {},
): Promise<JournalWordLengthBaseline> {
  let journalId = opts.journal_id ?? null;
  let journalName = opts.journal_name ?? null;
  let lang: 'zh' | 'en' = opts.language ?? 'zh';

  if (journalId) {
    const j = await db
      .prepare('SELECT id, name_zh, name_en, language FROM journals WHERE id = ?')
      .bind(journalId)
      .first<{ id: string; name_zh: string; name_en: string | null; language: 'zh' | 'en' }>();
    if (j) {
      journalName = j.name_zh;
      lang = j.language;
    }
  } else if (journalName?.trim()) {
    const j = await findJournalByName(db, journalName.trim());
    if (j) {
      journalId = j.id;
      journalName = j.name_zh;
      lang = j.language;
    }
  }

  const targetIsWep = isWepJournal({ id: journalId, name_zh: journalName });

  const buildFromPaperStats = (
    lengths: number[],
    concMean: number | null,
    basisLevel: 'target_journal' | 'general_corpus',
    label: string,
  ): JournalWordLengthBaseline => {
    const sorted = [...lengths].sort((a, b) => a - b);
    const p25 = percentileSorted(sorted, 0.25);
    const p50 = percentileSorted(sorted, 0.5);
    const p90 = percentileSorted(sorted, 0.9);
    const minRec = Math.max(lang === 'en' ? 4500 : 3000, Math.round((p25 * 0.9) / 100) * 100);
    const maxRec = Math.max(minRec + 2000, Math.round((p90 * 1.1) / 100) * 100);
    const estConcP50 = concMean && concMean >= 250 ? Math.round(concMean) : Math.round(p50 * 0.065);
    const estConcP90 = Math.round(estConcP50 * 1.28);
    const concMax = Math.max(lang === 'en' ? 700 : 900, Math.round((estConcP50 * 1.45) / 50) * 50);
    return {
      source_label: label,
      basis_level: basisLevel,
      sample_papers: sorted.length,
      body_excludes_footnotes: true,
      body_words_p25: p25,
      body_words_p50: p50,
      body_words_p90: p90,
      recommended_body_range: [minRec, maxRec],
      conclusion_words_p50: estConcP50,
      conclusion_words_p90: estConcP90,
      recommended_conclusion_max: concMax,
    };
  };

  // SQL 估算每篇已精读论文的纯正文学术字/词数（排除 footnote_text、排除卷末跳页英文摘要与罗马数字页）
  const wordExpr =
    lang === 'en'
      ? `SUM(CASE WHEN trim(pp.body_text) = '' THEN 0 ELSE (length(trim(pp.body_text)) - length(replace(trim(pp.body_text), ' ', '')) + 1) END)`
      : `CAST(ROUND(SUM(length(replace(replace(replace(pp.body_text, ' ', ''), char(10), ''), char(13), ''))) * 0.94) AS INTEGER)`;

  const pageFilter = `
    pp.quality != 'garbled'
    AND NOT (lower(coalesce(pp.printed_page, '')) GLOB '[ivxlcdm]*')
    AND NOT (
      p.page_end IS NOT NULL
      AND CAST(p.page_end AS INTEGER) > 0
      AND CAST(coalesce(pp.printed_page, '0') AS INTEGER) > CAST(p.page_end AS INTEGER) + 2
    )
  `;

  if (journalId) {
    const [{ results: rawPapers }, concRow] = await Promise.all([
      db
        .prepare(
          `SELECT p.id, p.pub_year, ${wordExpr} AS est_words
           FROM papers p
           JOIN paper_pages pp ON pp.paper_id = p.id
           WHERE p.journal_id = ? AND p.status IN ('style_done', 'reviewed') AND ${pageFilter}
           GROUP BY p.id
           HAVING est_words >= 1200
           ORDER BY coalesce(p.pub_year, 0) DESC
           LIMIT 40`,
        )
        .bind(journalId)
        .all<{ id: string; pub_year: number | null; est_words: number }>(),
      db
        .prepare(
          `SELECT paper_count, char_count FROM journal_style_metrics
           WHERE journal_id = ? AND section_type = 'conclusion'`,
        )
        .bind(journalId)
        .first<{ paper_count: number; char_count: number }>(),
    ]);

    // 若该刊近 2023 年后有 ≥2 篇样本（如《现代国际关系》2023 扩版后），优先按现行版式统计，避免旧版短文拉低基线
    const recent = rawPapers.filter((r) => (r.pub_year ?? 0) >= 2023);
    const chosen = recent.length >= 2 ? recent : rawPapers;
    if (chosen.length >= 2) {
      const concMean =
        concRow && concRow.paper_count > 0 && concRow.char_count > 0
          ? concRow.char_count / concRow.paper_count
          : null;
      return buildFromPaperStats(
        chosen.map((r) => r.est_words),
        concMean,
        'target_journal',
        `《${journalName ?? journalId}》库内 ${chosen.length} 篇已精读样本实测纯正文基线（不含页下注）`,
      );
    }
  }

  // 回退：通用核心期刊实测语料基线（非投《世界经济与政治》时排除其超长篇幅样本）
  const wepClause =
    lang === 'zh' && !targetIsWep
      ? "AND p.journal_id != 'jn_zh_001' AND coalesce(j.name_zh, '') != '世界经济与政治'"
      : '';
  const [{ results: corpusPapers }, corpusConc] = await Promise.all([
    db
      .prepare(
        `SELECT p.id, ${wordExpr} AS est_words
         FROM papers p
         LEFT JOIN journals j ON j.id = p.journal_id
         JOIN paper_pages pp ON pp.paper_id = p.id
         WHERE p.language = ? AND p.status IN ('style_done', 'reviewed')
           AND coalesce(j.tier, 'CSSCI') IN ('CSSCI', 'SSCI', 'CSSCI_EXT')
           AND coalesce(p.pub_year, 2024) >= 2022
           ${wepClause}
           AND ${pageFilter}
         GROUP BY p.id
         HAVING est_words >= 3000
         ORDER BY p.updated_at DESC
         LIMIT 50`,
      )
      .bind(lang)
      .all<{ id: string; est_words: number }>(),
    db
      .prepare(
        `SELECT SUM(m.paper_count) AS paper_count, SUM(m.char_count) AS char_count
         FROM journal_style_metrics m
         LEFT JOIN journals j ON j.id = m.journal_id
         WHERE m.section_type = 'conclusion'
           AND coalesce(j.language, 'zh') = ?
           AND coalesce(j.tier, 'CSSCI') IN ('CSSCI', 'SSCI', 'CSSCI_EXT')
           ${lang === 'zh' && !targetIsWep ? "AND m.journal_id != 'jn_zh_001'" : ''}`,
      )
      .bind(lang)
      .first<{ paper_count: number | null; char_count: number | null }>(),
  ]);

  if (corpusPapers.length >= 3) {
    const concMean =
      corpusConc && (corpusConc.paper_count ?? 0) > 0 && (corpusConc.char_count ?? 0) > 0
        ? corpusConc.char_count! / corpusConc.paper_count!
        : null;
    return buildFromPaperStats(
      corpusPapers.map((r) => r.est_words),
      concMean,
      'general_corpus',
      lang === 'en'
        ? `库内英文 SSCI 核心期刊 ${corpusPapers.length} 篇实测纯正文基线（不含注释与参考文献）`
        : `库内主流中文 CSSCI 核心期刊 ${corpusPapers.length} 篇实测纯正文基线（不含页下注）`,
    );
  }

  // 最小空库兜底常量
  return lang === 'en'
    ? {
        source_label: '英文国际关系 SSCI 期刊通用篇幅基线（不含注释与参考文献）',
        basis_level: 'general_corpus',
        sample_papers: 0,
        body_excludes_footnotes: true,
        body_words_p25: 8000,
        body_words_p50: 9500,
        body_words_p90: 11500,
        recommended_body_range: [7500, 12000],
        conclusion_words_p50: 750,
        conclusion_words_p90: 1000,
        recommended_conclusion_max: 1200,
      }
    : {
        source_label: '中文国际关系 CSSCI 核心期刊通用纯正文篇幅基线（不含页下注）',
        basis_level: 'general_corpus',
        sample_papers: 0,
        body_excludes_footnotes: true,
        body_words_p25: 13500,
        body_words_p50: 16000,
        body_words_p90: 20000,
        recommended_body_range: [12000, 22000],
        conclusion_words_p50: 1000,
        conclusion_words_p90: 1300,
        recommended_conclusion_max: 1500,
      };
}

