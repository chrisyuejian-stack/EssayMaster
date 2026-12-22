import { z } from 'zod';
import { FACETS, NOTE_KINDS, NOTE_TARGETS, PAGE_QUALITIES, SECTION_TYPES, TEXT_SOURCES } from './shared/constants';

const shortText = z.string().trim().max(500);
const longText = z.string().trim().max(20000);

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

