// 前后端共享的枚举与中文标签（无依赖，可被 Worker 与前端同时引用）。

export const PAPER_STATUSES = ['uploaded', 'text_ready', 'triaged', 'theory_done', 'style_done', 'reviewed'] as const;
export type PaperStatus = (typeof PAPER_STATUSES)[number];
export const PAPER_STATUS_LABELS: Record<PaperStatus, string> = {
  uploaded: '已上传',
  text_ready: '文本就绪',
  triaged: '已分拣',
  theory_done: '理论已抽取',
  style_done: '文法卡片已抽取',
  reviewed: '已审核',
};

export const FACETS = ['subfield', 'paradigm', 'methodology', 'rhetorical_move', 'region', 'topic'] as const;
export type Facet = (typeof FACETS)[number];
export const FACET_LABELS: Record<Facet, string> = {
  subfield: '子领域',
  paradigm: '理论流派',
  methodology: '研究方法',
  rhetorical_move: '修辞动作',
  region: '区域国别',
  topic: '议题',
};

export const SECTION_TYPES = [
  'abstract',
  'introduction',
  'literature_review',
  'theory_framework',
  'research_design',
  'case_tracing',
  'quantitative_discussion',
  'conclusion',
  'footnote_debate',
] as const;
export type SectionType = (typeof SECTION_TYPES)[number];
export const SECTION_LABELS: Record<SectionType, string> = {
  abstract: '摘要',
  introduction: '引言',
  literature_review: '文献综述',
  theory_framework: '理论框架',
  research_design: '研究设计',
  case_tracing: '案例分析',
  quantitative_discussion: '定量分析',
  conclusion: '结论',
  footnote_debate: '脚注商榷',
};

export const REVIEW_STATUSES = ['draft', 'approved', 'rejected'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];
export const REVIEW_LABELS: Record<ReviewStatus, string> = { draft: '草稿', approved: '已认可', rejected: '已驳回' };

export const NOTE_TARGETS = ['paper', 'theory_model', 'style_card', 'journal', 'term', 'session', 'general'] as const;
export type NoteTarget = (typeof NOTE_TARGETS)[number];
export const NOTE_KINDS = ['opinion', 'correction', 'question', 'insight'] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
export const NOTE_KIND_LABELS: Record<NoteKind, string> = {
  opinion: '意见',
  correction: '更正',
  question: '疑问',
  insight: '洞见',
};

export const JOURNAL_TIERS = ['CSSCI', 'CSSCI_EXT', 'SSCI', 'OTHER'] as const;
export type JournalTier = (typeof JOURNAL_TIERS)[number];
export const TIER_LABELS: Record<JournalTier, string> = {
  CSSCI: 'CSSCI',
  CSSCI_EXT: 'CSSCI 扩展版',
  SSCI: 'SSCI',
  OTHER: '其他',
};
export const JOURNAL_GROUPS = ['theory', 'policy', 'area', 'adjacent'] as const;
export type JournalGroup = (typeof JOURNAL_GROUPS)[number];
export const GROUP_LABELS: Record<JournalGroup, string> = {
  theory: '理论/综合',
  policy: '综合/政策',
  area: '区域国别',
  adjacent: '相关学科',
};

export const PAGE_QUALITIES = ['ok', 'garbled', 'ocr_low', 'empty'] as const;
export type PageQuality = (typeof PAGE_QUALITIES)[number];
export const TEXT_SOURCES = ['pdfjs', 'ocr', 'manual'] as const;
export type TextSource = (typeof TEXT_SOURCES)[number];

// ---------------------------------------------------------------------------
// P4 论文产线
// ---------------------------------------------------------------------------

export const PROJECT_STAGES = ['brief', 'landscape', 'topic', 'argument', 'outline', 'evidence', 'drafting', 'review', 'export'] as const;
export type ProjectStage = (typeof PROJECT_STAGES)[number];
export const PROJECT_STAGE_LABELS: Record<ProjectStage, string> = {
  brief: 'S0 立项',
  landscape: 'S1 文献版图',
  topic: 'S2 选题',
  argument: 'S3 论证框架',
  outline: 'S4 期刊化结构',
  evidence: 'S5 证据台账',
  drafting: 'S6 分节成文',
  review: 'S7 统稿与模拟审',
  export: 'S8 导出',
};

export const PROJECT_STATUSES = ['active', 'paused', 'done', 'archived'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const ARTIFACT_KINDS = [
  'brief',
  'landscape',
  'topic_candidates',
  'topic_card',
  'argument',
  'outline',
  'section_draft',
  'review_report',
  'manuscript',
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
/** 当前已开放通过 save_project_artifact 写入的产物类型（S0–S7；S8 manuscript 由 assemble_manuscript 专门生成）。 */
export const P4A_ARTIFACT_KINDS = ['brief', 'landscape', 'topic_candidates', 'topic_card', 'argument', 'outline'] as const;
export type P4AArtifactKind = (typeof P4A_ARTIFACT_KINDS)[number];
export const WRITABLE_ARTIFACT_KINDS = [
  'brief',
  'landscape',
  'topic_candidates',
  'topic_card',
  'argument',
  'outline',
  'section_draft',
  'review_report',
] as const;
export type WritableArtifactKind = (typeof WRITABLE_ARTIFACT_KINDS)[number];
export const ARTIFACT_KIND_LABELS: Record<ArtifactKind, string> = {
  brief: '立项卡',
  landscape: '文献版图',
  topic_candidates: '候选选题',
  topic_card: '选定题卡',
  argument: '论证框架',
  outline: '期刊化结构',
  section_draft: '分节草稿',
  review_report: '统稿审查报告',
  manuscript: '成稿',
};
/** 产物所属阶段。 */
export const ARTIFACT_STAGE: Record<ArtifactKind, ProjectStage> = {
  brief: 'brief',
  landscape: 'landscape',
  topic_candidates: 'topic',
  topic_card: 'topic',
  argument: 'argument',
  outline: 'outline',
  section_draft: 'drafting',
  review_report: 'review',
  manuscript: 'export',
};

export const ARTIFACT_STATUSES = ['draft', 'approved', 'rejected', 'superseded'] as const;
export type ArtifactStatus = (typeof ARTIFACT_STATUSES)[number];
export const ARTIFACT_STATUS_LABELS: Record<ArtifactStatus, string> = {
  draft: '草稿',
  approved: '已认可',
  rejected: '已驳回',
  superseded: '已被新版取代',
};

/** 严格门禁：写入某类产物前，前置产物须达到的状态（exists = 存在未驳回版本即可）。 */
export const ARTIFACT_GATES: Partial<Record<ArtifactKind, { kind: ArtifactKind; need: 'approved' | 'exists' }>> = {
  landscape: { kind: 'brief', need: 'approved' },
  topic_candidates: { kind: 'landscape', need: 'approved' },
  topic_card: { kind: 'topic_candidates', need: 'exists' },
  argument: { kind: 'topic_card', need: 'approved' },
  outline: { kind: 'argument', need: 'approved' },
  section_draft: { kind: 'outline', need: 'approved' },
  review_report: { kind: 'section_draft', need: 'approved' },
  manuscript: { kind: 'review_report', need: 'approved' },
};

export const CITATION_EXPORT_STYLES = [
  'auto',
  'cssci_footnote',
  'cssci_footnote_with_bib',
  'ssci_footnote',
  'author_year',
] as const;
export type CitationExportStyle = (typeof CITATION_EXPORT_STYLES)[number];
export type ConcreteCitationMode = Exclude<CitationExportStyle, 'auto'>;
export const CITATION_EXPORT_STYLE_LABELS: Record<CitationExportStyle, string> = {
  auto: '按主投期刊自动匹配',
  cssci_footnote: '中文 CSSCI 通行页下注（《世界经济与政治》/《中国社会科学》体例，无文末参考文献）',
  cssci_footnote_with_bib: '中文 CSSCI 页下注 + 文末参考文献表',
  ssci_footnote: '英文 Chicago / SSCI 页下注 + Bibliography',
  author_year: '文内括号（作者，年份：页码）+ 文末参考文献表',
};

export const EVIDENCE_KINDS = [
  'library_quote',
  'library_paraphrase',
  'external_literature',
  'data',
  'archive',
  'interview',
  'other',
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
export const EVIDENCE_KIND_LABELS: Record<EvidenceKind, string> = {
  library_quote: '库内逐字引语',
  library_paraphrase: '库内观点转述',
  external_literature: '库外文献',
  data: '数据与统计表',
  archive: '档案与官方文件',
  interview: '访谈与田野材料',
  other: '其他外部材料',
};

export const EVIDENCE_STATUSES = ['verified', 'unverified_external', 'needs_user'] as const;
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];
export const EVIDENCE_STATUS_LABELS: Record<EvidenceStatus, string> = {
  verified: '已核验（库内原文）',
  unverified_external: '外部来源（未核验库内原文）',
  needs_user: '缺口待补（需 Jasmine 提供材料）',
};

export const ATTACHMENT_KINDS = ['data', 'archive', 'literature', 'notes', 'image', 'other'] as const;
export type AttachmentKind = (typeof ATTACHMENT_KINDS)[number];
export const ATTACHMENT_KIND_LABELS: Record<AttachmentKind, string> = {
  data: '数据/CSV',
  archive: '档案/公文',
  literature: '文献摘录',
  notes: '笔记/提纲',
  image: '图表/扫描件',
  other: '其他附件',
};

/** 单次 read_paper_pages 的最大页数，避免撑爆客户端上下文。 */
export const MAX_PAGES_PER_READ = 10;
/** 上传 PDF 大小上限（Workers 请求体上限 100 MB，留余量）。 */
export const MAX_PDF_BYTES = 90 * 1024 * 1024;
/** 项目外部附件大小上限（25 MB）。 */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** 附件文本/CSV 摘要只解码的前缀上限，避免整文件拆行撑爆 Worker 内存。 */
export const MAX_ATTACHMENT_SUMMARY_BYTES = 256 * 1024;
/** 允许在管理后台以 inline 打开的附件 MIME（其余一律强制下载）。 */
export const INLINE_SAFE_ATTACHMENT_MIMES = [
  'application/pdf',
  'text/plain',
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;

// ---------------------------------------------------------------------------
// P4-D 三级权威信源白名单与引源偏好图谱
// ---------------------------------------------------------------------------

export const TRUSTED_SOURCE_TIERS = ['tier1_official', 'tier2_scholarly_thinktank', 'tier3_media', 'blocked'] as const;
export type TrustedSourceTier = (typeof TRUSTED_SOURCE_TIERS)[number];
export const TRUSTED_SOURCE_TIER_LABELS: Record<TrustedSourceTier, string> = {
  tier1_official: '一级：政府/立法/国际组织一手公报',
  tier2_scholarly_thinktank: '二级：同行评议期刊与顶级智库/数据库',
  tier3_media: '三级：官方与主流/专业权威媒体',
  blocked: '禁引黑名单（一票否决）',
};

export const TRUSTED_SOURCE_CATEGORIES = [
  'government',
  'international_org',
  'academic_journal',
  'think_tank',
  'database',
  'official_media',
  'industry_media',
  'unreliable',
] as const;
export type TrustedSourceCategory = (typeof TRUSTED_SOURCE_CATEGORIES)[number];
export const TRUSTED_SOURCE_CATEGORY_LABELS: Record<TrustedSourceCategory, string> = {
  government: '政府/军方/立法/监管',
  international_org: '国际组织',
  academic_journal: '学术期刊与出版库',
  think_tank: '权威智库与研究机构',
  database: '统计与专业数据库',
  official_media: '官方通讯社与央媒',
  industry_media: '国际主流与行业权威媒体',
  unreliable: '非权威/自媒体/百科（禁引）',
};

export const PAYWALL_TYPES = ['free', 'metered', 'paywall'] as const;
export type PaywallType = (typeof PAYWALL_TYPES)[number];
export const PAYWALL_TYPE_LABELS: Record<PaywallType, string> = {
  free: '免费公开',
  metered: '部分开放/计量墙',
  paywall: '付费墙边界（需用户补全文）',
};

export const EXTERNAL_ACCESS_STATUSES = ['fetched_fulltext', 'abstract_only_paywall', 'metadata_only_paywall'] as const;
export type ExternalAccessStatus = (typeof EXTERNAL_ACCESS_STATUSES)[number];
export const EXTERNAL_ACCESS_STATUS_LABELS: Record<ExternalAccessStatus, string> = {
  fetched_fulltext: '已获取公开全文/原文',
  abstract_only_paywall: '仅获题录与摘要（受限于付费墙）',
  metadata_only_paywall: '仅获题录元数据（受限于付费墙）',
};

export const CITATION_ORIGIN_TYPES = ['journal_synthesis', 'library_paper', 'external_report'] as const;
export type CitationOriginType = (typeof CITATION_ORIGIN_TYPES)[number];
export const CITATION_ORIGIN_TYPE_LABELS: Record<CitationOriginType, string> = {
  journal_synthesis: '期刊整体引源画像',
  library_paper: '库内单篇论文引源提炼',
  external_report: '外部权威报告/报道引源提炼',
};

export const CITED_CHANNEL_TYPES = [
  'government_policy',
  'intl_org',
  'think_tank',
  'en_journal_book',
  'zh_journal_book',
  'database_stat',
  'official_industry_media',
] as const;
export type CitedChannelType = (typeof CITED_CHANNEL_TYPES)[number];
export const CITED_CHANNEL_TYPE_LABELS: Record<CitedChannelType, string> = {
  government_policy: '政府战略/立法/行政令/监管公报',
  intl_org: '国际组织条约/决议/会议文件',
  think_tank: '权威智库与咨询评估报告',
  en_journal_book: '外文同行评议期刊与学术专著',
  zh_journal_book: '中文核心期刊与学术专著/译著',
  database_stat: '统计数据库与行业年鉴',
  official_industry_media: '官方媒体与行业权威媒体报道',
};

