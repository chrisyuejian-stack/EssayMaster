import { z } from 'zod';
import {
  ATTACHMENT_KINDS,
  CITATION_ORIGIN_TYPES,
  CITED_CHANNEL_TYPES,
  EVIDENCE_KINDS,
  EVIDENCE_STATUSES,
  EXTERNAL_ACCESS_STATUSES,
  FACETS,
  NOTE_KINDS,
  NOTE_TARGETS,
  PAGE_QUALITIES,
  PAYWALL_TYPES,
  REVIEW_STATUSES,
  SECTION_TYPES,
  TEXT_SOURCES,
  TRUSTED_SOURCE_CATEGORIES,
  TRUSTED_SOURCE_TIERS,
} from './shared/constants';

const shortText = z.string().trim().max(500);
const longText = z.string().trim().max(20000);

function httpCitationUrlSchema(max: number) {
  return z
    .string()
    .trim()
    .max(max)
    .refine(
      (s) => {
        try {
          const u = new URL(s);
          return u.protocol === 'http:' || u.protocol === 'https:';
        } catch {
          return false;
        }
      },
      { message: '链接必须是 http 或 https URL' },
    );
}

export const authorSchema = z.object({
  name: z.string().trim().min(1).max(100),
  affiliation: z.string().trim().max(300).optional().nullable(),
});

/** 可编辑的题录字段（全部可选）。 */
export const bibliographicPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(500),
    title_en: shortText.nullable(),
    subtitle: shortText.nullable(),
    authors: z.array(authorSchema).max(30),
    journal_id: z.string().max(64).nullable(),
    pub_year: z.number().int().min(1900).max(2100).nullable(),
    volume: z.string().max(20).nullable(),
    issue: z.string().max(20).nullable(),
    page_start: z.string().max(20).nullable(),
    page_end: z.string().max(20).nullable(),
    doi: z.string().max(200).nullable(),
    clc_code: z.string().max(100).nullable(),
    fund: z.string().max(2000).nullable(),
    keywords: z.array(z.string().trim().min(1).max(60)).max(30),
    abstract: longText.nullable(),
    language: z.enum(['zh', 'en']),
    printed_page_offset: z.number().int().min(-5000).max(5000).nullable(),
  })
  .partial();
export type BibliographicPatch = z.infer<typeof bibliographicPatchSchema>;

export const createPaperSchema = bibliographicPatchSchema.extend({
  title: z.string().trim().min(1).max(500),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  file_size: z.number().int().positive(),
  page_count: z.number().int().min(1).max(2000),
});
export type CreatePaperInput = z.infer<typeof createPaperSchema>;

export const pageSchema = z.object({
  pdf_page: z.number().int().min(1),
  printed_page: z.string().max(20).nullable().optional(),
  body_text: z.string().max(200000),
  footnote_text: z.string().max(100000).default(''),
  text_source: z.enum(TEXT_SOURCES).default('pdfjs'),
  quality: z.enum(PAGE_QUALITIES).default('ok'),
});
export type PageInput = z.infer<typeof pageSchema>;
export const pagesUploadSchema = z.object({
  pages: z.array(pageSchema).min(1).max(2000),
  printed_page_offset: z.number().int().min(-5000).max(5000).nullable().optional(),
  overwrite_manual: z.boolean().optional(),
});

export const sectionOutlineItemSchema = z.object({
  heading: z.string().trim().min(1).max(200).describe('章节标题原文，如“一、问题的提出”'),
  section_type: z.enum(SECTION_TYPES).optional().describe('章节功能类型'),
  pdf_page_start: z.number().int().min(1),
  pdf_page_end: z.number().int().min(1),
});

export const analysisSchema = z.object({
  core_question: longText.optional().describe('研究问题：用一两句话写出作者要解释的困惑/问题'),
  core_argument: longText.optional().describe('核心论点：作者给出的回答与主要发现'),
  research_design: longText.optional().describe('研究设计：方法、案例/数据选择、分析单位'),
  contributions: z.array(z.string().trim().min(1).max(1000)).max(10).optional().describe('作者自称的理论/经验贡献'),
  limitations: longText.optional().describe('局限与未解决问题（作者自述或阅读中发现）'),
  section_outline: z.array(sectionOutlineItemSchema).max(60).optional().describe('章节大纲及其 PDF 页码范围'),
});
export type AnalysisInput = z.infer<typeof analysisSchema>;

export const notePayloadSchema = z.object({
  target_type: z.enum(NOTE_TARGETS),
  target_id: z.string().max(64).nullable().optional(),
  kind: z.enum(NOTE_KINDS).default('opinion'),
  content: z.string().trim().min(1).max(20000),
  session_id: z.string().max(64).nullable().optional(),
});

export const termPayloadSchema = z.object({
  facet: z.enum(FACETS),
  name: z.string().trim().min(1).max(60),
  description: z.string().trim().max(2000).nullable().optional(),
  parent_id: z.string().max(64).nullable().optional(),
  aliases: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
});

export const journalPayloadSchema = z.object({
  name_zh: z.string().trim().min(1).max(200),
  name_en: z.string().trim().max(200).nullable().optional(),
  language: z.enum(['zh', 'en']),
  tier: z.enum(['CSSCI', 'CSSCI_EXT', 'SSCI', 'OTHER']),
  tier_list_version: z.string().max(50).nullable().optional(),
  journal_group: z.enum(['theory', 'policy', 'area', 'adjacent']).nullable().optional(),
  sponsor: z.string().max(200).nullable().optional(),
  citation_style: longText.nullable().optional(),
  submission_notes: longText.nullable().optional(),
});

// ---------------------------------------------------------------------------
// P2：理论与因果机制模型 + 去事实化学术文法卡片
// ---------------------------------------------------------------------------

export const independentVarSchema = z.object({
  name: z.string().trim().min(1).max(200).describe('自变量/前置条件名称（如“体系权力转移压力”）'),
  description: z.string().trim().min(1).max(4000).describe('变量内涵、操作化方式或变化方向'),
});

export const mechanismStepSchema = z.object({
  step: z
    .union([z.string(), z.number()])
    .transform((v) => String(v).trim())
    .pipe(z.string().min(1).max(120))
    .describe('传导步骤标识或简称（如“M1：精英威胁认知过滤”或“1”）'),
  description: z.string().trim().min(1).max(4000).describe('该步微观因果传导机制（谁在什么约束下做出了何种反应，如何推向下一环节）'),
  evidence_pages: z
    .array(z.number().int().min(1))
    .max(50)
    .default([])
    .describe('论证或经验证据所在的 PDF 页码列表（1..page_count）'),
});

export const competingExplanationSchema = z.object({
  explanation: z.string().trim().min(1).max(300).describe('竞争性解释/既有假说名称与核心主张'),
  proponents: z.string().trim().max(500).nullable().optional().describe('代表学者或流派（可选）'),
  how_ruled_out: z.string().trim().min(1).max(4000).describe('作者如何从逻辑盲区或经验反例上对其加以排他/限定边界'),
  evidence_pages: z.array(z.number().int().min(1)).max(50).optional().default([]).describe('排他论证所在的 PDF 页码'),
});

export const empiricalCaseSchema = z.object({
  case: z.string().trim().min(1).max(300).describe('经验案例/数据集名称（如“冷战后越南与菲律宾对华对冲战略比较”）'),
  period: z.string().trim().max(200).nullable().optional().describe('时间跨度（如“1991—2023 年”）'),
  role: z.string().trim().max(500).nullable().optional().describe('案例在研究设计中的功能（如“最可能案例/关键过程追踪案例/跨期对照”）'),
});

export const theoryModelPayloadSchema = z.object({
  label: z.string().trim().min(1).max(300).describe('理论模型简称（如“结构压力—国内动员能力双层传导模型”）'),
  paradigm_term_id: z.string().trim().max(64).nullable().optional().describe('理论流派词条 ID（与 paradigm 二选一）'),
  paradigm: z.string().trim().max(100).nullable().optional().describe('理论流派名称或别名（须为 active 的 paradigm 词条；无流派归属可留空）'),
  literature_critique: longText.nullable().optional().describe('既有文献梳理与批判策略：作者如何归类前人研究并指明机制黑箱或适用偏差'),
  independent_vars: z.array(independentVarSchema).max(20).default([]).describe('核心自变量（X）列表'),
  mechanism_chain: z.array(mechanismStepSchema).max(25).default([]).describe('微观因果传导链条（M1 → M2 → …）'),
  dependent_var: z.string().trim().max(2000).nullable().optional().describe('因变量（Y）：被解释的结果变量及其类型分化'),
  scope_conditions: longText.nullable().optional().describe('理论适用边界/前提条件（Scope Conditions）'),
  competing_explanations: z.array(competingExplanationSchema).max(20).default([]).describe('竞争性解释及其排他证伪逻辑'),
  empirical_cases: z.array(empiricalCaseSchema).max(30).default([]).describe('经验检验案例或实证样本'),
});
export type TheoryModelPayload = z.infer<typeof theoryModelPayloadSchema>;

export const styleCardPayloadSchema = z.object({
  id: z.string().trim().max(64).optional().describe('更新既有卡片时传入卡片 ID；新建时省略'),
  section_type: z.enum(SECTION_TYPES).describe('所属论文模块'),
  move_term_id: z.string().trim().max(64).nullable().optional().describe('修辞动作词条 ID（与 rhetorical_move 二选一）'),
  rhetorical_move: z.string().trim().max(100).nullable().optional().describe('修辞动作名称或别名（须为 active 的 rhetorical_move 词条）'),
  abstract_skeleton: z
    .string()
    .trim()
    .min(6)
    .max(4000)
    .describe('去事实化可复用句法骨架：剥离具体国家/事件/年份名词，至少含一个 [语义占位符]（如 [既有解释维度]、[核心传导机制]）'),
  original_excerpt: z
    .string()
    .trim()
    .min(8)
    .max(4000)
    .describe('原文连续示范句（严禁使用省略号删节中间字词；服务端将在 excerpt_pdf_page 及相邻页逐字核验）'),
  excerpt_pdf_page: z.number().int().min(1).describe('示范句所在的 PDF 页码（1..page_count）'),
  connectors: z
    .array(z.string().trim().min(1).max(200))
    .max(20)
    .default([])
    .describe('提取的高频学术连接词与动词搭配（如“既有解释虽触及……却未能廓清……”）'),
  usage_notes: z
    .string()
    .trim()
    .max(4000)
    .nullable()
    .optional()
    .describe('语域与去 AI 套话要点：该句式在目标期刊中的分寸感、如何避免生硬翻译腔或总分总模板腔'),
  language: z.enum(['zh', 'en']).optional().describe('卡片语种（默认继承论文语种）'),
});
export type StyleCardPayload = z.infer<typeof styleCardPayloadSchema>;

// ---------------------------------------------------------------------------
// P3：多版本期刊风格档案（journal_profiles）
// ---------------------------------------------------------------------------

export const journalProfilePayloadSchema = z.object({
  based_on_paper_ids: z
    .array(z.string().trim().min(1).max(64))
    .max(200)
    .default([])
    .describe('本版风格档案归纳所依据的库内论文 ID 列表'),
  summary: z.string().trim().min(1).max(4000).describe('一段话概括该刊的学术定位、问题意识偏好与整体行文气质'),
  structure_patterns: longText
    .nullable()
    .optional()
    .describe('常见篇章结构模式（Markdown）：各模块篇幅分配、引言破题节奏、理论与实证衔接习惯'),
  preferred_moves: longText
    .nullable()
    .optional()
    .describe('高频修辞动作偏好：文献对话切口、机制推演句路、页下注商榷习惯'),
  stylistic_traits: longText
    .nullable()
    .optional()
    .describe('句法与语域特征：理论抽象度、史料/数据颗粒度、长短句节奏与常用学术连接词'),
  taboos: longText
    .nullable()
    .optional()
    .describe('该刊忌讳的写法：如空泛对策口号、教材式文献罗列、生硬西式翻译腔等'),
  citation_format: longText
    .nullable()
    .optional()
    .describe('注释与引文体例细则：页下注/尾注规范、首次引用与再次引用格式、外文及网络文献著录要点'),
});
export type JournalProfilePayload = z.infer<typeof journalProfilePayloadSchema>;


// ---------------------------------------------------------------------------
// P4：论文产线阶段产物（content_json 结构校验；允许附加字段）
// ---------------------------------------------------------------------------

const idList = z.array(z.string().trim().min(1).max(64)).max(60).default([]);
const strList = (maxItems: number, maxLen = 1000) => z.array(z.string().trim().min(1).max(maxLen)).max(maxItems);

export const projectPreferencesSchema = z
  .object({
    paradigm_preference: z.string().trim().max(500).optional().describe('理论流派偏好或拟对话流派'),
    method_preference: z.string().trim().max(500).optional().describe('研究方法偏好（过程追踪、比较案例、定量等）'),
    region_focus: z.string().trim().max(500).optional().describe('区域国别聚焦'),
    word_target: z.number().int().min(1500).max(60000).optional().describe('目标纯正文篇幅（字，默认不含页下注与参考文献；未设时参考主投期刊实测基线）'),
    conclusion_max_words: z.number().int().min(300).max(10000).optional().describe('结语/结论纯正文字数上限（未设时参考主投期刊实测结语基线）'),
    body_excludes_footnotes: z.boolean().optional().describe('字数预算是否仅计纯正文、不含页下注与参考文献（默认 true）'),
    source_cutoff: z.string().trim().max(40).optional().describe('经验资料与数据时间截止点'),
    deadline: z.string().trim().max(40).optional().describe('计划截稿日期'),
    avoid: z.string().trim().max(2000).optional().describe('明确不想做的方向或写法'),
    user_materials: z.string().trim().max(4000).optional().describe('Jasmine 已掌握或可提供的外部数据/材料'),
  })
  .loose();
export type ProjectPreferences = z.infer<typeof projectPreferencesSchema>;

export const briefContentSchema = z
  .object({
    direction: z.string().trim().min(2).max(2000).describe('一句话选题大方向（尽量保留 Jasmine 原话）'),
    target_journals: z.array(z.string().trim().min(1).max(200)).min(1).max(3).describe('目标期刊名称，首项为主投'),
    preferences: projectPreferencesSchema.optional(),
    user_quote: z.string().trim().max(4000).optional().describe('Jasmine 立项时的原话'),
  })
  .loose();

export const causalChainSchema = z
  .object({
    x: z.string().trim().min(1).max(1000).describe('解释变量 / 外生条件'),
    mechanisms: strList(8).min(1).describe('中介传导步骤 M1 → M2 …'),
    y: z.string().trim().min(1).max(1000).describe('被解释结果'),
  })
  .loose();

const noveltyBriefSchema = z
  .object({
    closest_paper_ids: idList.describe('查新返回的最相近库内论文 ID'),
    closest_radar_titles: strList(6, 500).optional(),
    difference: z.string().trim().min(1).max(2000).describe('与最近文献的实质区别'),
    verdict: z.string().trim().max(40).optional(),
  })
  .loose();

export const topicCandidateSchema = z
  .object({
    code: z.string().trim().min(1).max(10).describe('候选编号，如 T1'),
    title: z.string().trim().min(2).max(300),
    puzzle: z.string().trim().min(10).max(3000).describe('经验困惑 / 理论反常'),
    causal_chain: causalChainSchema,
    gap_signal_refs: strList(8, 200).default([]).describe('依托的缺口信号（如 G1 机制冲突 #2）'),
    advances_paper_ids: idList.describe('该选题直接对话或推进的库内论文 ID'),
    journal_fit: z.string().trim().min(1).max(2000).describe('与目标期刊档案/语料分布的契合说明'),
    data_needs: z.string().trim().min(1).max(2000).describe('所需数据与材料，标明库内可得 / 需外部提供'),
    feasibility: z.string().trim().min(1).max(1000),
    risks: z.string().trim().min(1).max(2000),
    novelty: noveltyBriefSchema.optional(),
  })
  .loose();

export const topicCandidatesContentSchema = z
  .object({
    candidates: z.array(topicCandidateSchema).min(3).max(10),
    recommendation: z.string().trim().max(2000).optional(),
  })
  .loose();

export const topicCardContentSchema = z
  .object({
    chosen_candidate_code: z.string().trim().max(10).optional(),
    title: z.string().trim().min(2).max(300),
    research_question: z.string().trim().min(5).max(2000),
    puzzle: z.string().trim().min(10).max(3000),
    causal_chain: causalChainSchema,
    contribution: z.string().trim().min(5).max(3000),
    advances_paper_ids: idList,
    target_journal: z.string().trim().min(1).max(200),
    novelty: noveltyBriefSchema,
    data_plan: z.string().trim().min(1).max(3000),
    risks: z.string().trim().max(2000).optional(),
    user_quote: z.string().trim().max(4000).optional().describe('Jasmine 选题时的原话'),
  })
  .loose();

export const argumentContentSchema = z
  .object({
    research_question: z.string().trim().min(5).max(2000),
    core_argument: z.string().trim().min(10).max(4000),
    mechanism: z
      .array(
        z
          .object({
            step: z.string().trim().min(1).max(300),
            description: z.string().trim().min(1).max(3000),
            observable_implications: strList(8).min(1).describe('若机制成立应观察到的经验痕迹'),
          })
          .loose(),
      )
      .min(1)
      .max(8),
    competing_explanations: z
      .array(
        z
          .object({
            explanation: z.string().trim().min(1).max(1000),
            proponents_paper_ids: idList.optional(),
            how_ruled_out: z.string().trim().min(10).max(3000).describe('排他检验逻辑：何种证据出现即可否定该解释'),
            evidence_needed: z.string().trim().max(2000).optional(),
          })
          .loose(),
      )
      .min(2)
      .max(4),
    scope_conditions: strList(10).min(1),
    case_selection: z
      .object({
        cases: strList(10, 300).min(1),
        logic: z.string().trim().min(10).max(3000).describe('案例选择逻辑（最大相似/最大差异、关键案例、偏离案例等）'),
      })
      .loose(),
    contributions: strList(6).min(1),
  })
  .loose();

export const outlineSectionSchema = z
  .object({
    section_key: z
      .string()
      .trim()
      .regex(/^[a-z0-9_-]{1,40}$/)
      .describe('节点键（小写字母/数字/下划线），后续 section_draft 以此挂接，如 s1_intro'),
    heading: z.string().trim().min(1).max(200).describe('拟用标题，如“一、问题的提出”'),
    section_type: z.enum(SECTION_TYPES),
    purpose: z.string().trim().min(1).max(2000).describe('本节在论证中承担的功能'),
    moves: strList(12, 200).min(1).describe('修辞动作序列（尽量使用受控词表 rhetorical_move 词条名）'),
    word_budget: z.number().int().min(100).max(30000),
    evidence_slots: strList(20).default([]).describe('需要的经验证据/数据槽位'),
    citation_slots: strList(20).default([]).describe('需要的文献引证槽位（可写库内 paper_id 或待查文献）'),
  })
  .loose();

export const outlineContentSchema = z
  .object({
    target_journal: z.string().trim().min(1).max(200),
    title: z.string().trim().max(300).optional(),
    total_word_budget: z.number().int().min(1000).max(80000),
    sections: z.array(outlineSectionSchema).min(3).max(20),
    style_notes: z.string().trim().max(4000).optional().describe('对齐期刊档案的结构/语域要点'),
  })
  .loose();

/** landscape 通常由 build_topic_landscape 生成，仅要求为对象。 */
export const landscapeContentSchema = z.object({}).loose();

export const sectionDraftContentSchema = z
  .object({
    section_key: z
      .string()
      .trim()
      .regex(/^[a-z0-9_-]{1,40}$/)
      .optional()
      .describe('大纲节点键（可省略，由外层 section_key 自动填入）'),
    heading: z.string().trim().min(1).max(200).describe('本节标题'),
    moves_used: strList(15, 200).default([]).describe('本节实际执行的修辞动作序列'),
    evidence_codes_used: z
      .array(z.string().trim().regex(/^E\d+$/i))
      .max(120)
      .default([])
      .describe('本节正文中引用的证据台账编号（如 ["E1", "E3"]；服务器将与正文中的 [[E..]] 自动对齐核验）'),
    style_card_ids_referenced: idList.optional().describe('借鉴了句法骨架的文法卡片 ID（供反照抄比对）'),
    word_count: z.number().int().min(1).max(60000).optional(),
    transition_to_next: z.string().trim().max(1500).optional().describe('与下一节的逻辑承接说明'),
    open_issues: strList(12).default([]).describe('本节仍待补充的材料或需 Jasmine 拍板处'),
    style_overrides: z
      .array(
        z.object({
          rule_id: z.string().trim().min(3).max(60),
          reason: z.string().trim().min(8).max(400).describe('为何此处保留该写法（如“三类政策工具的实质比较”）'),
        }),
      )
      .max(20)
      .optional()
      .describe('对某条行文规则的有理由豁免；体检不再告警，认可后计入规则的豁免统计'),
  })
  .loose();

export const externalBibliographySchema = z
  .object({
    authors: z.array(z.string().trim().min(1).max(100)).max(30).optional(),
    title: z.string().trim().max(500).nullable().optional(),
    container_title: z.string().trim().max(300).nullable().optional().describe('期刊名、书名或报告系列名'),
    year: z.number().int().min(1000).max(2100).nullable().optional(),
    volume: z.string().trim().max(20).nullable().optional(),
    issue: z.string().trim().max(20).nullable().optional(),
    pages: z.string().trim().max(40).nullable().optional(),
    publisher: z.string().trim().max(200).nullable().optional(),
    place: z.string().trim().max(100).nullable().optional(),
    doi: z.string().trim().max(200).nullable().optional(),
    url: httpCitationUrlSchema(500).nullable().optional(),
    language: z.enum(['zh', 'en']).nullable().optional(),
    item_type: z.enum(['journal', 'book', 'chapter', 'report', 'web', 'other']).nullable().optional(),
  })
  .loose();
export type ExternalBibliographyInput = z.infer<typeof externalBibliographySchema>;

export const projectFrontMatterSchema = z
  .object({
    abstract_zh: z.string().trim().max(20000).nullable().optional(),
    title_en: z.string().trim().max(500).nullable().optional(),
    abstract_en: z.string().trim().max(20000).nullable().optional(),
    keywords_zh: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
    keywords_en: z.array(z.string().trim().min(1).max(60)).max(30).optional(),
    author: z.string().trim().max(200).nullable().optional(),
    affiliation: z.string().trim().max(300).nullable().optional(),
    fund_note: z.string().trim().max(2000).nullable().optional(),
  })
  .partial();
export type ProjectFrontMatterPatch = z.infer<typeof projectFrontMatterSchema>;

export const evidencePayloadSchema = z.object({
  kind: z.enum(EVIDENCE_KINDS),
  section_key: z
    .string()
    .trim()
    .regex(/^[a-z0-9_-]{1,40}$/)
    .nullable()
    .optional()
    .describe('挂接的大纲章节键（跨节通用可留空）'),
  slot_hint: z.string().trim().max(500).nullable().optional().describe('对应大纲的证据槽位或引证槽位说明'),
  paper_id: z.string().trim().max(64).nullable().optional().describe('库内论文 ID（library_quote / library_paraphrase 必填）'),
  pdf_page: z.number().int().min(1).max(5000).nullable().optional().describe('PDF 页码（传入后服务器自动核验并转换印刷页码）'),
  claim_or_summary: z.string().trim().min(2).max(5000).describe('该条证据支撑的论断、观点转述或缺口说明'),
  excerpt: z
    .string()
    .trim()
    .max(10000)
    .nullable()
    .optional()
    .describe('原文摘录（library_quote 必填且将逐字核验；外部档案/数据/访谈也可贴关键摘录）'),
  source_citation: z
    .string()
    .trim()
    .max(2000)
    .nullable()
    .optional()
    .describe('库外来源的完整题录/数据口径/档案卷宗号/访谈编号（库内来源自动生成规范页下注，无需手填）'),
  bibliography: externalBibliographySchema.nullable().optional().describe('库外文献的结构化题录，供导出参考文献表与再次引用短格式'),
  attachment_id: z.string().trim().max(64).nullable().optional().describe('关联的项目外部附件 ID'),
  status: z
    .enum(EVIDENCE_STATUSES)
    .optional()
    .describe('仅在登记缺口清单时传 "needs_user"；库内/库外实证状态由服务器确定性判定'),
  note: z.string().trim().max(2000).nullable().optional(),
  skip_gate_reason: z.string().trim().max(2000).nullable().optional().describe('仅当 Jasmine 明确授权跳过 S4 结构门禁时填她原话'),
});
export type EvidencePayload = z.infer<typeof evidencePayloadSchema>;

export const evidenceUpdateSchema = evidencePayloadSchema.omit({ skip_gate_reason: true }).partial();
export type EvidenceUpdate = z.infer<typeof evidenceUpdateSchema>;

export const attachmentTextPayloadSchema = z.object({
  filename: z.string().trim().min(1).max(200),
  content_text: z.string().min(1).max(500000),
  mime_type: z.string().trim().max(120).optional(),
  kind: z.enum(ATTACHMENT_KINDS).default('other'),
  description: z.string().trim().max(1000).nullable().optional(),
});

export const reviewCommentSchema = z
  .object({
    issue: z.string().trim().min(2).max(2000).describe('审稿指出的核心问题或漏洞'),
    section_key: z.string().trim().max(40).nullable().optional().describe('涉及的章节键（全篇性问题可留空）'),
    suggestion: z.string().trim().min(2).max(3000).describe('具体修改建议'),
    resolution: z
      .enum(['pending', 'accepted', 'deferred', 'rejected'])
      .default('pending')
      .describe('Jasmine 裁决状态：pending 待定 / accepted 采纳并修订 / deferred 留作局限说明 / rejected 不采纳'),
  })
  .loose();

export const reviewReportContentSchema = z
  .object({
    target_journal: z.string().trim().min(1).max(200).describe('模拟审稿对齐的主投期刊'),
    verdict: z
      .enum(['ready', 'minor_revision', 'major_revision'])
      .describe('统稿与模拟审稿总体结论：ready 可直接统稿导出 / minor_revision 小修后导出 / major_revision 需返修关键章节'),
    overall_assessment: z.string().trim().min(10).max(8000).describe('从目标期刊匿名审稿人视角给出的总体评价'),
    major_comments: z.array(reviewCommentSchema).max(20).default([]).describe('核心学术审稿意见（机制排他性、证据链、概念界定等）'),
    minor_comments: z.array(reviewCommentSchema).max(30).default([]).describe('文字、体例、篇幅与细节打磨意见'),
    journal_fit_notes: z.string().trim().max(4000).nullable().optional().describe('与目标期刊切口偏好、注释体例及禁忌的契合度复核'),
    revision_plan: strList(20, 1000).default([]).describe('拟执行的分步修订清单（供 Jasmine 拍板）'),
  })
  .loose();

export const ARTIFACT_CONTENT_SCHEMAS = {
  brief: briefContentSchema,
  landscape: landscapeContentSchema,
  topic_candidates: topicCandidatesContentSchema,
  topic_card: topicCardContentSchema,
  argument: argumentContentSchema,
  outline: outlineContentSchema,
  section_draft: sectionDraftContentSchema,
  review_report: reviewReportContentSchema,
} as const;

// ---------------------------------------------------------------------------
// P4-D 三级权威信源白名单、立项近 3–5 年外部扫描与引源偏好图谱
// ---------------------------------------------------------------------------

export const trustedSourcePayloadSchema = z.object({
  name: z.string().trim().min(1).max(200).describe('信源机构或平台名称（如 CSIS、国务院新闻办公室、SpaceNews）'),
  domain_pattern: z.string().trim().min(3).max(200).describe('根域名或子域名匹配规则（如 csis.org、fcc.gov、spacenews.com）'),
  tier: z.enum(TRUSTED_SOURCE_TIERS).describe('三级权威等级或 blocked 禁引黑名单'),
  source_category: z.enum(TRUSTED_SOURCE_CATEGORIES).describe('信源类别'),
  region: z.string().trim().max(100).nullable().optional().describe('国别/区域归属（如 美国、中国、国际）'),
  paywall_type: z.enum(PAYWALL_TYPES).default('free').optional().describe('访问边界：free 免费公开 / metered 计量墙 / paywall 付费墙边界'),
  usage_rule: z.string().trim().max(2000).nullable().optional().describe('引用证据效力与限制规范'),
  citation_example: z.string().trim().max(2000).nullable().optional().describe('标准页下注引用格式示例'),
  enabled: z.boolean().optional().describe('是否启用该规则（默认 true）'),
});
export type TrustedSourcePayload = z.infer<typeof trustedSourcePayloadSchema>;

export const trustedSourcePatchSchema = trustedSourcePayloadSchema.partial();
export type TrustedSourcePatch = z.infer<typeof trustedSourcePatchSchema>;

export const upstreamCitationItemSchema = z
  .object({
    title: z.string().trim().min(1).max(500).describe('该报告/文章所援引的上游原始文献、法案或数据名称'),
    outlet_or_org: z.string().trim().max(200).nullable().optional().describe('上游出处机构、期刊或平台（如 FCC、International Security）'),
    channel_type: z.enum(CITED_CHANNEL_TYPES).nullable().optional().describe('上游引源渠道类别'),
    url: httpCitationUrlSchema(1000).nullable().optional().describe('上游一手链接（若公开可得）'),
    how_used: z.string().trim().max(1000).nullable().optional().describe('原报告/文章用该上游来源论证了什么'),
  })
  .loose();

export const projectExternalSourceItemSchema = z
  .object({
    title: z.string().trim().min(1).max(500).describe('外部权威报告、政策公报、核心论文或权威报道标题'),
    url: httpCitationUrlSchema(1000).nullable().optional().describe('原始权威 http(s) 链接（严禁 javascript:/data: 与 ?utm_source=chatgpt 等 AI 搜索追踪参数）'),
    authors_or_org: z.string().trim().max(300).nullable().optional().describe('作者或发布机构（如 CSIS、国务院新闻办公室、SpaceNews）'),
    pub_year: z.number().int().min(1900).max(2100).nullable().optional().describe('发布年份（立项强制重点覆盖近 3–5 年）'),
    pub_date: z.string().trim().max(50).nullable().optional().describe('精确发布日期（如 2025-11-14）'),
    tier_hint: z
      .enum(['tier1_official', 'tier2_scholarly_thinktank', 'tier3_media'])
      .nullable()
      .optional()
      .describe('当域名暂未在白名单登记时的建议权威层级'),
    source_category: z.enum(TRUSTED_SOURCE_CATEGORIES).optional().describe('信源类别（命中白名单时可省略，自动继承）'),
    access_status: z
      .enum(EXTERNAL_ACCESS_STATUSES)
      .optional()
      .describe('全文可达状态：fetched_fulltext 已获全文 / abstract_only_paywall 仅获摘要（付费墙）/ metadata_only_paywall 仅获题录（付费墙）'),
    paywall_notice: z.string().trim().max(1000).nullable().optional().describe('面向用户的付费墙边界说明与需协助提供的全文提示'),
    summary: z.string().trim().min(4).max(8000).describe('核心内容、政策条款或研究发现摘要'),
    key_claims_or_data: z.string().trim().max(8000).nullable().optional().describe('可直接服务本研究的关键论断、时间节点或统计数据'),
    upstream_citations: z
      .array(upstreamCitationItemSchema)
      .max(30)
      .optional()
      .describe('从该报告/文章中顺藤摸瓜提取的上游权威引源（系统将自动沉淀到引源偏好库）'),
    attachment_id: z.string().trim().max(64).nullable().optional().describe('用户后续补传全文后关联的项目附件 ID'),
  })
  .loose();
export type ProjectExternalSourceInput = z.infer<typeof projectExternalSourceItemSchema>;

export const citationPatternPayloadSchema = z
  .object({
    origin_type: z.enum(CITATION_ORIGIN_TYPES).describe('归纳来源：journal_synthesis 期刊整体 / library_paper 库内单篇 / external_report 外部权威报告'),
    journal_id: z.string().trim().max(64).nullable().optional().describe('关联期刊 ID（journal_synthesis 必填；library_paper 建议填）'),
    paper_id: z.string().trim().max(64).nullable().optional().describe('关联库内论文 ID（library_paper 必填）'),
    external_origin_name: z.string().trim().max(300).nullable().optional().describe('外部权威报告或媒体名称（external_report 必填）'),
    cited_channel_type: z.enum(CITED_CHANNEL_TYPES).describe('被引用的渠道类型（从哪里引）'),
    preferred_outlets: z
      .array(z.string().trim().min(1).max(200))
      .max(25)
      .default([])
      .describe('高频偏好的具体出处机构、期刊或域名列表'),
    citation_role: z.string().trim().min(2).max(2000).describe('引用职能：该渠道用来证明什么（如一手政策宣示、学术脉络锚定、事件发生时点）'),
    how_cited_convention: z.string().trim().min(2).max(3000).describe('喜欢如何引用：引入语习惯、正注配合方式与页下注格式惯例'),
    sample_footnote: z.string().trim().max(2000).nullable().optional().describe('真实页下注或引用原例'),
    frequency_pct: z.number().min(0).max(100).nullable().optional().describe('该渠道在实测注释中的大致占比（0–100）'),
    taboo_or_pitfall: z.string().trim().max(2000).nullable().optional().describe('该渠道的引源红线与常见忌讳'),
  })
  .loose();
export type CitationPatternPayload = z.infer<typeof citationPatternPayloadSchema>;

export const citationPatternPatchSchema = z
  .object({
    cited_channel_type: z.enum(CITED_CHANNEL_TYPES).optional(),
    external_origin_name: z.string().trim().max(300).nullable().optional(),
    preferred_outlets: z.array(z.string().trim().min(1).max(200)).max(25).optional(),
    citation_role: z.string().trim().min(2).max(2000).optional(),
    how_cited_convention: z.string().trim().min(2).max(3000).optional(),
    sample_footnote: z.string().trim().max(2000).nullable().optional(),
    frequency_pct: z.number().min(0).max(100).nullable().optional(),
    taboo_or_pitfall: z.string().trim().max(2000).nullable().optional(),
    review_status: z.enum(REVIEW_STATUSES).optional(),
  })
  .loose();
export type CitationPatternPatch = z.infer<typeof citationPatternPatchSchema>;


