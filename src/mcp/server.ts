import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Actor, Env } from '../env';
import {
  createJournalProfileVersion,
  findJournalByName,
  getJournal,
  getJournalProfileBundle,
  listJournals,
} from '../db/journals';
import {
  advanceStatus,
  getPaper,
  listPapers,
  pageQualitySummary,
  readPages,
  updatePaper,
} from '../db/papers';
import {
  addNote,
  endSession,
  getAnalysis,
  lastEndedSession,
  type NoteRow,
  startSession,
  upsertAnalysis,
} from '../db/reading';
import { corpusOverview, searchFulltext } from '../db/search';
import {
  deleteStyleCard,
  getStyleCard,
  listStyleCards,
  listStyleCardsForPaper,
  saveStyleCardsBatch,
} from '../db/style';
import { addPaperTags, createTerm, findTerm, listPaperTags, listTerms } from '../db/taxonomy';
import {
  deleteTheoryModel,
  DomainValidationError,
  getTheoryModel,
  listTheoryModels,
  listTheoryModelsForPaper,
  saveTheoryModel,
} from '../db/theory';
import {
  compareJournals,
  fetchStyleCardsForWriting,
  queryTheoryMatrix,
  verifyCitation,
} from '../db/writing';
import {
  analysisSchema,
  bibliographicPatchSchema,
  citationPatternPayloadSchema,
  journalProfilePayloadSchema,
  projectExternalSourceItemSchema,
  projectFrontMatterSchema,
  projectPreferencesSchema,
  styleCardPayloadSchema,
  theoryModelPayloadSchema,
  trustedSourcePayloadSchema,
} from '../schemas';
import { assembleManuscript, lintManuscript } from '../db/manuscript';
import {
  checkGate,
  createWritingProject,
  getArtifact,
  getArtifactByVersion,
  getEffectiveArtifact,
  getProjectState,
  getWritingProject,
  listWritingProjects,
  reviewProjectArtifact,
  saveProjectArtifact,
  saveUserSectionRevision,
  updateWritingProject,
} from '../db/projects';
import {
  addEvidence,
  assertAddEvidenceAllowed,
  createProjectAttachment,
  deleteEvidence,
  deleteProjectAttachment,
  listEvidence,
  listProjectAttachments,
  readProjectAttachment,
  updateEvidence,
} from '../db/evidence';
import { buildTopicLandscape, checkTopicNovelty, importExternalRadar, renderLandscapeMd } from '../db/landscape';
import { diagnoseRelayManuscript } from '../db/relay-diagnosis';
import { getSectionBrief } from '../db/section-brief';
import {
  STYLE_REVIEW_ACTIONS,
  STYLE_RULE_KINDS,
  STYLE_RULE_ORIGINS,
  STYLE_RULE_STATUSES,
  STYLE_SCOPE_LEVELS,
  STYLE_VERDICTS,
  computeJournalStyleMetrics,
  consolidateStyleMemory,
  curateStyleExemplar,
  getStyleConflictCases,
  listStyleExemplars,
  listStyleRules,
  proposeStyleRule,
  recordCardSignals,
  recordStyleAdjudication,
  resolveStylePack,
  reviewStyleRule,
  styleExemplarForMcpRevision,
  styleExemplarWithoutRawText,
  styleFeedbackPrompt,
  styleMemoryDigest,
  suggestRewrites,
} from '../db/style-memory';
import { BUILTIN_DETECTOR_IDS } from '../domain/style-detectors';
import {
  analyzeEmpiricalCitations,
  createTrustedSource,
  evaluateUrlAgainstWhitelist,
  extractHostFromUrl,
  hasAiSearchTrackingParam,
  listCitationPatterns,
  listTrustedSources,
  listTrustedSourcesForEnforcement,
  normalizeDomainPattern,
  saveCitationPatternsBatch,
  saveProjectExternalScanBatch,
  summarizeProjectExternalScan,
  updateTrustedSource,
} from '../db/sources';
import {
  EXTERNAL_FETCH_TIMEOUT_MS,
  fetchPublicHttpUrl,
  isAllowedFetchContentType,
  parsePublicHttpUrl,
  readCappedResponseText,
} from '../lib/safe-fetch';
import { RADAR_FORMATS } from '../domain/radar';
import {
  ARTIFACT_KIND_LABELS,
  ARTIFACT_KINDS,
  ATTACHMENT_KINDS,
  CITATION_EXPORT_STYLES,
  CITATION_ORIGIN_TYPES,
  CITED_CHANNEL_TYPES,
  EVIDENCE_KINDS,
  EVIDENCE_STATUSES,
  FACETS,
  FACET_LABELS,
  JOURNAL_GROUPS,
  JOURNAL_TIERS,
  MAX_PAGES_PER_READ,
  NOTE_KINDS,
  NOTE_TARGETS,
  PAPER_STATUSES,
  PAPER_STATUS_LABELS,
  PAYWALL_TYPES,
  PROJECT_STATUSES,
  REVIEW_STATUSES,
  SECTION_TYPES,
  TRUSTED_SOURCE_CATEGORIES,
  TRUSTED_SOURCE_TIERS,
  WRITABLE_ARTIFACT_KINDS,
} from '../shared/constants';
import type { PaperStatus } from '../shared/constants';
import { mineDiscourseUnitsFromCorpus } from '../db/discourse-units';
import { rebuildSemanticVectors } from '../db/semantic-index';
import { GUIDE_STAGES, GUIDES } from './guides';

export const SERVER_VERSION = '0.9.14';

const INSTRUCTIONS = `EssayMaster：管理员兼研究者 Jasmine 的国际关系（中文 CSSCI / 英文 SSCI）论文资料库、深度解构与协同写作引擎。
【自然语言指令路由】用户（Jasmine）只用简短日常自然语言下达指令（如“开始精读新上传的论文”“精读《某刊》一次10篇”“归纳《世界经济与政治》风格档案”“帮我按《外交评论》风格写一段文献综述”），无需用户输入工具名或流程细节。你必须自动识别意图，并在进入任一环节前主动调用 get_reading_guide(stage) 拉取内部质量标准严格执行：
- 首次开始工作 / 盘点待处理论文 / “开始精读……” → 先调 get_reading_guide("overview")，再调 start_session（复述上次 open_questions）与 corpus_overview / list_papers；
- 【精读直连入库与四件套质量标准】精读单篇或批量论文时默认流线化直连入库（无需逐篇停顿等用户确认，除非期刊无法识别、PDF 严重乱码或未经授权需覆盖 approved 记录）。每篇完整精读必须交付以下“四件套”（并同步提炼该文独特的引源偏好调 save_citation_patterns 入库）：
  1. 阶段 1 分拣与全维度标签 → 调 get_reading_guide("triage")，分批 read_paper_pages（每次 ≤${MAX_PAGES_PER_READ} 页，含页下注），复核初筛草稿偏差与页码 offset 后 save_triage + tag_paper（标签须配齐 subfield + methodology + topic，以及适用时的 paradigm 与 region；词表暂缺时立即调 propose_term 创建后当场绑定，严禁因词条处于 proposed 待审状态而留空！）；
  2. 阶段 2 理论与因果机制 → 调 get_reading_guide("theory")，保存高保真对称结构的 save_theory_model（有理论流派依托或对话时必须绑定 active 或 proposed 的 paradigm，严禁因待审留空；competing_explanations 尽量补全代表学者；scope_conditions 统一拆分为【作者明示边界】与【识别与证据边界】两层）；
  3. 阶段 3 高迁移度去事实化文法卡片 → 调 get_reading_guide("style")，跨模块（含 footnote_debate 页下注商榷/界定卡）精选 12–20 张卡片调 save_style_cards（original_excerpt 须连续逐字匹配，abstract_skeleton 忠实保留期刊句法结构且零专名/年份残留，connectors 必须独立提炼“……”纯关联词骨架、严禁原样复制 abstract_skeleton，usage_notes 聚焦写作修辞场景与审稿防御）；
  4. 阶段 4 法医级深度审读长笔记（必交！）→ 每篇精读收尾必须调用 add_note(target_type="paper", author="ai", kind="insight") 写入一篇 1200–2000 字结构化审读报告，固定涵盖：① 核心理论增量与初筛复核、② 概念操作化与编码独立性审计、③ 案例时序/计量识别对账、④ 可转化为新选题的理论靶点、⑤ 一手源与引证安全待核清单（若有代表性引源偏好可同步调 save_citation_patterns 沉淀）；
- 期刊风格归纳与引源偏好沉淀 → 必先调 get_reading_guide("journal_profile")，配合 get_journal_profile / analyze_citation_sources / compare_journals，归纳六维风格档案的同时，利用 save_citation_patterns 沉淀该刊“从哪里引、用来证什么、喜欢如何引、引源忌讳”；风格档案须先向用户展示草稿征得同意后再调 update_journal_profile；
- 协同写作与去 AI 润色 → 必先调 get_reading_guide("writing")，组合 query_theory_matrix + get_journal_profile + query_citation_patterns + fetch_style_cards（只学句法骨架、严禁照搬原句史实；正面学术文风与去模板保深重点学习目标刊及库内主流 C 刊重要文章文法，《世界经济与政治》风格独特仅投该刊时重点参考、投其他刊时次要考虑）+ verify_citation（逐处核查原文与印刷页码并生成合规页下注）；
- 论文产线 S0–S4（“我想写一篇关于……投《某刊》”“帮我想几个选题”）→ 必先调 get_reading_guide("project")，create_writing_project 生成立项卡 → 确认后调 get_reading_guide("project_topic") + list_trusted_sources，**强制先执行近 3–5 年外部权威信源检索**（覆盖一级政府/国际组织政策公报、二级权威智库报告/核心期刊/数据库、三级官方与主流媒体报道；可配合客户端联网搜索与 fetch_external_url 抓取核验页面并顺藤摸瓜提取报告中的上游权威引用 upstream_citations），调用 save_project_external_scan 登记入账，**明确向 Jasmine 列出受限于付费墙边界（CNKI / Elsevier / JSTOR / FT 等）仅获摘要的文献清单请她提供全文 PDF** → 再调 build_topic_landscape → 候选选题逐个 check_topic_novelty → save_project_artifact(topic_candidates)，由 Jasmine 选题；之后 get_reading_guide("project_argument") 搭论证框架、get_reading_guide("project_outline") 出期刊化结构；
- 论文产线 S5–S6（“准备证据台账 / 看看缺什么材料”“这节我补一份材料”“开始写第一节 / 写《……》这一节”）→ 必先调 get_reading_guide("project_drafting")；对照三级权威信源白名单（严禁引用 blocked 黑名单域名与带 ?utm_source=chatgpt 等追踪尾缀的链接），用 verify_citation + add_evidence 建立证据台账（库内缺口或付费墙待补材料以 status="needs_user" 登记请 Jasmine 补充，她补材料后用 add_evidence / update_evidence 入账），再逐节调 get_section_brief(section_key)（内置主投期刊引源偏好指导）起草 → save_project_artifact(kind="section_draft", section_key=...) → 展示给 Jasmine 审读；
- 论文产线 S7–S8（“统稿检查一下 / 模拟审稿”“把摘要和关键词补上”“导出成稿 / 出 Word”）→ 必先调 get_reading_guide("project_review")；先调 lint_manuscript 做全稿体检（自动拦截黑名单信源、AI 追踪链接与过度依赖三级媒体等问题）并修复任何硬性阻断 blocker，配合 update_project_metadata 补齐中英文标题/摘要/关键词/作者/基金注，再以主投期刊匿名外审视角生成 save_project_artifact(kind="review_report") 向 Jasmine 汇报；经她明确确认后调 assemble_manuscript 拼装全文并生成 Markdown (.md) 与带原生页下注的 Word (.docx) 成稿快照供后台下载。严格门禁：产线每阶段及每一节均须经 Jasmine 明确认可（review_project_artifact，附她原话）才能推进；
- “继续写那篇……” → list_writing_projects 定位 → get_project_state，按 next_step 接续；Jasmine 粘贴 CNKI 导出题录 → import_external_radar（只作雷达，不入正式文库）；
- 行文记忆与协同执行（“这段 AI 味太重”“引言不该这么写”“看看 / 整理我的文风规则”）→ 必先调 get_reading_guide("style_memory")：遵循“个人随手文笔让位于库内主流 C 刊学术风格，但对话协同指令必严格执行、她说的习惯与要求必记住沉淀并固化”——她的任何行文要求与习惯必先 add_note(author="user", style_feedback=true) 存原话，再 propose_style_rule 提炼为“情境 + 用法 + 例外”规则并长期固化（与库内文法卡冲突时必调 get_style_conflict_cases 摆出原句上下文与页码交她裁决后 record_style_adjudication 固化，多次“任何情况都不能写”升强抑制但不设硬阻断）；润色改写用 suggest_rewrites（按她的指令和固化规则执行，用目标刊及库内主流 C 刊重要文章的厚重学术复句承载，静默守住中介机制、排他/边界命题与概念法律颗粒度，严禁贴保深自检表）；她亲手改的稿子用 record_user_revision 登记；
- 随时用 add_note(author="user") 原话记录 Jasmine 的学术判断与偏好（项目相关的传 project_id）；所有写入均填真实 client、model 与 session_id；未经授权绝不覆盖 approved 内容；收工时调用 end_session。`;

interface Ctx {
  env: Env;
  /** 令牌或 OAuth 客户端名称，作为默认客户端名 */
  tokenName: string;
}

// ---------------------------------------------------------------------------
// 工具辅助
// ---------------------------------------------------------------------------

const ok = (data: unknown, note?: string): CallToolResult => ({
  content: [
    ...(note ? [{ type: 'text' as const, text: note }] : []),
    { type: 'text' as const, text: JSON.stringify(data, null, 2) },
  ],
});

const fail = (message: string, data?: unknown): CallToolResult => ({
  isError: true,
  content: [{ type: 'text' as const, text: data === undefined ? message : `${message}\n${JSON.stringify(data, null, 2)}` }],
});

/** 所有写入工具共享的溯源参数。 */
const writeMeta = {
  client: z.string().trim().max(40).optional().describe('客户端名称，如 codex / claude / chatgpt / antigravity；缺省为令牌或 OAuth 客户端名'),
  model: z.string().trim().max(80).optional().describe('你的模型名称，如 gpt-6.3-astra / claude-opus；强烈建议填写'),
  session_id: z.string().max(64).optional().describe('当前阅读会话 ID（start_session 返回）'),
};

function actorOf(ctx: Ctx, args: { client?: string; model?: string }): Actor {
  return { actor: 'ai', client: args.client || ctx.tokenName, model: args.model ?? null };
}

/** 把论文记入会话的 paper_ids（去重）。 */
async function touchSession(db: D1Database, sessionId: string | undefined, paperId: string): Promise<void> {
  if (!sessionId) return;
  await db
    .prepare(
      `UPDATE reading_sessions SET paper_ids = json_insert(paper_ids, '$[#]', ?1)
       WHERE id = ?2 AND NOT EXISTS (SELECT 1 FROM json_each(reading_sessions.paper_ids) WHERE value = ?1)`,
    )
    .bind(paperId, sessionId)
    .run();
}

/** 跨 facet 查找词条（名称或别名）。 */
async function findTermAnyFacet(db: D1Database, name: string) {
  for (const f of FACETS) {
    const t = await findTerm(db, f, name);
    if (t) return t;
  }
  return null;
}

async function resolveJournal(db: D1Database, ref: string) {
  const byId = await getJournal(db, ref.trim());
  return byId ?? (await findJournalByName(db, ref));
}

async function listNotesForPaperBundle(db: D1Database, paperId: string): Promise<NoteRow[]> {
  const { results } = await db
    .prepare(
      `SELECT * FROM notes
       WHERE (target_type = 'paper' AND target_id = ?1)
          OR (target_type = 'theory_model' AND target_id IN (SELECT id FROM theory_models WHERE paper_id = ?1))
          OR (target_type = 'style_card' AND target_id IN (SELECT id FROM style_cards WHERE paper_id = ?1))
       ORDER BY created_at DESC LIMIT 80`,
    )
    .bind(paperId)
    .all<NoteRow>();
  return results;
}

const NEXT_STEP: Record<PaperStatus, string> = {
  uploaded: '文本尚未入库，需用户在 Web 后台重新上传或提取文本。',
  text_ready: '下一步：分拣与全维打标。调用 get_reading_guide("triage") 复核题录/偏移并调用 save_triage + tag_paper（缺词条时即提即用 propose_term，勿留空）。',
  triaged: '下一步：理论与因果机制解构。调用 get_reading_guide("theory")，精读后直接调用 save_theory_model（绑定 paradigm 与双层 scope_conditions）并补齐多维标签。',
  theory_done: '下一步：去事实化文法卡片与深度审读长笔记。调用 get_reading_guide("style") 抽取 12–20 张卡片调用 save_style_cards，并在 paper 层写入 1200–2000 字五模块深度审读笔记（add_note）。',
  style_done: '分拣、理论模型与文法卡片均已入库（请确认 paper 层已留存 1200–2000 字深度审读笔记），可在 Web 后台抽检审核。',
  reviewed: '已全部审核完成。',
};

const compactPaper = (p: Awaited<ReturnType<typeof getPaper>>) =>
  p && {
    id: p.id,
    title: p.subtitle ? `${p.title}——${p.subtitle}` : p.title,
    authors: p.authors.map((a) => a.name),
    journal: p.journal_name,
    pub_year: p.pub_year,
    issue: p.issue,
    status: p.status,
    page_count: p.page_count,
  };

// ---------------------------------------------------------------------------
// 服务器
// ---------------------------------------------------------------------------

export function buildServer(ctx: Ctx): McpServer {
  const { env } = ctx;
  const db = env.DB;
  const server = new McpServer(
    { name: 'essaymaster', title: 'EssayMaster 国关论文库', version: SERVER_VERSION },
    { instructions: INSTRUCTIONS, jsonSchemaValidator: new CfWorkerJsonSchemaValidator() },
  );

  // ----- 概览与读取 --------------------------------------------------------

  server.registerTool(
    'corpus_overview',
    {
      title: '文库总览',
      description: '返回文库统计：各状态论文数、按期刊与级别分布、常用标签、理论模型/文法卡片/期刊档案总数及待审草稿数、最近入库论文与最近活动。',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => ok({ status_labels: PAPER_STATUS_LABELS, ...(await corpusOverview(db)) }),
  );

  server.registerTool(
    'list_papers',
    {
      title: '筛选论文',
      description:
        '按期刊、状态、年份、标签、关键词筛选论文，分页返回简要信息。期刊可用中文名或英文名；标签用词表名称或别名。',
      inputSchema: {
        journal: z.string().max(200).optional().describe('期刊名，如“世界经济与政治”或“International Security”'),
        status: z.enum(PAPER_STATUSES).optional().describe('论文处理状态'),
        year_from: z.number().int().optional(),
        year_to: z.number().int().optional(),
        tag: z.string().max(60).optional().describe('标签名称或别名'),
        tag_facet: z.enum(FACETS).optional().describe('标签所属维度（可选，用于消歧）'),
        q: z.string().max(200).optional().describe('在标题、作者、关键词、摘要中模糊匹配'),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      let journal_id: string | undefined;
      if (a.journal) {
        const j = await findJournalByName(db, a.journal);
        if (!j) return fail(`未找到期刊“${a.journal}”。可调用 list_journals 查看已登记期刊。`);
        journal_id = j.id;
      }
      let term_id: string | undefined;
      if (a.tag) {
        const t = a.tag_facet ? await findTerm(db, a.tag_facet, a.tag) : await findTermAnyFacet(db, a.tag);
        if (!t) return fail(`词表中没有“${a.tag}”。可调用 get_taxonomy 查看可用标签。`);
        term_id = t.id;
      }
      const r = await listPapers(db, {
        journal_id,
        term_id,
        status: a.status,
        year_from: a.year_from,
        year_to: a.year_to,
        q: a.q,
        limit: a.limit,
        offset: a.offset,
      });
      return ok({ total: r.total, offset: a.offset, items: r.items.map(compactPaper) });
    },
  );

  server.registerTool(
    'list_journals',
    {
      title: '期刊列表',
      description: '列出已登记期刊（CSSCI / CSSCI 扩展版 / SSCI 等）、库内论文数、文法卡片数及当前风格档案版本号。',
      inputSchema: {
        tier: z.enum(JOURNAL_TIERS).optional(),
        group: z.enum(JOURNAL_GROUPS).optional().describe('theory=理论/综合，policy=综合/政策，area=区域国别，adjacent=相关学科'),
        only_with_papers: z.boolean().default(false),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const rows = await listJournals(db, { tier: a.tier, group: a.group });
      return ok(
        rows
          .filter((j) => !a.only_with_papers || (j.paper_count ?? 0) > 0)
          .map((j) => ({
            id: j.id,
            name_zh: j.name_zh,
            name_en: j.name_en,
            tier: j.tier,
            group: j.journal_group,
            paper_count: j.paper_count,
            card_count: j.card_count ?? 0,
            current_profile_version: j.current_profile_version ?? null,
            current_profile_status: j.current_profile_status ?? null,
          })),
      );
    },
  );

  server.registerTool(
    'get_paper_dossier',
    {
      title: '论文档案',
      description:
        '返回单篇论文的完整结构化档案：题录、分拣分析、理论因果模型（theory_models）、去事实化文法卡片（style_cards）、受控标签、全部关联笔记（含用户意见）、分页文本质量，以及下一步建议。不含全文。',
      inputSchema: { paper_id: z.string().max(64) },
      annotations: { readOnlyHint: true },
    },
    async ({ paper_id }) => {
      const paper = await getPaper(db, paper_id);
      if (!paper) return fail(`论文 ${paper_id} 不存在。`);
      const [analysis, theory_models, style_cards, tags, notes, quality] = await Promise.all([
        getAnalysis(db, paper_id),
        listTheoryModelsForPaper(db, paper_id),
        listStyleCardsForPaper(db, paper_id),
        listPaperTags(db, paper_id),
        listNotesForPaperBundle(db, paper_id),
        pageQualitySummary(db, paper_id),
      ]);
      const { r2_key: _r2, file_sha256: _sha, ...bib } = paper;
      return ok({
        paper: { ...bib, status_label: PAPER_STATUS_LABELS[paper.status] },
        analysis,
        theory_models,
        style_cards,
        tags,
        notes,
        page_quality: quality,
        counts: { theory_models: theory_models.length, style_cards: style_cards.length },
        next_step: NEXT_STEP[paper.status],
      });
    },
  );

  server.registerTool(
    'read_paper_pages',
    {
      title: '读取原文页',
      description: `按 PDF 页码区间读取正文与页下注，单次最多 ${MAX_PAGES_PER_READ} 页。返回每页的印刷页码（引用时使用）与文本质量标记（garbled/ocr_low/empty 表示文本可能不可靠）。`,
      inputSchema: {
        paper_id: z.string().max(64),
        from: z.number().int().min(1).describe('起始 PDF 页码'),
        to: z.number().int().min(1).optional().describe(`结束 PDF 页码（含），缺省为 from+4，最多读 ${MAX_PAGES_PER_READ} 页`),
        include_footnotes: z.boolean().default(true),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const paper = await getPaper(db, a.paper_id);
      if (!paper) return fail(`论文 ${a.paper_id} 不存在。`);
      if (a.from > paper.page_count) return fail(`起始页超出范围：该论文共 ${paper.page_count} 页。`);
      const requested = a.to ?? a.from + 4;
      if (requested < a.from) return fail('to 不能小于 from。');
      const to = Math.min(requested, a.from + MAX_PAGES_PER_READ - 1, paper.page_count);
      const pages = await readPages(db, a.paper_id, a.from, to);
      const unreliable = pages.filter((p) => p.quality !== 'ok').map((p) => `${p.pdf_page}(${p.quality})`);
      return ok({
        paper_id: paper.id,
        title: paper.title,
        journal: paper.journal_name,
        page_count: paper.page_count,
        printed_page_offset: paper.printed_page_offset,
        range: { from: a.from, to },
        truncated: to < requested,
        next_from: to < paper.page_count ? to + 1 : null,
        unreliable_pages: unreliable,
        pages: pages.map((p) => ({
          pdf_page: p.pdf_page,
          printed_page: p.printed_page,
          quality: p.quality,
          text_source: p.text_source,
          body_text: p.body_text,
          ...(a.include_footnotes ? { footnote_text: p.footnote_text } : {}),
        })),
      });
    },
  );

  server.registerTool(
    'search_fulltext',
    {
      title: '全文检索',
      description:
        '在所有论文（或指定论文/期刊）的正文与页下注中检索，返回命中片段、PDF 页码与印刷页码。多个检索词用空格分隔（AND）；≥3 字检索词走 FTS5 索引，短词叠加 LIKE 过滤。',
      inputSchema: {
        query: z.string().trim().min(1).max(200),
        paper_id: z.string().max(64).optional(),
        journal: z.string().max(200).optional().describe('期刊名（中文或英文）'),
        limit: z.number().int().min(1).max(50).default(20),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      let journal_id: string | undefined;
      if (a.journal) {
        const j = await findJournalByName(db, a.journal);
        if (!j) return fail(`未找到期刊“${a.journal}”。`);
        journal_id = j.id;
      }
      return ok(await searchFulltext(db, a.query, { paper_id: a.paper_id, journal_id, limit: a.limit }));
    },
  );

  server.registerTool(
    'list_theory_models',
    {
      title: '检索理论模型',
      description: '跨文库检索已抽取的理论与因果机制模型，可按论文、期刊、理论流派、审核状态及关键词筛选。',
      inputSchema: {
        paper_id: z.string().max(64).optional(),
        journal: z.string().max(200).optional().describe('期刊中文名或英文名'),
        paradigm: z.string().max(100).optional().describe('理论流派名称或别名'),
        review_status: z.enum(REVIEW_STATUSES).optional(),
        q: z.string().max(200).optional().describe('在模型名、文献批判、变量、机制链、边界条件与竞争性解释中检索'),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      let journal_id: string | undefined;
      if (a.journal) {
        const j = await findJournalByName(db, a.journal);
        if (!j) return fail(`未找到期刊“${a.journal}”。`);
        journal_id = j.id;
      }
      let paradigm_term_id: string | undefined;
      if (a.paradigm) {
        const t = await findTerm(db, 'paradigm', a.paradigm);
        if (!t) return fail(`词表（paradigm）中未找到“${a.paradigm}”。`);
        paradigm_term_id = t.id;
      }
      return ok(
        await listTheoryModels(db, {
          paper_id: a.paper_id,
          journal_id,
          paradigm_term_id,
          review_status: a.review_status,
          q: a.q,
          limit: a.limit,
          offset: a.offset,
        }),
      );
    },
  );

  server.registerTool(
    'list_style_cards',
    {
      title: '检索文法与修辞卡片',
      description: '跨文库检索去事实化学术文法与修辞卡片，可按论文、期刊、章节模块、修辞动作、审核状态及全文关键词筛选。',
      inputSchema: {
        paper_id: z.string().max(64).optional(),
        journal: z.string().max(200).optional().describe('期刊中文名或英文名'),
        section_type: z.enum(SECTION_TYPES).optional().describe('论文模块类型'),
        rhetorical_move: z.string().max(100).optional().describe('修辞动作名称或别名'),
        review_status: z.enum(REVIEW_STATUSES).optional(),
        language: z.enum(['zh', 'en']).optional(),
        q: z.string().max(200).optional().describe('在句法骨架、学术连接词与使用要点中检索'),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      let journal_id: string | undefined;
      if (a.journal) {
        const j = await findJournalByName(db, a.journal);
        if (!j) return fail(`未找到期刊“${a.journal}”。`);
        journal_id = j.id;
      }
      let move_term_id: string | undefined;
      if (a.rhetorical_move) {
        const t = await findTerm(db, 'rhetorical_move', a.rhetorical_move);
        if (!t) return fail(`词表（rhetorical_move）中未找到“${a.rhetorical_move}”。`);
        move_term_id = t.id;
      }
      return ok(
        await listStyleCards(db, {
          paper_id: a.paper_id,
          journal_id,
          section_type: a.section_type,
          move_term_id,
          review_status: a.review_status,
          language: a.language,
          q: a.q,
          limit: a.limit,
          offset: a.offset,
        }),
      );
    },
  );

  // ----- 阅读规范与词表 ----------------------------------------------------

  server.registerTool(
    'get_reading_guide',
    {
      title: '阅读与抽取规范',
      description:
        '返回指定阶段的阅读与协同规范（Markdown）。overview=工作总则（首次使用必读），triage=分拣，theory=理论机制，style=文法卡片，journal_profile=期刊风格档案与跨刊对比，writing=学术协同写作与去 AI 润色，project=论文产线总则与门禁，project_topic=S1 文献版图与 S2 选题，project_argument=S3 论证框架，project_outline=S4 期刊化结构，project_drafting=S5 证据台账与 S6 分节成文。',
      inputSchema: { stage: z.enum(GUIDE_STAGES) },
      annotations: { readOnlyHint: true },
    },
    async ({ stage }) => ({ content: [{ type: 'text', text: GUIDES[stage] }] }),
  );

  server.registerTool(
    'get_taxonomy',
    {
      title: '受控词表',
      description:
        '返回受控词表（子领域、理论流派、研究方法、修辞动作、区域国别、议题），默认同时包含 active（已启用）与 proposed（待批准）词条、别名及使用次数。active 与 proposed 词条均可直接用于打标签（tag_paper）与绑定理论流派（save_theory_model），仅 deprecated 词条不可用。',
      inputSchema: {
        facet: z.enum(FACETS).optional(),
        include_proposed: z.boolean().default(true).describe('是否包含待批准的提议词条（默认 true，请优先复用已有待审词条）'),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const terms = await listTerms(db, {
        facet: a.facet,
        statuses: a.include_proposed ? ['active', 'proposed'] : ['active'],
      });
      const grouped: Record<string, { label: string; terms: unknown[] }> = {};
      for (const t of terms) {
        grouped[t.facet] ??= { label: FACET_LABELS[t.facet], terms: [] };
        grouped[t.facet]!.terms.push({
          id: t.id,
          name: t.name,
          ...(t.aliases.length ? { aliases: t.aliases } : {}),
          ...(t.description ? { description: t.description } : {}),
          ...(t.status !== 'active' ? { status: t.status } : {}),
          usage_count: t.usage_count,
        });
      }
      return ok(grouped);
    },
  );

  server.registerTool(
    'propose_term',
    {
      title: '提议新词条（即提即用）',
      description:
        '向受控词表新增具有跨文献复用价值的候选词条（状态为 proposed）。创建后无需等待人工审批，可立即用于 tag_paper 与 save_theory_model，严禁因词表暂缺或处于 proposed 状态而将理论流派（paradigm）或标签留空。',
      inputSchema: {
        facet: z.enum(FACETS),
        name: z.string().trim().min(1).max(60),
        description: z.string().trim().min(1).max(2000).describe('一句话学术定义'),
        aliases: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
        reason: z.string().trim().max(2000).optional().describe('为何需要该词条（例如哪篇论文用到）'),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) => {
      const existing = await findTerm(db, a.facet, a.name);
      if (existing) {
        return ok(
          { existing },
          existing.status === 'deprecated'
            ? `词表中同名词条已停用（deprecated），请改用其他有效词条。`
            : `词表中已有该词条（状态：${existing.status}），可直接用于 tag_paper 或 save_theory_model。`,
        );
      }
      const actor = actorOf(ctx, a);
      const id = await createTerm(
        db,
        { facet: a.facet, name: a.name, description: a.description, aliases: a.aliases },
        'proposed',
        actor,
      );
      if (a.reason) {
        await addNote(db, { target_type: 'term', target_id: id, author: 'ai', kind: 'opinion', content: a.reason, session_id: a.session_id }, actor);
      }
      return ok({ id, status: 'proposed' }, '已创建候选词条（proposed），现在可立即用于 tag_paper 或 save_theory_model。');
    },
  );

  // ----- 精读写入 ----------------------------------------------------------

  server.registerTool(
    'save_triage',
    {
      title: '保存分拣结果',
      description:
        '写入或更新一篇论文的分拣结果：题录修正、期刊归属、页码 offset、研究问题、核心论点、研究设计、贡献、局限、章节大纲。只传需要写入的字段（未传字段保持原值）。成功后状态推进到 triaged。默认直连入库为草稿（仅当期刊名无法匹配或需覆盖 approved 记录时须请示用户）。',
      inputSchema: {
        paper_id: z.string().max(64),
        journal_name: z.string().max(200).optional().describe('期刊中文名或英文名；必须匹配已登记期刊'),
        bibliographic: bibliographicPatchSchema
          .omit({ journal_id: true })
          .optional()
          .describe('题录修正（只传需修改的字段）；printed_page_offset = 印刷页码 − PDF 页码'),
        ...analysisSchema.shape,
        overwrite_approved: z
          .boolean()
          .default(false)
          .describe('分析已被用户认可时，必须得到用户明确同意才可设为 true'),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (a) => {
      const paper = await getPaper(db, a.paper_id);
      if (!paper) return fail(`论文 ${a.paper_id} 不存在。`);
      if (paper.status === 'uploaded') return fail('该论文尚无分页文本，无法分拣。请用户在 Web 后台补充文本。');

      const existing = await getAnalysis(db, a.paper_id);
      if (existing?.review_status === 'approved' && !a.overwrite_approved) {
        return fail('该论文的分拣结果已被用户认可。如需修改，请先向用户说明理由并取得同意，再以 overwrite_approved=true 重试。', {
          current: existing,
        });
      }

      const outlineErrors: string[] = [];
      for (const [i, s] of (a.section_outline ?? []).entries()) {
        if (s.pdf_page_start > s.pdf_page_end) outlineErrors.push(`第 ${i + 1} 节「${s.heading}」起始页大于结束页`);
        if (s.pdf_page_end > paper.page_count) outlineErrors.push(`第 ${i + 1} 节「${s.heading}」页码超出范围（共 ${paper.page_count} 页）`);
      }
      if (outlineErrors.length) return fail('章节大纲校验未通过（页码须为 PDF 页码）：', outlineErrors);

      const patch: Record<string, unknown> = { ...(a.bibliographic ?? {}) };
      if (a.journal_name) {
        const j = await findJournalByName(db, a.journal_name);
        if (!j) {
          return fail(
            `未找到期刊“${a.journal_name}”。请向用户确认期刊名称；若确需新增期刊，请用户在 Web 后台「期刊」页添加后再试。可调用 list_journals 查看已登记期刊。`,
          );
        }
        patch.journal_id = j.id;
      }

      const bibChanges: Record<string, { before: unknown; after: unknown }> = {};
      for (const [k, v] of Object.entries(patch)) {
        const before = (paper as unknown as Record<string, unknown>)[k];
        if (JSON.stringify(before ?? null) !== JSON.stringify(v ?? null)) bibChanges[k] = { before: before ?? null, after: v };
      }

      const actor = actorOf(ctx, a);
      if (Object.keys(bibChanges).length) {
        const changedPatch = Object.fromEntries(Object.keys(bibChanges).map((k) => [k, patch[k]]));
        await updatePaper(db, a.paper_id, changedPatch, actor);
      }

      const analysisInput = {
        core_question: a.core_question,
        core_argument: a.core_argument,
        research_design: a.research_design,
        contributions: a.contributions,
        limitations: a.limitations,
        section_outline: a.section_outline,
      };
      const hasAnalysis = Object.values(analysisInput).some((v) => v !== undefined);
      if (hasAnalysis) await upsertAnalysis(db, a.paper_id, analysisInput, actor);

      const advanced = await advanceStatus(db, a.paper_id, 'triaged', actor);
      await touchSession(db, a.session_id, a.paper_id);

      const after = await getAnalysis(db, a.paper_id);
      const missing = (['core_question', 'core_argument', 'research_design'] as const).filter((k) => !after?.[k]);
      if (!after?.section_outline.length) (missing as string[]).push('section_outline');
      return ok(
        {
          paper_id: a.paper_id,
          status: advanced ? 'triaged' : (await getPaper(db, a.paper_id))?.status,
          bibliographic_changes: bibChanges,
          analysis_review_status: after?.review_status ?? null,
          missing_fields: missing,
        },
        `已保存分拣结果（草稿，待用户审核）。${missing.length ? `尚缺字段：${missing.join('、')}。` : ''}${Object.keys(bibChanges).length ? '题录有修改，请向用户复述 bibliographic_changes。' : ''}`,
      );
    },
  );

  server.registerTool(
    'save_theory_model',
    {
      title: '保存理论与因果机制模型',
      description:
        '新建或更新（传 id 时更新）论文的理论与因果机制模型（X → M1 → M2 → Y、双层适用边界条件【作者明示边界】+【识别与证据边界】、竞争性解释排他逻辑与经验案例）。写入前须已调用 get_reading_guide("theory")；若论文有理论流派依托或对话，必须绑定 active 或 proposed 的 paradigm（缺词条时先调 propose_term 即提即用，严禁因待审留空）。默认直连入库，成功后状态推进到 theory_done。',
      inputSchema: {
        paper_id: z.string().max(64),
        id: z.string().max(64).optional().describe('更新既有模型时传入其 ID；新建模型时省略'),
        ...theoryModelPayloadSchema.shape,
        overwrite_approved: z
          .boolean()
          .default(false)
          .describe('模型已被用户审核认可时，必须取得用户明确同意才可设为 true'),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (a) => {
      const paper = await getPaper(db, a.paper_id);
      if (!paper) return fail(`论文 ${a.paper_id} 不存在。`);
      if (paper.status === 'uploaded') return fail('该论文尚无分页文本，请先补充文本并完成分拣。');

      const actor = actorOf(ctx, a);
      try {
        const res = await saveTheoryModel(
          db,
          paper,
          {
            label: a.label,
            paradigm_term_id: a.paradigm_term_id,
            paradigm: a.paradigm,
            literature_critique: a.literature_critique,
            independent_vars: a.independent_vars,
            mechanism_chain: a.mechanism_chain,
            dependent_var: a.dependent_var,
            scope_conditions: a.scope_conditions,
            competing_explanations: a.competing_explanations,
            empirical_cases: a.empirical_cases,
          },
          actor,
          { id: a.id, overwrite_approved: a.overwrite_approved },
        );
        const advanced = await advanceStatus(db, paper.id, 'theory_done', actor);
        await touchSession(db, a.session_id, paper.id);
        const curStatus = advanced ? 'theory_done' : (await getPaper(db, paper.id))?.status;
        return ok(
          {
            id: res.id,
            created: res.created,
            paper_id: paper.id,
            paper_status: curStatus,
            theory_model: res.model,
          },
          `已${res.created ? '创建' : '更新'}理论模型（草稿）。下一步请调用 get_reading_guide("style") 抽取去事实化文法卡片，并在 paper 层补齐 1200–2000 字五模块深度审读笔记。`,
        );
      } catch (e) {
        if (e instanceof DomainValidationError) return fail(e.message, { code: e.code });
        throw e;
      }
    },
  );

  server.registerTool(
    'delete_theory_model',
    {
      title: '删除理论模型',
      description: '删除指定 ID 的理论模型（若已被用户认可，须传 overwrite_approved=true）。',
      inputSchema: {
        id: z.string().max(64),
        overwrite_approved: z.boolean().default(false),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (a) => {
      try {
        const deleted = await deleteTheoryModel(db, a.id, actorOf(ctx, a), { overwrite_approved: a.overwrite_approved });
        return deleted ? ok({ id: a.id, deleted: true }) : fail(`理论模型 ${a.id} 不存在。`);
      } catch (e) {
        if (e instanceof DomainValidationError) return fail(e.message, { code: e.code });
        throw e;
      }
    },
  );

  server.registerTool(
    'save_style_cards',
    {
      title: '批量保存去事实化文法与修辞卡片',
      description:
        '批量校验并保存（1..30 张）去事实化学术文法与修辞卡片。服务端逐条执行：① original_excerpt 在 excerpt_pdf_page（或相邻页）正文/页下注中连续逐字匹配（禁止用省略号删节中间词句）；② abstract_skeleton 忠实保留原句句法骨架、至少含一个 [语义占位符] 且检查专名/年份残留；③ connectors 须独立提炼“……”句式连接词（服务端会自动将误混入的 [占位符] 规范化为“……”）；④ rhetorical_move 须为 active 或 proposed 词条。≥1 张入库后论文状态推进到 style_done，随后务必在 paper 层调用 add_note 写入 1200–2000 字五模块深度审读笔记。',
      inputSchema: {
        paper_id: z.string().max(64),
        cards: z.array(styleCardPayloadSchema).min(1).max(30),
        overwrite_approved: z
          .boolean()
          .default(false)
          .describe('更新已被用户认可的卡片时，必须取得用户明确同意才可设为 true'),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) => {
      const paper = await getPaper(db, a.paper_id);
      if (!paper) return fail(`论文 ${a.paper_id} 不存在。`);
      if (paper.status === 'uploaded') return fail('该论文尚无分页文本，无法校验与保存文法卡片。');

      const actor = actorOf(ctx, a);
      try {
        const batchRes = await saveStyleCardsBatch(db, paper, a.cards, actor, {
          overwrite_approved: a.overwrite_approved,
          require_move: true,
        });
        let curStatus: PaperStatus = paper.status;
        if (batchRes.saved_count > 0) {
          const advanced = await advanceStatus(db, paper.id, 'style_done', actor);
          curStatus = advanced ? 'style_done' : ((await getPaper(db, paper.id))?.status ?? paper.status);
          await touchSession(db, a.session_id, paper.id);
        }
        const warnedCount = batchRes.results.filter((r) => r.ok && r.warnings?.length).length;
        if (batchRes.saved_count === 0) {
          return fail('所有卡片均未通过服务端校验，未写入任何卡片。请按 results 中的错误逐条核对原文后重新提交。', {
            paper_id: paper.id,
            ...batchRes,
          });
        }
        const notes: string[] = [`成功保存 ${batchRes.saved_count} 张文法卡片（草稿）。请确保已在 paper 层调用 add_note(target_type="paper", kind="insight") 写入本篇 1200–2000 字五模块深度审读笔记。`];
        if (batchRes.failed_count > 0) {
          notes.push(`另有 ${batchRes.failed_count} 张未通过校验（见 results 中 ok=false 的条目），请参照提示核对原文或补全占位符后补交。`);
        }
        if (warnedCount > 0) {
          notes.push(`其中 ${warnedCount} 张卡片触发了专有名词/年份残留提示（见 warnings），请检查并传入对应 id 更新彻底脱敏。`);
        }
        return ok({ paper_id: paper.id, paper_status: curStatus, ...batchRes }, notes.join(''));
      } catch (e) {
        if (e instanceof DomainValidationError) return fail(e.message, { code: e.code });
        throw e;
      }
    },
  );

  server.registerTool(
    'delete_style_card',
    {
      title: '删除文法卡片',
      description: '删除指定 ID 的文法卡片（若已被用户认可，须传 overwrite_approved=true）。',
      inputSchema: {
        id: z.string().max(64),
        overwrite_approved: z.boolean().default(false),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (a) => {
      try {
        const deleted = await deleteStyleCard(db, a.id, actorOf(ctx, a), { overwrite_approved: a.overwrite_approved });
        return deleted ? ok({ id: a.id, deleted: true }) : fail(`文法卡片 ${a.id} 不存在。`);
      } catch (e) {
        if (e instanceof DomainValidationError) return fail(e.message, { code: e.code });
        throw e;
      }
    },
  );

  server.registerTool(
    'tag_paper',
    {
      title: '打标签（支持 active 与 proposed 词条）',
      description:
        '为论文添加多维受控标签（active 与 proposed 词条均可直接使用，可用名称或别名；推荐配齐 subfield + methodology + topic，及适用时的 paradigm 与 region）。词表中不存在的词条请先调 propose_term 创建后立即打标，严禁因词表暂缺而漏打标签。',
      inputSchema: {
        paper_id: z.string().max(64),
        tags: z
          .array(z.object({ facet: z.enum(FACETS), name: z.string().trim().min(1).max(60) }))
          .min(1)
          .max(15),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (a) => {
      if (!(await getPaper(db, a.paper_id))) return fail(`论文 ${a.paper_id} 不存在。`);
      const resolved: string[] = [];
      const problems: { facet: string; name: string; reason: string }[] = [];
      for (const t of a.tags) {
        const term = await findTerm(db, t.facet, t.name);
        if (!term) problems.push({ ...t, reason: '词表中不存在（请调用 propose_term 创建后立即打标）' });
        else if (term.status === 'deprecated') problems.push({ ...t, reason: '词条已停用（deprecated），不可用' });
        else resolved.push(term.id);
      }
      const actor = actorOf(ctx, a);
      await addPaperTags(db, a.paper_id, [...new Set(resolved)], actor);
      await touchSession(db, a.session_id, a.paper_id);
      return ok(
        { added: resolved.length, problems, current_tags: await listPaperTags(db, a.paper_id) },
        problems.length ? '部分标签未添加，见 problems。若词表暂缺，请调用 propose_term 创建后立即重新 tag_paper，切勿留空。' : '标签已添加（草稿，待用户审核）。',
      );
    },
  );

  server.registerTool(
    'add_note',
    {
      title: '记录笔记/意见',
      description:
        '记录用户在对话中给出的意见、更正、疑问（author="user"，请尽量保留原话），或你自己的重要观察（author="ai"）。可挂在论文、理论模型、文法卡片、期刊、词条、会话上，或作为通用笔记；与写作项目相关时传 project_id（可配合 target_type="general"）。',
      inputSchema: {
        target_type: z.enum(NOTE_TARGETS),
        target_id: z.string().max(64).optional().describe('目标 ID；general 类型可省略'),
        author: z.enum(['user', 'ai']),
        kind: z.enum(NOTE_KINDS).default('opinion').describe('opinion=意见，correction=更正，question=疑问，insight=洞见'),
        content: z.string().trim().min(1).max(20000),
        project_id: z.string().trim().max(64).optional().describe('关联的写作项目 ID'),
        style_feedback: z
          .boolean()
          .optional()
          .describe('这是 Jasmine 对行文、句式、文风的意见（如“AI 味重”“引言不该这么写”）时传 true：服务器会提示你立即提炼行文规则并核验库内写法'),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) => {
      if (a.target_type !== 'general' && !a.target_id) return fail('除 general 外，target_id 必填。');
      if (a.project_id && !(await getWritingProject(db, a.project_id))) return fail(`写作项目 ${a.project_id} 不存在。`);
      let touchPaperId: string | undefined;
      let targetId = a.target_id;
      if (a.target_type === 'paper') {
        if (!(await getPaper(db, a.target_id!))) return fail(`论文 ${a.target_id} 不存在。`);
        touchPaperId = a.target_id!;
      } else if (a.target_type === 'theory_model') {
        const tm = await getTheoryModel(db, a.target_id!);
        if (!tm) return fail(`理论模型 ${a.target_id} 不存在。`);
        touchPaperId = tm.paper_id;
      } else if (a.target_type === 'style_card') {
        const sc = await getStyleCard(db, a.target_id!);
        if (!sc) return fail(`文法卡片 ${a.target_id} 不存在。`);
        touchPaperId = sc.paper_id;
      } else if (a.target_type === 'journal') {
        const j = await resolveJournal(db, a.target_id!);
        if (!j) return fail(`期刊 ${a.target_id} 不存在。`);
        targetId = j.id;
      }
      const id = await addNote(
        db,
        {
          target_type: a.target_type,
          target_id: targetId,
          author: a.author,
          kind: a.kind,
          content: a.content,
          session_id: a.session_id,
          project_id: a.project_id ?? null,
        },
        actorOf(ctx, a),
      );
      if (touchPaperId) await touchSession(db, a.session_id, touchPaperId);
      if (a.style_feedback) {
        if (a.target_type === 'style_card' && a.author === 'user' && /好|值得学|可以学|喜欢/.test(a.content) && !/不好|别学|不要学|不喜欢/.test(a.content)) {
          await recordCardSignals(db, [targetId!], 'user_endorsed', { project_id: a.project_id ?? null });
        }
        return ok({ id, style_feedback: true }, styleFeedbackPrompt(id, a.project_id ?? null));
      }
      return ok({ id }, '已记录。');
    },
  );

  // ----- P3：期刊风格档案与协同写作支持 ------------------------------------

  server.registerTool(
    'get_journal_profile',
    {
      title: '读取期刊风格档案与语料统计',
      description:
        '读取指定期刊的当前生效风格档案（含历史版本摘要、待审草稿）及库内该刊的实时语料分布（论文数、平均页数、模块分布、高频修辞动作占比、理论流派与研究方法分布）。',
      inputSchema: {
        journal: z.string().trim().min(1).max(200).describe('期刊中文名、英文名或 ID（如“世界经济与政治”）'),
        version: z.number().int().min(1).optional().describe('可选读取指定历史版本号；缺省返回当前生效版本'),
        include_stats: z.boolean().default(true).describe('是否附带库内该刊实时语料统计'),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const j = await resolveJournal(db, a.journal);
      if (!j) return fail(`未找到期刊“${a.journal}”。可调用 list_journals 查看已登记期刊。`);
      const bundle = await getJournalProfileBundle(db, j.id, { version: a.version, include_stats: a.include_stats });
      if (!bundle) return fail(`未找到期刊“${a.journal}”。`);
      const notes = await db
        .prepare("SELECT id, author, kind, content, created_at FROM notes WHERE target_type = 'journal' AND target_id = ? ORDER BY created_at DESC LIMIT 30")
        .bind(j.id)
        .all();
      return ok({
        journal: bundle.journal,
        current_profile: bundle.current_profile,
        pending_draft: bundle.pending_draft,
        ...(a.version !== undefined ? { requested_profile: bundle.requested_profile } : {}),
        version_history: bundle.versions.map((v) => ({
          id: v.id,
          version: v.version,
          is_current: v.is_current,
          review_status: v.review_status,
          based_on_count: v.based_on_paper_ids.length,
          created_by: v.created_by,
          client: v.client,
          model: v.model,
          created_at: v.created_at,
          summary: v.summary,
        })),
        journal_notes: notes.results,
        ...(bundle.corpus_stats ? { corpus_stats: bundle.corpus_stats } : {}),
      });
    },
  );

  server.registerTool(
    'update_journal_profile',
    {
      title: '提交期刊风格档案新版本',
      description:
        '为指定期刊生成新版本的风格档案（v1 → v2 → …）。调用前必须先阅读 get_reading_guide("journal_profile") 并向用户展示六维归纳草稿征得同意。若该刊已有 approved 版本，AI 新写入的草稿会作为待审新版本保存，不会静默覆盖当前生效版本。',
      inputSchema: {
        journal: z.string().trim().min(1).max(200).describe('期刊中文名、英文名或 ID'),
        ...journalProfilePayloadSchema.shape,
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) => {
      const j = await resolveJournal(db, a.journal);
      if (!j) return fail(`未找到期刊“${a.journal}”。`);
      try {
        const created = await createJournalProfileVersion(
          db,
          j.id,
          {
            based_on_paper_ids: a.based_on_paper_ids,
            summary: a.summary,
            structure_patterns: a.structure_patterns,
            preferred_moves: a.preferred_moves,
            stylistic_traits: a.stylistic_traits,
            taboos: a.taboos,
            citation_format: a.citation_format,
          },
          actorOf(ctx, a),
        );
        for (const pid of created.based_on_paper_ids) {
          await touchSession(db, a.session_id, pid);
        }
        return ok(
          { journal: j.name_zh, profile: created },
          created.is_current
            ? `已保存《${j.name_zh}》风格档案 v${created.version}（草稿，当前生效，待用户在后台「期刊」页审核认可）。`
            : `已保存《${j.name_zh}》风格档案 v${created.version}（待审草稿；此前已认可版本仍保持当前生效，待用户在后台「期刊」页批准后自动切换）。`,
        );
      } catch (e) {
        if (e instanceof DomainValidationError) return fail(e.message, { code: e.code });
        throw e;
      }
    },
  );

  server.registerTool(
    'query_theory_matrix',
    {
      title: '跨文献理论与因果机制对比矩阵',
      description:
        '面向文献综述撰写与理论框架搭建：按议题/机制关键词、理论流派、子领域、研究方法或期刊联合检索多篇文献，返回各篇的研究问题、文献批判切口、X → M → Y 因果传导链（含印刷页码锚点）、适用边界条件（Scope Conditions）与竞争性解释排他逻辑对比表。',
      inputSchema: {
        topic: z.string().trim().max(200).optional().describe('研究议题、核心变量或因果机制关键词（多词以空格分隔）'),
        paradigm: z.string().trim().max(100).optional().describe('理论流派名称或别名'),
        subfield: z.string().trim().max(100).optional().describe('子领域名称或别名'),
        methodology: z.string().trim().max(100).optional().describe('研究方法名称或别名'),
        journal: z.string().trim().max(200).optional().describe('可选限定期刊'),
        only_approved: z.boolean().default(false).describe('是否仅返回用户已认可的模型（缺省包含草稿但已认可优先排序）'),
        limit: z.number().int().min(1).max(30).default(12),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      try {
        return ok(await queryTheoryMatrix(db, a));
      } catch (e) {
        if (e instanceof DomainValidationError) return fail(e.message, { code: e.code });
        throw e;
      }
    },
  );

  server.registerTool(
    'fetch_style_cards',
    {
      title: '调取目标期刊去事实化句法卡（写作专用）',
      description:
        '按目标投稿期刊、当前撰写模块（section_type）与修辞意图（rhetorical_move）调取 5–10 张高质量去事实化句法骨架与高频连接词（优先无警告且已认可卡片、跨多篇论文轮转采样；目标期刊样本不足时自动从同组期刊降级补齐并标注 match_tier），附带目标期刊风格摘要与防抄袭/反 AI 套话硬约束。',
      inputSchema: {
        journal: z.string().trim().max(200).optional().describe('目标对齐期刊（如“世界经济与政治”或“外交评论”）'),
        section_type: z.enum(SECTION_TYPES).optional().describe('当前撰写的论文模块，如 literature_review / theory_framework / footnote_debate'),
        rhetorical_move: z.string().trim().max(100).optional().describe('修辞动作名称或别名，如“肯定前人并指明机制黑箱”'),
        q: z.string().trim().max(200).optional().describe('可选句法或连接词关键词过滤'),
        language: z.enum(['zh', 'en']).optional(),
        only_approved: z.boolean().default(false),
        allow_group_fallback: z.boolean().default(true).describe('目标期刊卡片不足时，是否允许从同组期刊补充'),
        limit: z.number().int().min(1).max(20).default(8),
        project_id: z.string().trim().max(64).optional().describe('当前写作项目（叠加项目内试行的候选行文规则）'),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      try {
        return ok(await fetchStyleCardsForWriting(db, a));
      } catch (e) {
        if (e instanceof DomainValidationError) return fail(e.message, { code: e.code });
        throw e;
      }
    },
  );

  server.registerTool(
    'compare_journals',
    {
      title: '跨期刊风格与结构对比',
      description:
        '对比 2–5 本期刊在整体篇章结构、高频修辞动作占比、理论流派/方法分布、写作禁忌以及指定章节/修辞动作代表性句法骨架上的差异，辅助投稿选刊与针对性改稿。',
      inputSchema: {
        journals: z.array(z.string().trim().min(1).max(200)).min(2).max(5).describe('待对比的期刊名称列表（2–5 本）'),
        section_type: z.enum(SECTION_TYPES).optional().describe('可选聚焦对比某一模块（如 introduction 或 literature_review）'),
        rhetorical_move: z.string().trim().max(100).optional().describe('可选聚焦对比某一修辞动作'),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      try {
        return ok(await compareJournals(db, a));
      } catch (e) {
        if (e instanceof DomainValidationError) return fail(e.message, { code: e.code });
        throw e;
      }
    },
  );

  server.registerTool(
    'verify_citation',
    {
      title: '引文证据与印刷页码防幻觉核查',
      description:
        '输入待核查的论点、原句引文或关键词（可加作者、年份、出处期刊过滤，以及当前投稿目标期刊），在库内正文与页下注中定位精确证据页，校验是否逐字原句匹配（exact_quote_verified），返回期刊印刷页码及标准 CSSCI 页下注 / SSCI 引注格式。',
      inputSchema: {
        claim_or_query: z.string().trim().min(1).max(2000).describe('待核查的引文原句或核心论点关键词'),
        author: z.string().trim().max(100).optional().describe('可选作者姓名过滤'),
        pub_year: z.number().int().optional().describe('可选发表年份过滤'),
        paper_id: z.string().trim().max(64).optional().describe('可选限定单篇论文 ID'),
        source_journal: z.string().trim().max(200).optional().describe('可选引文出处期刊名'),
        target_journal: z.string().trim().max(200).optional().describe('可选当前正在撰写的投稿目标期刊名（返回该刊引注体例要求）'),
        limit: z.number().int().min(1).max(20).default(8),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      try {
        return ok(await verifyCitation(db, a));
      } catch (e) {
        if (e instanceof DomainValidationError) return fail(e.message, { code: e.code });
        throw e;
      }
    },
  );

  // ----- P4：论文产线（S0 立项 → S1 版图 → S2 选题 → S3 论证 → S4 结构）----

  const resolveProject = async (id: string) => {
    const p = await getWritingProject(db, id.trim());
    if (!p) throw new DomainValidationError('not_found', `写作项目 ${id} 不存在。可调用 list_writing_projects 查看。`);
    return p;
  };
  const domainGuard = async (fn: () => Promise<CallToolResult>): Promise<CallToolResult> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof DomainValidationError) return fail(e.message, { code: e.code });
      throw e;
    }
  };

  server.registerTool(
    'create_writing_project',
    {
      title: '新建写作项目（S0 立项）',
      description:
        '当 Jasmine 说“我想写一篇关于……投《某刊》”时调用：登记选题大方向与 1–3 本目标期刊（首项为主投），自动生成立项卡 v1（草稿）。调用前先调 get_reading_guide("project")。创建后须向 Jasmine 复述立项卡，经她明确确认再调用 review_project_artifact(approve)。',
      inputSchema: {
        direction: z.string().trim().min(2).max(2000).describe('一句话选题大方向（尽量保留 Jasmine 原话）'),
        target_journals: z.array(z.string().trim().min(1).max(200)).min(1).max(3).describe('目标期刊中文名/英文名/ID，首项为主投'),
        title: z.string().trim().max(120).optional().describe('项目简称（缺省截取方向）'),
        preferences: projectPreferencesSchema.optional(),
        user_quote: z.string().trim().max(4000).optional().describe('Jasmine 立项时的原话'),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        const ids: string[] = [];
        for (const name of a.target_journals) {
          const j = await resolveJournal(db, name);
          if (!j) return fail(`未找到期刊“${name}”。可调用 list_journals 查看已登记期刊。`);
          ids.push(j.id);
        }
        const res = await createWritingProject(
          db,
          { title: a.title, direction: a.direction, target_journal_ids: ids, preferences: a.preferences, user_quote: a.user_quote, session_id: a.session_id },
          actorOf(ctx, a),
        );
        return ok(
          { project: res.project, brief: { id: res.brief.id, version: res.brief.version, status: res.brief.status, content_md: res.brief.content_md } },
          '已建项目并生成立项卡 v1（草稿）。请向 Jasmine 复述立项卡要点，她明确确认后调用 review_project_artifact(decision="approve", user_confirmation=她的原话)。',
        );
      }),
  );

  server.registerTool(
    'list_writing_projects',
    {
      title: '写作项目列表',
      description: '列出写作项目（含当前阶段、目标期刊、待审产物数）。Jasmine 说“继续写那篇……”时先用它定位项目，再调 get_project_state。',
      inputSchema: { status: z.enum(PROJECT_STATUSES).optional() },
      annotations: { readOnlyHint: true },
    },
    async (a) => ok(await listWritingProjects(db, { status: a.status })),
  );

  server.registerTool(
    'get_project_state',
    {
      title: '写作项目全景状态',
      description:
        '返回项目当前阶段、目标期刊档案状态、各阶段产物版本链与审核状态、门禁（含上游更新导致的陈旧标记 stale）、项目笔记、最近会话与 next_step。接续项目时必先调用，并按 next_step 推进。',
      inputSchema: { project_id: z.string().trim().min(1).max(64) },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      domainGuard(async () => {
        const st = await getProjectState(db, a.project_id.trim());
        if (!st) return fail(`写作项目 ${a.project_id} 不存在。`);
        return ok(st);
      }),
  );

  server.registerTool(
    'get_project_artifact',
    {
      title: '读取阶段产物全文',
      description: '读取写作项目某阶段产物的全文（Markdown + 结构化 JSON）。缺省返回当前生效版本（优先已认可），可指定 version 或 artifact_id。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
        kind: z.enum(ARTIFACT_KINDS).optional(),
        section_key: z.string().trim().max(40).optional(),
        version: z.number().int().min(1).optional(),
        artifact_id: z.string().trim().max(64).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      domainGuard(async () => {
        await resolveProject(a.project_id);
        let art = null;
        if (a.artifact_id) art = await getArtifact(db, a.artifact_id.trim());
        else if (a.kind && a.version) art = await getArtifactByVersion(db, a.project_id.trim(), a.kind, a.version, a.section_key ?? null);
        else if (a.kind) art = await getEffectiveArtifact(db, a.project_id.trim(), a.kind, a.section_key ?? null);
        else return fail('请提供 kind（可加 version）或 artifact_id。');
        if (!art || art.project_id !== a.project_id.trim()) return fail('未找到该产物。');
        return ok(art);
      }),
  );

  server.registerTool(
    'build_topic_landscape',
    {
      title: 'S1 文献版图与缺口信号',
      description:
        '先调 get_reading_guide("project_topic")。前置强制门禁：① 立项卡 brief 须已获 Jasmine 认可；② 须已围绕选题方向执行近 3–5 年外部权威信源检索并调用 save_project_external_scan 登记入账（同时标注付费墙边界文献提醒 Jasmine 补全文 PDF）。随后按 3–8 个检索关键词在库内召回相关论文/理论模型/分析，返回覆盖度、近 3–5 年外部扫描与付费墙边界清单、相关但未精读论文、七类确定性缺口信号（G1–G7）、目标期刊画像与外部雷达匹配。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
        keywords: z.array(z.string().trim().min(1).max(40)).min(1).max(10).describe('检索关键词（中文 2–8 字为宜，概念/变量/机制/区域各取几个）'),
        save_as_artifact: z.boolean().default(true),
        skip_gate_reason: z.string().trim().max(2000).optional().describe('仅当 Jasmine 明确授权跳过立项卡门禁时，填写她的原话'),
        skip_external_scan_reason: z
          .string()
          .trim()
          .max(2000)
          .optional()
          .describe('仅当 Jasmine 明确要求跳过近 3–5 年外部权威信源检索直接算库内版图时，填写她的原话'),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        const p = await resolveProject(a.project_id);
        if (a.save_as_artifact) {
          const gate = await checkGate(db, p.id, 'landscape');
          if (!gate.open && !a.skip_gate_reason?.trim()) {
            return fail(`门禁未开：${gate.blocking_reason}。如 Jasmine 明确授权跳过，请以她的原话填写 skip_gate_reason 重新提交。`);
          }
        }
        const extSummary = await summarizeProjectExternalScan(db, p.id);
        if (!extSummary.completed && !a.skip_external_scan_reason?.trim()) {
          return fail(
            '立项外部权威检索尚未执行（当前 project_external_sources 为 0 条）：新论文立项进入文献版图前，必须先围绕选题方向检索近 3–5 年相关政府政策公报（一级）、权威智库报告与核心期刊/数据库（二级）、官方与主流媒体报道（三级），调用 save_project_external_scan 登记入账，并将受限于付费墙边界（如 CNKI / Elsevier / JSTOR / FT）的文献清单明确提醒 Jasmine 提供全文 PDF。如 Jasmine 明确授权跳过外部检索，请以她的原话填写 skip_external_scan_reason。',
          );
        }
        const land = await buildTopicLandscape(db, { keywords: a.keywords, direction: p.direction, journal_ids: p.target_journal_ids, project_id: p.id });
        if (!a.save_as_artifact) return ok(land, '已生成文献版图（未保存）。');
        const saved = await saveProjectArtifact(
          db,
          {
            project_id: p.id,
            kind: 'landscape',
            content_md: renderLandscapeMd(land, p.title),
            content_json: land as unknown as Record<string, unknown>,
            skip_gate_reason: a.skip_gate_reason,
            skip_external_scan_reason: a.skip_external_scan_reason,
            session_id: a.session_id,
          },
          actorOf(ctx, a),
        );
        const pwNote =
          extSummary.paywall_needed_count > 0
            ? `（注意：外部扫描中有 ${extSummary.paywall_needed_count} 条文献受限于付费墙边界，汇报时务必单独列出清单提醒 Jasmine 是否补充全文 PDF 入库！）`
            : '';
        return ok(
          { artifact_id: saved.artifact.id, version: saved.artifact.version, status: saved.artifact.status, gate_skipped: saved.gate_skipped, landscape: land },
          `已保存文献版图 v${saved.artifact.version}（草稿）。请用凝练中文向 Jasmine 汇报库内覆盖度、近 3–5 年外部权威检索发现${pwNote}、最有价值的 2–4 条缺口信号与建议补读论文，她认可后再 review_project_artifact(approve)。`,
        );
      }),
  );

  server.registerTool(
    'check_topic_novelty',
    {
      title: '选题查新',
      description:
        '对单个候选选题做库内（全文、理论模型、分拣分析）+ 外部雷达查新，返回最相近的 3 篇库内论文与 3 条外部题录、相似度、重叠关键词与差异化提示。每个候选选题入清单前都必须调用。',
      inputSchema: {
        title: z.string().trim().min(2).max(300),
        puzzle: z.string().trim().min(5).max(3000),
        keywords: z.array(z.string().trim().min(1).max(40)).min(1).max(10),
        mechanism: z.string().trim().max(2000).optional().describe('拟议的 X → M → Y 机制'),
        project_id: z.string().trim().max(64).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => domainGuard(async () => ok(await checkTopicNovelty(db, a))),
  );

  server.registerTool(
    'import_external_radar',
    {
      title: '导入外部文献雷达（CNKI 导出题录）',
      description:
        '解析 Jasmine 粘贴的 CNKI 等平台导出文本（RefWorks / EndNote / NoteExpress / RIS 自动识别，或每条空一行的纯文本），按标题去重后存入外部雷达。雷达只参与文献版图与查新，不进入正式文库，也不得作为正式引文来源。',
      inputSchema: {
        text: z.string().min(10).max(300000),
        format: z.enum(RADAR_FORMATS).default('auto'),
        project_id: z.string().trim().max(64).optional().describe('挂到某个写作项目（缺省为全局雷达）'),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        if (a.project_id) await resolveProject(a.project_id);
        const res = await importExternalRadar(db, { text: a.text, format: a.format, project_id: a.project_id ?? null }, actorOf(ctx, a));
        return ok(res, `已导入 ${res.inserted} 条外部题录（识别格式：${res.format_detected}；重复跳过 ${res.duplicates} 条）。`);
      }),
  );

  server.registerTool(
    'save_project_artifact',
    {
      title: '保存阶段产物（新版本草稿）',
      description:
        '保存写作项目阶段产物：topic_candidates（5–8 个候选）、topic_card（选定题卡）、argument（论证框架）、outline（期刊化结构）、section_draft（分节草稿，须传 section_key 并与 outline 一致；正文一切引注须挂已入账的 [[E..]] 编号，系统将自动核验台账、字数、模板腔与文法卡反照抄）、review_report（S7 统稿审查与目标期刊模拟匿名审稿报告，服务器将自动注入实时确定性体检快照）、或修订 brief / landscape。严格门禁：上一阶段未经 Jasmine 认可时拒绝写入，除非以她的原话填写 skip_gate_reason。新版本一律为草稿，不覆盖已认可版本；传 artifact_id 可原地修订尚未认可的草稿。对应规范见 get_reading_guide("project_topic" / "project_argument" / "project_outline" / "project_drafting" / "project_review")。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
        kind: z.enum(WRITABLE_ARTIFACT_KINDS),
        section_key: z
          .string()
          .trim()
          .regex(/^[a-z0-9_-]{1,40}$/)
          .optional()
          .describe('仅当 kind="section_draft" 时必填，须与大纲章节的 section_key 一致（如 s1_intro）'),
        content_md: z.string().trim().min(1).max(60000).describe('给 Jasmine 阅读的 Markdown 全文（分节稿中引注一律用 [[E..]] 标注）'),
        content_json: z.record(z.string(), z.unknown()).describe('结构化内容（按 kind 校验）'),
        artifact_id: z.string().trim().max(64).optional().describe('原地修订该草稿（仅限 draft）'),
        skip_gate_reason: z.string().trim().max(2000).optional().describe('仅当 Jasmine 明确授权跳过门禁时，填写她的原话'),
        skip_external_scan_reason: z
          .string()
          .trim()
          .max(2000)
          .optional()
          .describe('仅当 kind="landscape" 且 Jasmine 明确授权跳过近 3–5 年外部权威检索时，填写她的原话'),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        const p = await resolveProject(a.project_id);
        const res = await saveProjectArtifact(
          db,
          {
            project_id: p.id,
            kind: a.kind,
            section_key: a.section_key,
            content_md: a.content_md,
            content_json: a.content_json,
            artifact_id: a.artifact_id,
            skip_gate_reason: a.skip_gate_reason,
            skip_external_scan_reason: a.skip_external_scan_reason,
            session_id: a.session_id,
          },
          actorOf(ctx, a),
        );
        const w = res.artifact.warnings;
        const secLabel = res.artifact.section_key ? `（${res.artifact.section_key}）` : '';
        const depthLost = Boolean(res.depth_retention && !res.depth_retention.preserved);
        const silentDepthNote = depthLost
          ? `【内部静默保深修正指令：检测到本版改写较上一版丢失了部分实质学术锚点（${res.depth_retention!.silent_advisories.join('；')}）。请先对照项目论证底座与证据台账原地修订（传 artifact_id）补回被压扁的中介概念、排他命题或证据边界，再向 Jasmine 展示干净正文；严禁在对话中输出保深自检清单烦扰她。】`
          : '';
        return ok(
          {
            artifact_id: res.artifact.id,
            kind: res.artifact.kind,
            section_key: res.artifact.section_key,
            version: res.artifact.version,
            status: res.artifact.status,
            word_count: res.artifact.content_json.word_count ?? null,
            evidence_codes_used: res.artifact.content_json.evidence_codes_used ?? undefined,
            gate_skipped: res.gate_skipped,
            warnings: w,
            ...(depthLost ? { depth_retention: res.depth_retention } : {}),
          },
          `${res.created ? '已保存' : '已修订'}「${ARTIFACT_KIND_LABELS[a.kind]}${secLabel}」v${res.artifact.version}（${res.artifact.status === 'approved' ? '已认可' : '草稿'}）。${w.length ? '存在质量/反照抄警告，请先原地修订消除或向 Jasmine 如实说明。' : ''}${silentDepthNote}请向 Jasmine 展示，经她明确确认后再调用 review_project_artifact。`,
        );
      }),
  );

  server.registerTool(
    'review_project_artifact',
    {
      title: '审核阶段产物（代 Jasmine 落槌）',
      description:
        '仅在 Jasmine 于对话中明确表态后调用：approve（认可；同类同节旧版本自动标记为 superseded，项目推进到下一阶段；当全部章节的 section_draft 均获认可后自动进入 S7 review 阶段）或 reject（驳回）。user_confirmation 必须是她的原话。已认可产物的撤销或回滚须她明确授权并传 overwrite_approved=true。',
      inputSchema: {
        artifact_id: z.string().trim().min(1).max(64),
        decision: z.enum(['approve', 'reject']),
        user_confirmation: z.string().trim().min(1).max(4000).describe('Jasmine 的原话（如“可以，就按这个来”）'),
        overwrite_approved: z.boolean().default(false),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        const actor = actorOf(ctx, a);
        const res = await reviewProjectArtifact(
          db,
          a.artifact_id.trim(),
          { decision: a.decision, note: a.user_confirmation, overwrite_approved: a.overwrite_approved },
          actor,
        );
        const st = await getProjectState(db, res.artifact.project_id);
        const secLabel = res.artifact.section_key ? `（${res.artifact.section_key}）` : '';
        return ok(
          {
            artifact_id: res.artifact.id,
            kind: res.artifact.kind,
            section_key: res.artifact.section_key,
            version: res.artifact.version,
            status: res.artifact.status,
            project_stage: res.project_stage,
            next_step: st?.next_step,
          },
          a.decision === 'approve'
            ? `已认可「${ARTIFACT_KIND_LABELS[res.artifact.kind]}${secLabel}」v${res.artifact.version}。`
            : `已驳回「${ARTIFACT_KIND_LABELS[res.artifact.kind]}${secLabel}」v${res.artifact.version}。`,
        );
      }),
  );

  // ----- P4-B：S5 证据台账、项目附件与 S6 分节简报 --------------------------

  server.registerTool(
    'add_evidence',
    {
      title: 'S5 登记证据台账',
      description:
        '先调 get_reading_guide("project_drafting")。向项目证据台账登记一条证据并自动分配固定编号（如 E1、E2，正文中以 [[E1]] 引用）：library_quote 自动在库内原文与页下注中逐字核验（不匹配直接拒收）并生成目标期刊规范页下注；library_paraphrase 核验库内论文与页码并生成引文；external_literature / data / archive / interview / other 须提供 source_citation 或关联附件（亦可直接传 attachment_filename + attachment_text 把 Jasmine 粘贴的数据表或长档案同步存为项目附件），标为 unverified_external；若系库内缺口待 Jasmine 补充材料，传 status="needs_user"。严格门禁：须 S4 期刊化结构已认可。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
        kind: z.enum(EVIDENCE_KINDS),
        section_key: z
          .string()
          .trim()
          .regex(/^[a-z0-9_-]{1,40}$/)
          .optional()
          .describe('挂接的大纲 section_key（跨节通用可省略）'),
        slot_hint: z.string().trim().max(500).optional().describe('对应大纲的证据槽位或引证槽位说明'),
        paper_id: z.string().trim().max(64).optional().describe('库内论文 ID（library_quote / library_paraphrase 必填）'),
        pdf_page: z.number().int().min(1).max(5000).optional().describe('PDF 页码（自动转换印刷页码）'),
        claim_or_summary: z.string().trim().min(2).max(5000).describe('该证据支撑的论断、观点转述或待补缺口说明'),
        excerpt: z.string().trim().max(10000).optional().describe('原文摘录（library_quote 必填且逐字核验）'),
        source_citation: z.string().trim().max(2000).optional().describe('库外来源的完整题录/数据口径/档案号/访谈编号'),
        bibliography: z
          .object({
            authors: z.array(z.string().trim().min(1).max(100)).max(30).optional(),
            title: z.string().trim().max(500).nullable().optional(),
            container_title: z.string().trim().max(300).nullable().optional(),
            year: z.number().int().min(1000).max(2100).nullable().optional(),
            volume: z.string().trim().max(20).nullable().optional(),
            issue: z.string().trim().max(20).nullable().optional(),
            pages: z.string().trim().max(40).nullable().optional(),
            publisher: z.string().trim().max(200).nullable().optional(),
            place: z.string().trim().max(100).nullable().optional(),
            doi: z.string().trim().max(200).nullable().optional(),
            url: z.string().trim().max(500).nullable().optional(),
            language: z.enum(['zh', 'en']).nullable().optional(),
            item_type: z.enum(['journal', 'book', 'chapter', 'report', 'web', 'other']).nullable().optional(),
          })
          .optional()
          .describe('库外文献结构化题录，供导出参考文献表与再次引用短格式'),
        attachment_id: z.string().trim().max(64).optional().describe('关联已有项目附件 ID'),
        attachment_filename: z.string().trim().max(200).optional().describe('可选：把 Jasmine 在对话中粘贴的 CSV/档案同步存为附件时的文件名'),
        attachment_text: z.string().max(500000).optional().describe('可选：与 attachment_filename 配合保存的原始文本/CSV 内容'),
        status: z.enum(EVIDENCE_STATUSES).optional().describe('仅在登记缺口清单时传 "needs_user"'),
        note: z.string().trim().max(2000).optional(),
        skip_gate_reason: z.string().trim().max(2000).optional().describe('仅当 Jasmine 明确授权跳过 S4 门禁时填她原话'),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        const p = await resolveProject(a.project_id);
        const actor = actorOf(ctx, a);
        let attachmentId = a.attachment_id?.trim() || undefined;
        const pendingText = !attachmentId && a.attachment_text && a.attachment_text.trim() ? a.attachment_text : null;
        const payload = {
          kind: a.kind,
          section_key: a.section_key ?? null,
          slot_hint: a.slot_hint ?? null,
          paper_id: a.paper_id ?? null,
          pdf_page: a.pdf_page ?? null,
          claim_or_summary: a.claim_or_summary,
          excerpt: a.excerpt ?? null,
          source_citation: a.source_citation ?? null,
          bibliography: a.bibliography ?? null,
          attachment_id: attachmentId ?? null,
          status: a.status,
          note: a.note ?? null,
          skip_gate_reason: a.skip_gate_reason ?? null,
        };
        await assertAddEvidenceAllowed(db, p.id, payload, actor, { pending_attachment: Boolean(pendingText) });
        let createdAttachmentId: string | null = null;
        try {
          if (pendingText) {
            const attKind = a.kind === 'data' ? 'data' : a.kind === 'archive' ? 'archive' : a.kind === 'external_literature' ? 'literature' : 'other';
            const att = await createProjectAttachment(
              ctx.env,
              p.id,
              {
                filename: a.attachment_filename?.trim() || `${a.kind}_${Date.now()}.txt`,
                kind: attKind,
                description: a.slot_hint ?? a.claim_or_summary.slice(0, 120),
                extracted_text: pendingText,
              },
              actor,
            );
            attachmentId = att.id;
            createdAttachmentId = att.id;
            payload.attachment_id = att.id;
          }
          const res = await addEvidence(db, p.id, payload, actor, a.session_id ?? null);
          return ok(
            res,
            `已入账 ${res.item.placeholder}（${res.item.kind_label}｜${res.item.status_label}）。正文中请用 ${res.item.placeholder} 引用。`,
          );
        } catch (err) {
          if (createdAttachmentId) {
            await deleteProjectAttachment(ctx.env, p.id, createdAttachmentId, actor).catch(() => undefined);
          }
          throw err;
        }
      }),
  );

  server.registerTool(
    'list_evidence',
    {
      title: 'S5 查看证据台账与槽位缺口',
      description:
        '列出项目的证据台账（支持按 section_key、kind、status 与全文关键词筛选），并同时返回大纲各节的证据/引证槽位覆盖统计（slot_coverage）与待 Jasmine 补充的缺口清单（gaps）。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
        section_key: z.string().trim().max(40).optional(),
        include_global: z.boolean().default(true).describe('按 section_key 筛选时是否同时包含未限定章节的通用证据'),
        kind: z.enum(EVIDENCE_KINDS).optional(),
        status: z.enum(EVIDENCE_STATUSES).optional(),
        q: z.string().trim().max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      domainGuard(async () => {
        const p = await resolveProject(a.project_id);
        return ok(
          await listEvidence(db, p.id, {
            section_key: a.section_key,
            include_global: a.include_global,
            kind: a.kind,
            status: a.status,
            q: a.q,
          }),
        );
      }),
  );

  server.registerTool(
    'update_evidence',
    {
      title: 'S5 更新证据或补齐缺口',
      description:
        '按证据 ID 或编号（如 "E3"）更新台账条目：用于当 Jasmine 提供了缺失材料时将 status="needs_user" 的缺口项补齐为实证证据、补充精确 pdf_page、改挂 section_key 或更新摘录（库内引语同样自动重跑逐字核验）。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
        evidence_id: z.string().trim().min(1).max(64).describe('证据 ID（ev_...）或台账编号（如 E3）'),
        kind: z.enum(EVIDENCE_KINDS).optional(),
        section_key: z
          .string()
          .trim()
          .regex(/^[a-z0-9_-]{1,40}$/)
          .nullable()
          .optional(),
        slot_hint: z.string().trim().max(500).nullable().optional(),
        paper_id: z.string().trim().max(64).nullable().optional(),
        pdf_page: z.number().int().min(1).max(5000).nullable().optional(),
        claim_or_summary: z.string().trim().min(2).max(5000).optional(),
        excerpt: z.string().trim().max(10000).nullable().optional(),
        source_citation: z.string().trim().max(2000).nullable().optional(),
        bibliography: z
          .object({
            authors: z.array(z.string().trim().min(1).max(100)).max(30).optional(),
            title: z.string().trim().max(500).nullable().optional(),
            container_title: z.string().trim().max(300).nullable().optional(),
            year: z.number().int().min(1000).max(2100).nullable().optional(),
            volume: z.string().trim().max(20).nullable().optional(),
            issue: z.string().trim().max(20).nullable().optional(),
            pages: z.string().trim().max(40).nullable().optional(),
            publisher: z.string().trim().max(200).nullable().optional(),
            place: z.string().trim().max(100).nullable().optional(),
            doi: z.string().trim().max(200).nullable().optional(),
            url: z.string().trim().max(500).nullable().optional(),
            language: z.enum(['zh', 'en']).nullable().optional(),
            item_type: z.enum(['journal', 'book', 'chapter', 'report', 'web', 'other']).nullable().optional(),
          })
          .nullable()
          .optional(),
        attachment_id: z.string().trim().max(64).nullable().optional(),
        status: z.enum(EVIDENCE_STATUSES).optional(),
        note: z.string().trim().max(2000).nullable().optional(),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        const p = await resolveProject(a.project_id);
        const updated = await updateEvidence(
          db,
          p.id,
          a.evidence_id,
          {
            kind: a.kind,
            section_key: a.section_key,
            slot_hint: a.slot_hint,
            paper_id: a.paper_id,
            pdf_page: a.pdf_page,
            claim_or_summary: a.claim_or_summary,
            excerpt: a.excerpt,
            source_citation: a.source_citation,
            bibliography: a.bibliography,
            attachment_id: a.attachment_id,
            status: a.status,
            note: a.note,
          },
          actorOf(ctx, a),
          a.session_id ?? null,
        );
        return ok(updated, `已更新 ${updated.placeholder}（当前状态：${updated.status_label}）。`);
      }),
  );

  server.registerTool(
    'delete_evidence',
    {
      title: '删除证据台账条目',
      description: '删除冗余或废弃的证据条目（支持传 ev_... 或 E3；其余条目的编号保持不变，不会导致已有 [[E..]] 错位）。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
        evidence_id: z.string().trim().min(1).max(64),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async (a) =>
      domainGuard(async () => {
        const p = await resolveProject(a.project_id);
        const okDel = await deleteEvidence(db, p.id, a.evidence_id, actorOf(ctx, a));
        if (!okDel) return fail(`未找到证据 ${a.evidence_id}。`);
        return ok({ deleted: true, evidence_id: a.evidence_id });
      }),
  );

  server.registerTool(
    'get_project_attachment',
    {
      title: '查看项目外部附件与 CSV/文本摘要',
      description:
        '不传 attachment_id 时列出该项目所有外部附件（含 CSV 列名/行数摘要）；传入 attachment_id 时按 offset/max_chars 分段读取附件提取出的文本或表格内容。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
        attachment_id: z.string().trim().max(64).optional(),
        offset: z.number().int().min(0).default(0),
        max_chars: z.number().int().min(200).max(60000).default(12000),
        kind: z.enum(ATTACHMENT_KINDS).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      domainGuard(async () => {
        const p = await resolveProject(a.project_id);
        if (!a.attachment_id) {
          const list = await listProjectAttachments(db, p.id);
          return ok({ attachments: a.kind ? list.filter((x) => x.kind === a.kind) : list });
        }
        const detail = await readProjectAttachment(db, p.id, a.attachment_id.trim(), {
          offset: a.offset,
          max_chars: a.max_chars,
        });
        if (!detail) return fail(`未找到附件 ${a.attachment_id}。`);
        return ok(detail);
      }),
  );

  server.registerTool(
    'get_section_brief',
    {
      title: 'S6 分节写作简报',
      description:
        '起草或大改任意一节前必先调用（并先读 get_reading_guide("project_drafting")）。一次性组装指定 section_key 的：大纲任务与字数预算、前后节衔接上下文、题卡与论证框架锚点、主投期刊风格档案与禁忌、按本节修辞动作匹配的去事实化句法骨架卡、相关理论模型、本节可用 [[E..]] 证据与缺口、Jasmine 的项目批注及本节现有草稿。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
        section_key: z
          .string()
          .trim()
          .regex(/^[a-z0-9_-]{1,40}$/)
          .describe('大纲中的章节键，如 s1_intro'),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      domainGuard(async () => {
        const p = await resolveProject(a.project_id);
        return ok(await getSectionBrief(db, p.id, a.section_key));
      }),
  );

  // ----- P4-C：S7 统稿体检、封面题要元数据与 S8 Markdown / Word 导出 -------

  server.registerTool(
    'update_project_metadata',
    {
      title: '更新项目封面与中英文题要元数据',
      description:
        '写入或修改写作项目的定稿标题、中文摘要（250–350 字客观第三人称）、中文关键词（3–5 个）、英文标题/摘要/关键词、作者署名、单位及基金项目注（供 S7 期刊合规检查与 S8 成稿 Markdown / Word .docx 导出使用）。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
        title: z.string().trim().min(1).max(300).optional().describe('论文定稿中文/主标题'),
        ...projectFrontMatterSchema.shape,
        status: z.enum(PROJECT_STATUSES).optional(),
        preferences: projectPreferencesSchema.optional(),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        const p = await resolveProject(a.project_id);
        const updated = await updateWritingProject(
          db,
          p.id,
          {
            title: a.title,
            status: a.status,
            preferences: a.preferences,
            abstract_zh: a.abstract_zh,
            title_en: a.title_en,
            abstract_en: a.abstract_en,
            keywords_zh: a.keywords_zh,
            keywords_en: a.keywords_en,
            author: a.author,
            affiliation: a.affiliation,
            fund_note: a.fund_note,
          },
          actorOf(ctx, a),
        );
        return ok(updated, `已更新项目《${updated.title}》的封面与题要元数据。`);
      }),
  );

  server.registerTool(
    'lint_manuscript',
    {
      title: 'S7 全稿确定性统稿体检',
      description:
        '先调 get_reading_guide("project_review")。跨全篇对当前各章节执行确定性质量体检：章节齐套与大纲陈旧检测、[[E..]] 台账零幻觉与缺口检测、库内直接引语逐字核验（未核验报硬阻断 blocker）、文法卡片原句反照抄扫描、去 AI 腔与散文体例检查、目标期刊字数/摘要/关键词合规检查、跨节术语与核心概念前后一致性检查。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
        citation_style: z
          .enum(CITATION_EXPORT_STYLES)
          .default('auto')
          .describe('按何种引注体例校验（缺省 auto 按主投期刊自动匹配）'),
        approved_sections_only: z
          .boolean()
          .default(false)
          .describe('设为 true 时仅纳入已获认可（approved）的分节稿'),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      domainGuard(async () => {
        const p = await resolveProject(a.project_id);
        const res = await lintManuscript(db, p.id, {
          citation_style: a.citation_style,
          approved_sections_only: a.approved_sections_only,
        });
        return ok(
          res,
          res.passed
            ? `全稿体检无硬性阻断项（警告 ${res.warning_count} 项，提示 ${res.info_count} 项，正文 ${res.metrics.total_body_words} 字）。`
            : `全稿体检发现 ${res.blocker_count} 项硬性阻断错误（警告 ${res.warning_count} 项），必须先修复后才能导出成稿。`,
        );
      }),
  );

  server.registerTool(
    'assemble_manuscript',
    {
      title: 'S8 拼装成稿并生成 Markdown 与 Word (.docx)',
      description:
        '先调 get_reading_guide("project_review")。将封面题要（标题、作者、基金注、中英文摘要与关键词）与大纲各章节按目标期刊引注体例拼装为完整学术成稿：中文 CSSCI 自动生成连续页下注并在再次引用同一文献时自动切换短注格式，英文/社科夹注自动生成 Chicago 页下注或 Author-Year + 去重排序参考文献表；同步生成带原生 Word 页下注（w:footnotes）、首行两字符缩进与三线表的 .docx 文件存入 R2，并保存新的 manuscript 版本快照。严格门禁：须全部章节分节稿与 S7 review_report 均已获 Jasmine 认可（除非填她的原话 skip_gate_reason）；任何硬性阻断 blocker 一律拒收，绝不导出失真引注。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
        citation_style: z
          .enum(CITATION_EXPORT_STYLES)
          .default('auto')
          .describe('导出引注体例：auto（按主投期刊自动匹配）/ cssci_footnote / cssci_footnote_with_bib / ssci_footnote / author_year'),
        include_en_abstract: z.boolean().default(true).describe('若已填英文标题/摘要/关键词，是否一并排入成稿'),
        allow_draft_sections: z
          .boolean()
          .default(false)
          .describe('默认仅允许拼装已获认可的章节；若 Jasmine 明确要求先导出含草稿章节的预览稿，设为 true 并填 skip_gate_reason'),
        skip_gate_reason: z.string().trim().max(2000).optional().describe('仅当 Jasmine 明确授权跳过 S7 门禁或导出草稿预览时填她原话'),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        const p = await resolveProject(a.project_id);
        const res = await assembleManuscript(
          ctx.env,
          p.id,
          {
            citation_style: a.citation_style,
            include_en_abstract: a.include_en_abstract,
            allow_draft_sections: a.allow_draft_sections,
            skip_gate_reason: a.skip_gate_reason ?? null,
            session_id: a.session_id ?? null,
          },
          actorOf(ctx, a),
        );
        return ok(
          {
            artifact_id: res.artifact.id,
            version: res.artifact.version,
            status: res.artifact.status,
            gate_skipped: res.gate_skipped,
            summary: res.summary,
            warnings: res.artifact.warnings,
            content_md: res.artifact.content_md,
          },
          `已生成成稿快照 v${res.artifact.version}（纯正文 ${res.summary.body_word_count} 字，含注释/参考文献总计 ${res.summary.total_with_footnotes_word_count} 字；注释 ${res.summary.footnote_count} 条/${res.summary.footnote_word_count} 字，参考文献 ${res.summary.bibliography_count} 条，Word .docx ${Math.ceil(res.summary.docx_size / 1024)} KB）。Jasmine 可在管理后台「写作项目」页一键下载 .docx 与 .md 文件。`,
        );
      }),
  );

  // ----- 会话 --------------------------------------------------------------

  server.registerTool(
    'start_session',
    {
      title: '开始阅读会话',
      description: '开始一次阅读或写作协同会话，返回 session_id、上一次会话的总结与遗留问题、当前各阶段待处理队列。请先向用户复述遗留问题。',
      inputSchema: {
        goal: z.string().trim().max(2000).optional().describe('本次会话目标'),
        paper_ids: z.array(z.string().max(64)).max(50).optional(),
        project_id: z.string().trim().max(64).optional().describe('本次会话推进的写作项目 ID（可选）'),
        client: writeMeta.client,
        model: writeMeta.model,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) => {
      if (a.project_id && !(await getWritingProject(db, a.project_id))) return fail(`写作项目 ${a.project_id} 不存在。`);
      const last = await lastEndedSession(db);
      const id = await startSession(db, a.goal ?? null, a.paper_ids ?? [], actorOf(ctx, a), a.project_id ?? null);
      const queue = await db
        .prepare(`SELECT status, count(*) AS n FROM papers WHERE status != 'reviewed' GROUP BY status`)
        .all<{ status: string; n: number }>();
      const projects = (await listWritingProjects(db, { status: 'active' })).slice(0, 5).map((p) => ({
        id: p.id,
        title: p.title,
        stage: p.stage_label,
        target_journals: p.target_journals,
        pending_review_count: p.pending_review_count,
      }));
      return ok({
        session_id: id,
        last_session: last && {
          id: last.id,
          client: last.client,
          ended_at: last.ended_at,
          goal: last.goal,
          summary: last.summary,
          decisions: last.decisions,
          open_questions: last.open_questions,
        },
        queue: Object.fromEntries(queue.results.map((r) => [r.status, r.n])),
        active_writing_projects: projects,
        style_memory_digest: await styleMemoryDigest(db, { project_id: a.project_id ?? null }),
      });
    },
  );

  server.registerTool(
    'end_session',
    {
      title: '结束阅读会话',
      description: '结束会话，写入本次总结、用户做出的决定与遗留问题（下次会话开场时会读到）。',
      inputSchema: {
        session_id: z.string().max(64),
        summary: z.string().trim().min(1).max(10000),
        decisions: z.string().trim().max(10000).optional().describe('用户在本次会话中做出的决定'),
        open_questions: z.string().trim().max(10000).optional().describe('遗留问题与下一步'),
        paper_ids: z.array(z.string().max(64)).max(50).optional().describe('本次处理的论文（缺省使用会话自动记录）'),
        client: writeMeta.client,
        model: writeMeta.model,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) => {
      const done = await endSession(
        db,
        a.session_id,
        { summary: a.summary, decisions: a.decisions, open_questions: a.open_questions, paper_ids: a.paper_ids },
        actorOf(ctx, a),
      );
      return done ? ok({ session_id: a.session_id, ended: true }) : fail(`会话 ${a.session_id} 不存在。`);
    },
  );

  // ----- P5：作者行文记忆 × 库内文法协同 ------------------------------------

  const detectorSchema = z
    .union([
      z.object({ type: z.literal('builtin'), id: z.enum(BUILTIN_DETECTOR_IDS), params: z.record(z.string(), z.unknown()).optional() }),
      z.object({
        type: z.literal('regex'),
        pattern: z.string().min(1).max(200),
        flags: z.string().max(4).regex(/^[imsu]*$/).optional(),
        label: z.string().max(60).optional(),
        min_in_window: z.number().int().min(1).max(20).optional(),
        window_chars: z.number().int().min(40).max(2000).optional(),
      }),
    ])
    .describe(
      '可选检测器：内置 {type:"builtin", id} —— cliche_phrases / shouxian_qici / numbered_enumeration / repeated_paragraph_opener / meta_narration / abstract_parallel / dense_enumeration / method_paragraph_in_intro / capital_metonymy / quoted_abstract_and_vague；或正则 {type:"regex", pattern, min_in_window?, window_chars?}',
    );

  server.registerTool(
    'propose_style_rule',
    {
      title: '提炼行文规则（候选）',
      description:
        '先读 get_reading_guide("style_memory")。把 Jasmine 的行文意见（纠偏原话、亲手改写、明确认可）或期刊档案结论提炼为“情境 + 用法 + 例外”的可检验规则（不是词语黑名单）。服务器自动用检测器扫描库内文法卡与语料基线写入库内证据，并返回冲突样本（库内原句 + 前后文 + 出处页码）。候选规则即刻在 project_id 所属项目内按提示生效；跨项目生效须 Jasmine 一句话确认后调 review_style_rule(action="activate")。',
      inputSchema: {
        statement: z.string().trim().min(6).max(400).describe('一句话规则，如“能写出具体机构行动时，不用抽象名词并列代替主语”'),
        rule_kind: z.enum(STYLE_RULE_KINDS).describe('avoid=避免的用法 / prefer=偏好的推进方式 / structure=章法安排 / lexicon=术语译名'),
        scope_level: z.enum(STYLE_SCOPE_LEVELS).describe('建议的最终作用域：global / language / section_type / journal / journal_section / project'),
        journal: z.string().trim().max(200).optional().describe('期刊级作用域时的期刊名'),
        section_type: z.enum(SECTION_TYPES).optional(),
        language: z.enum(['zh', 'en']).optional(),
        project_id: z.string().trim().max(64).optional().describe('来源写作项目（候选规则只在此项目内试行）'),
        rationale: z.string().trim().max(2000).optional().describe('为什么：Jasmine 原话要点或库内核查结论'),
        applies_when: z.string().trim().max(1000).optional(),
        exceptions: z.string().trim().max(1000).optional().describe('例外，如“并列用于实质比较或概念分类时不受限”'),
        detector: detectorSchema.nullable().optional(),
        severity: z.enum(['hint', 'warn']).default('warn'),
        origin: z.enum(['user_correction', 'user_edit', 'user_endorsement', 'journal_profile', 'corpus_mined']),
        user_quote: z.string().trim().max(4000).optional().describe('Jasmine 的原话（来源为她时必填其一：user_quote 或 source_note_ids）'),
        source_note_ids: z.array(z.string().max(64)).max(10).optional(),
        source_artifact_ids: z.array(z.string().max(64)).max(10).optional(),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        const res = await proposeStyleRule(db, actorOf(ctx, a), { ...a, detector: a.detector }, { session_id: a.session_id });
        return ok(res, res.next_step);
      }),
  );

  server.registerTool(
    'review_style_rule',
    {
      title: '审定行文规则（激活 / 收窄 / 退役 / 驳回 / 修订）',
      description:
        '按 Jasmine 的明确表态处理规则：activate=确认生效（候选规则跨项目生效必须经此）；narrow=收窄（可同时用 patch 补 exceptions 或缩小作用域）；retire=停用；reject=驳回；update=只修订表述。user_confirmation 必填她的原话。',
      inputSchema: {
        rule_id: z.string().trim().min(3).max(64),
        action: z.enum(STYLE_REVIEW_ACTIONS),
        user_confirmation: z.string().trim().min(1).max(2000).describe('Jasmine 的原话'),
        patch: z
          .object({
            statement: z.string().trim().min(6).max(400).optional(),
            rule_kind: z.enum(STYLE_RULE_KINDS).optional(),
            rationale: z.string().trim().max(2000).nullable().optional(),
            applies_when: z.string().trim().max(1000).nullable().optional(),
            exceptions: z.string().trim().max(1000).nullable().optional(),
            scope_level: z.enum(STYLE_SCOPE_LEVELS).optional(),
            journal: z.string().trim().max(200).nullable().optional(),
            section_type: z.enum(SECTION_TYPES).nullable().optional(),
            language: z.enum(['zh', 'en']).nullable().optional(),
            severity: z.enum(['hint', 'warn']).optional(),
            exempt_section_types: z.array(z.enum(SECTION_TYPES)).max(9).optional(),
            detector: detectorSchema.nullable().optional(),
          })
          .optional(),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () =>
        ok(await reviewStyleRule(db, actorOf(ctx, a), { rule_id: a.rule_id, action: a.action, user_confirmation: a.user_confirmation, patch: a.patch }, { session_id: a.session_id })),
      ),
  );

  server.registerTool(
    'list_style_rules',
    {
      title: '查看行文规则',
      description: '按状态、作用域、来源、期刊、项目检索行文规则，附触发 / 修正 / 豁免 / 裁决统计、抑制等级、库内证据与卡片张力计数。',
      inputSchema: {
        status: z.enum(['live', 'all', ...STYLE_RULE_STATUSES]).default('live').describe('live=候选+生效+已收窄'),
        scope_level: z.enum(STYLE_SCOPE_LEVELS).optional(),
        origin: z.enum(STYLE_RULE_ORIGINS).optional(),
        journal: z.string().trim().max(200).optional(),
        project_id: z.string().trim().max(64).optional(),
        q: z.string().trim().max(100).optional(),
        limit: z.number().int().min(1).max(300).default(100),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      domainGuard(async () => {
        let journalId: string | undefined;
        if (a.journal) {
          const j = await resolveJournal(db, a.journal);
          if (!j) return fail(`未找到期刊“${a.journal}”。`);
          journalId = j.id;
        }
        return ok(await listStyleRules(db, { ...a, journal_id: journalId }));
      }),
  );

  server.registerTool(
    'get_style_conflict_cases',
    {
      title: '取规则的库内冲突样本（原句 + 上下文 + 出处）',
      description:
        'Jasmine 的规则与库内文法卡或语料写法冲突时调用：返回冲突原句、前后各约 120 字正文上下文、篇名、期刊、章节与印刷页码。把样本摆给她，用一两句话说明冲突所在，请她裁决“这里可以写 / 这里不能写 / 任何情况都不能写”，再调 record_style_adjudication 记录。',
      inputSchema: {
        rule_id: z.string().trim().min(3).max(64),
        limit: z.number().int().min(1).max(15).default(6),
        journal: z.string().trim().max(200).optional().describe('聚焦某刊（缺省用规则作用域期刊）'),
        section_type: z.enum(SECTION_TYPES).optional(),
        include_adjudicated: z.boolean().default(false),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      domainGuard(async () => {
        let journalId: string | null = null;
        if (a.journal) {
          const j = await resolveJournal(db, a.journal);
          if (!j) return fail(`未找到期刊“${a.journal}”。`);
          journalId = j.id;
        }
        const res = await getStyleConflictCases(db, a.rule_id, { limit: a.limit, journal_id: journalId, section_type: a.section_type ?? null, include_adjudicated: a.include_adjudicated });
        return ok(res, res.note);
      }),
  );

  server.registerTool(
    'record_style_adjudication',
    {
      title: '记录 Jasmine 对冲突样本的裁决',
      description:
        '记录她对一个库内样本（或草稿句）的裁决与原话：allowed_here=这种情境可以写（可附 learned_condition 与 applies_to_section_type，后者使该章节类型整体豁免）；disallowed_here=这种情境不能写；never=斩钉截铁任何情况都不能写（累计 3 次后，与之冲突的文法卡从检索排除、简报给强指令、体检持续告警，但仍不硬性阻断）。只有她明确说了才可记录，不得代她裁决。',
      inputSchema: {
        rule_id: z.string().trim().min(3).max(64),
        case_kind: z.enum(['card', 'corpus_passage', 'draft_sentence']),
        card_id: z.string().trim().max(64).optional(),
        paper_id: z.string().trim().max(64).optional(),
        artifact_id: z.string().trim().max(64).optional(),
        pdf_page: z.number().int().min(1).optional(),
        printed_page: z.string().trim().max(20).optional(),
        section_type: z.enum(SECTION_TYPES).optional(),
        excerpt: z.string().trim().min(2).max(1200),
        context_before: z.string().max(600).optional(),
        context_after: z.string().max(600).optional(),
        verdict: z.enum(STYLE_VERDICTS),
        user_reason: z.string().trim().min(2).max(2000).describe('Jasmine 的原话'),
        learned_condition: z.string().trim().max(500).optional().describe('从她的话中归纳的可写 / 不可写条件'),
        applies_to_section_type: z.enum(SECTION_TYPES).optional(),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        const res = await recordStyleAdjudication(db, actorOf(ctx, a), a, { session_id: a.session_id });
        return ok(res, res.hints.join(' ') || '已记录裁决。');
      }),
  );

  server.registerTool(
    'get_style_guidance',
    {
      title: '获取某刊某章节的文风包',
      description:
        '不在产线中的写作、润色或改写也可用：返回当前情境下生效的行文规则（≤40，按作用域与来源排序，已固化要求完整返回）、Jasmine 认可的改写正反例（≤3，跨项目只给骨架）、目标期刊同章节文风基线摘要与仲裁次序。',
      inputSchema: {
        journal: z.string().trim().max(200).optional(),
        section_type: z.enum(SECTION_TYPES).optional(),
        language: z.enum(['zh', 'en']).optional(),
        project_id: z.string().trim().max(64).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      domainGuard(async () => {
        let journalId: string | null = null;
        if (a.journal) {
          const j = await resolveJournal(db, a.journal);
          if (!j) return fail(`未找到期刊“${a.journal}”。`);
          journalId = j.id;
        } else if (a.project_id) {
          journalId = (await resolveProject(a.project_id)).target_journal_ids[0] ?? null;
        }
        return ok(await resolveStylePack(db, { journal_id: journalId, section_type: a.section_type ?? null, language: a.language ?? 'zh', project_id: a.project_id ?? null }));
      }),
  );

  server.registerTool(
    'suggest_rewrites',
    {
      title: '库内文法改写建议（带学术锚点防降维）',
      description:
        'Jasmine 圈出不满意的句段（“这段 AI 味太重”）或 AI 自检改稿时调用：返回病因诊断（命中的行文规则、与目标期刊同章节基线的偏离）、原段与项目的实质学术锚点（传入 project_id 与 section_key 时自动回挂题卡谜题、论证框架机制/竞争性解释、本节 [[E..]] 证据命题与关联理论模型）、目标期刊 2–3 条推进路径（卡片骨架 + 原刊语域密度原句 reference_only_excerpt）及她历史认可的改写正反例；传入 candidate_rewrite 时同步静默核查文风与实质学术深度守恒。改写后直接输出干净学术正文，严禁向 Jasmine 贴保深自检清单。',
      inputSchema: {
        text: z.string().trim().min(10).max(6000),
        journal: z.string().trim().max(200).optional(),
        section_type: z.enum(SECTION_TYPES).optional(),
        section_key: z
          .string()
          .trim()
          .regex(/^[a-z0-9_-]{1,40}$/)
          .optional()
          .describe('写作项目的大纲章节键（如 s1_intro）；与 project_id 搭配自动推断章节类型并回挂本节证据与学术规划'),
        language: z.enum(['zh', 'en']).optional(),
        project_id: z.string().trim().max(64).optional(),
        candidate_rewrite: z
          .string()
          .trim()
          .min(10)
          .max(6000)
          .optional()
          .describe('可选传入你拟提交的改写草稿，静默自检是否消除了文风病灶且未丢失实质学术概念/排他命题/证据边界'),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      domainGuard(async () =>
        ok(
          await suggestRewrites(db, {
            ...a,
            journal: a.journal ?? null,
            section_key: a.section_key ?? null,
            project_id: a.project_id ?? null,
            candidate_rewrite: a.candidate_rewrite ?? null,
          }),
        ),
      ),
  );

  server.registerTool(
    'diagnose_relay_manuscript',
    {
      title: '半成品接力论文全篇诊断（锁学术锚点 + 跨节查重 + 段间断层 + 文风基线）',
      description:
        '当 Jasmine 直接交付一篇外部未完成半成品论文要求导入接力续写、去 AI 味、消除重复并修补逻辑不连贯时调用：支持传入已导入分节稿的 project_id，或直接传入 raw_markdown 全文。一次性返回各节反向提取的实质学术锚点锁（概念、文号、排他与边界命题）、跨章节与跨段落重复论述配对（cross_section_redundancies）、相邻段逻辑跳跃与结尾未完扫描（coherence_and_transition_gaps），以及对照目标期刊 + 库内 C 刊基线的逐节文风与复句密度诊断。',
      inputSchema: {
        project_id: z.string().trim().max(64).optional().describe('已创建或已导入分节草稿的写作项目 ID'),
        raw_markdown: z.string().trim().min(40).max(200000).optional().describe('可选直接传入待接力的全篇 Markdown 正文（自动按章节标题切分诊断）'),
        journal: z.string().trim().max(200).optional().describe('目标期刊中文名（未传时自动取 project_id 的主投期刊）'),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      domainGuard(async () =>
        ok(
          await diagnoseRelayManuscript(db, {
            project_id: a.project_id ?? null,
            raw_markdown: a.raw_markdown ?? null,
            journal: a.journal ?? null,
          }),
        ),
      ),
  );

  server.registerTool(
    'record_user_revision',
    {
      title: '登记 Jasmine 亲手改写的分节稿',
      description:
        'Jasmine 在对话中粘贴她自己改过的段落 / 整节时调用：以该节最新版本为底稿生成一个由她署名的新版本（默认草稿；只有她明确说“就这样 / 认可”时才传 approve=true），服务器自动做句级差分并存为候选改写正反例。返回差分对后，请逐处归纳病因，必要时调 propose_style_rule(origin="user_edit")。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
        section_key: z.string().trim().regex(/^[a-z0-9_-]{1,40}$/),
        content_md: z.string().min(20).max(120000).describe('她改写后的完整本节正文（[[E..]] 标记须保留）'),
        base_artifact_id: z.string().trim().max(64).optional(),
        approve: z.boolean().default(false),
        overwrite_approved: z.boolean().default(false).describe('本节已有认可版本且 approve=true 时，须 Jasmine 明确授权取代旧版'),
        user_confirmation: z.string().trim().max(2000).optional().describe('登记亲手改写须附她的原话；approve=true 时必填'),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        if (!a.user_confirmation?.trim()) return fail('登记 Jasmine 亲手改写须附她的原话（user_confirmation），不得由 AI 自行伪造 user 署名。');
        if (a.approve && !a.user_confirmation) return fail('approve=true 时须附 Jasmine 的原话（user_confirmation）。');
        const p = await resolveProject(a.project_id);
        const res = await saveUserSectionRevision(
          db,
          {
            project_id: p.id,
            section_key: a.section_key,
            content_md: a.content_md,
            base_artifact_id: a.base_artifact_id ?? null,
            approve: a.approve,
            overwrite_approved: a.overwrite_approved,
            session_id: a.session_id ?? null,
            user_confirmation: a.user_confirmation,
            confirmation_source: 'client_relayed',
          },
          { actor: 'user', client: `${actorOf(ctx, a).client}（转录 Jasmine 改写）`, model: null },
        );
        const pairs = await listStyleExemplars(db, { project_id: p.id, limit: 12 });
        const fresh = pairs.filter((x) => x.after_artifact_id === res.artifact.id).map((x) => styleExemplarForMcpRevision(x));
        const confirmation = res.artifact.content_json.user_revision_confirmation ?? null;
        return ok(
          {
            artifact_id: res.artifact.id,
            version: res.artifact.version,
            status: res.artifact.status,
            warnings: res.artifact.warnings,
            revision_pairs: fresh,
            confirmation,
          },
          `已登记为 v${res.artifact.version}（${res.artifact.status}），差分出 ${fresh.length} 组改写对。确认串由客户端转述，服务器不能证明 Jasmine 说过这句话。请逐组归纳她改动的病因，能概括为规则的调用 propose_style_rule(origin="user_edit")，并用 curate_style_exemplar 补去事实化骨架。`,
        );
      }),
  );

  server.registerTool(
    'curate_style_exemplar',
    {
      title: '整理改写正反例',
      description:
        '为差分得到的正反例补写病因诊断与去事实化骨架（以“……”代替具体事实，零年份 / 机构缩写 / 书名），关联规则，或调整状态（gold / rejected）；也可直接新建一组正反例。跨项目只注入骨架。',
      inputSchema: {
        exemplar_id: z.string().trim().max(64).optional(),
        before_text: z.string().trim().max(1200).optional(),
        after_text: z.string().trim().max(1200).optional(),
        project_id: z.string().trim().max(64).optional(),
        section_type: z.enum(SECTION_TYPES).optional(),
        rule_id: z.string().trim().max(64).optional(),
        before_skeleton: z.string().trim().max(600).optional(),
        after_skeleton: z.string().trim().max(600).optional(),
        diagnosis: z.string().trim().max(400).optional(),
        author_of_after: z.enum(['user', 'ai_approved', 'ai']).optional(),
        status: z.enum(['candidate', 'gold', 'rejected']).optional(),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        const res = await curateStyleExemplar(db, actorOf(ctx, a), a, { session_id: a.session_id });
        return ok({ exemplar: res.exemplar ? styleExemplarWithoutRawText(res.exemplar as Record<string, unknown>) : null });
      }),
  );

  server.registerTool(
    'consolidate_style_memory',
    {
      title: '整理行文记忆与多轮改稿隐式偏好归因',
      description: '收工或 Jasmine 说“整理一下我的文风规则”时调用：1) 找出近义重复规则、同作用域下的避免/偏好冲突、长期未触发规则、需要收窄的规则以及等待跨项目确认的候选规则；2) 离线对比多轮改稿版本链（v1 → 认可定稿/亲手改稿）与改写正反例，自动归因尚未入库的隐式行文习惯（implicit_revision_attributions）并生成带检测器的候选规则草稿交 Jasmine 拍板。',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => domainGuard(async () => ok(await consolidateStyleMemory(db))),
  );

  server.registerTool(
    'refresh_style_baselines',
    {
      title: '重算期刊章节文风基线、段落句群拓扑与语义同构向量索引',
      description: '用已精读论文正文（按 section_outline 切分章节并回溯文法卡锚定自然段）重算各期刊 × 章节类型的文风基线、原刊段落级句群拓扑库（style_discourse_units）以及去事实化因果机制与修辞骨架同构向量索引（semantic_vectors）。精读入库一批后或档案更新时调用。',
      inputSchema: { journal: z.string().trim().max(200).optional() },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        let journalId: string | null = null;
        if (a.journal) {
          const j = await resolveJournal(db, a.journal);
          if (!j) return fail(`未找到期刊“${a.journal}”。`);
          journalId = j.id;
        }
        const [metrics, discourse] = await Promise.all([
          computeJournalStyleMetrics(db, { journal_id: journalId }),
          mineDiscourseUnitsFromCorpus(db, { journal_id: journalId }),
        ]);
        const semantic = await rebuildSemanticVectors(db, { journal_id: journalId });
        return ok({ ...metrics, discourse_units: discourse, semantic_vectors: semantic });
      }),
  );

  // ----- P4-D：三级权威信源白名单、立项近 3–5 年外部扫描与引源偏好学习 ---------

  server.registerTool(
    'list_trusted_sources',
    {
      title: '查看三级权威信源白名单与付费墙/黑名单规则',
      description:
        '查询系统受控的三级权威信源白名单（tier1_official 政府/国际组织一手公报、tier2_scholarly_thinktank 同行评议期刊/顶级智库/权威数据库、tier3_media 官方与行业权威媒体）及 blocked 禁引黑名单与 paywall 付费墙边界说明。新论文立项执行近 3–5 年外部检索前必先调用。',
      inputSchema: {
        tier: z.enum(TRUSTED_SOURCE_TIERS).optional(),
        category: z.enum(TRUSTED_SOURCE_CATEGORIES).optional(),
        paywall_type: z.enum(PAYWALL_TYPES).optional(),
        q: z.string().trim().max(100).optional(),
        include_disabled: z.boolean().default(false),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) => {
      const items = await listTrustedSources(db, {
        tier: a.tier,
        category: a.category,
        paywall_type: a.paywall_type,
        enabled_only: !a.include_disabled,
        q: a.q,
      });
      return ok({
        total: items.length,
        counts: {
          tier1_official: items.filter((i) => i.tier === 'tier1_official').length,
          tier2_scholarly_thinktank: items.filter((i) => i.tier === 'tier2_scholarly_thinktank').length,
          tier3_media: items.filter((i) => i.tier === 'tier3_media').length,
          blocked: items.filter((i) => i.tier === 'blocked').length,
          paywall_boundary: items.filter((i) => i.tier !== 'blocked' && i.paywall_type === 'paywall').length,
        },
        items,
      });
    },
  );

  server.registerTool(
    'upsert_trusted_source',
    {
      title: '新增或更新三级权威信源白名单/黑名单条目',
      description:
        '向三级权威信源白名单（或 blocked 黑名单）新增域名规则，或按 id / domain_pattern 更新既有条目的层级、付费墙属性、引用规则与示例（Jasmine 也可随时在后台「信源与引源」界面可视化管理）。',
      inputSchema: {
        id: z.string().trim().max(64).optional().describe('更新指定条目时传 ts_...；不传则按 domain_pattern 自动匹配更新或新建'),
        ...trustedSourcePayloadSchema.shape,
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        const actor = actorOf(ctx, a);
        const normDomain = normalizeDomainPattern(a.domain_pattern);
        let targetId = a.id?.trim() || null;
        if (!targetId && normDomain) {
          const existing = await db
            .prepare('SELECT id FROM trusted_sources WHERE domain_pattern = ?')
            .bind(normDomain)
            .first<{ id: string }>();
          if (existing) targetId = existing.id;
        }
        if (targetId) {
          const updated = await updateTrustedSource(
            db,
            targetId,
            {
              name: a.name,
              domain_pattern: a.domain_pattern,
              tier: a.tier,
              source_category: a.source_category,
              region: a.region ?? null,
              paywall_type: a.paywall_type,
              usage_rule: a.usage_rule ?? null,
              citation_example: a.citation_example ?? null,
              enabled: a.enabled,
            },
            actor,
          );
          if (!updated) return fail(`未找到信源条目 ${targetId}。`);
          return ok(updated, `已更新权威信源规则：${updated.name}（${updated.domain_pattern} · ${updated.tier_label}）。`);
        }
        const created = await createTrustedSource(db, a, actor);
        return ok(created, `已新增权威信源规则：${created.name}（${created.domain_pattern} · ${created.tier_label}）。`);
      }),
  );

  server.registerTool(
    'fetch_external_url',
    {
      title: '抓取外部权威页面正文并顺藤摸瓜提取上游引用链接',
      description:
        '对外部公开权威网页（政府公报、智库报告页、开放期刊/媒体报道）执行安全 HTTP 抓取：① 自动对照三级权威信源白名单校验域名（命中 blocked 黑名单或含 ?utm_source=chatgpt 追踪参数直接拦截）；② 提取网页标题与清洗后正文；③ 自动识别页面外链并标注其白名单权威等级，供你顺藤摸瓜挖掘该报告/文章援引的上游一手文献（upstream_citations）；④ 若触发 401/403 或付费墙特征，自动提示按付费墙边界文献登记并提醒 Jasmine 补充全文。',
      inputSchema: {
        url: z.string().trim().min(8).max(1000).describe('待核验的原始 http(s) URL（请先剥离任何 ?utm_source=... 追踪参数）'),
        max_chars: z.number().int().min(1000).max(40000).default(15000),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (a) =>
      domainGuard(async () => {
        const rawUrl = a.url.trim();
        if (hasAiSearchTrackingParam(rawUrl)) {
          return fail(`URL 含有 AI 搜索追踪参数（${rawUrl}），请去除追踪尾缀后再抓取原始权威页面。`);
        }
        let parsed: URL;
        try {
          parsed = parsePublicHttpUrl(rawUrl);
        } catch (err) {
          return fail(err instanceof Error ? err.message : `URL 格式不合法：${rawUrl}`);
        }

        const whitelist = await listTrustedSourcesForEnforcement(db);
        const assertHopAllowed = (hop: URL) => {
          if (hasAiSearchTrackingParam(hop.toString())) {
            throw new Error(`重定向目标含有 AI 搜索追踪参数（${hop.toString()}），已拦截。`);
          }
          const hopEval = evaluateUrlAgainstWhitelist(hop.toString(), whitelist);
          if (hopEval.effective_tier === 'blocked') {
            throw new Error(
              `命中禁引黑名单域名“${hopEval.matched_source!.domain_pattern}”（${hopEval.matched_source!.name}）：${hopEval.matched_source!.usage_rule ?? '严禁作为学术信源抓取或引用。'}`,
            );
          }
        };
        try {
          assertHopAllowed(parsed);
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }

        try {
          const hopped = await fetchPublicHttpUrl(parsed.toString(), {
            method: 'GET',
            signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
            headers: {
              'user-agent': 'EssayMasterAcademicVerifier/0.8 (+https://essaymaster.chrisyuejian.workers.dev)',
              accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
            },
            assertHop: assertHopAllowed,
          });
          const resp = hopped.response;
          const finalUrl = hopped.url;
          const evaluated = evaluateUrlAgainstWhitelist(finalUrl, whitelist);

          const ct = (resp.headers.get('content-type') ?? '').toLowerCase();
          if (resp.status === 401 || resp.status === 402 || resp.status === 403) {
            return ok(
              {
                url: finalUrl,
                http_status: resp.status,
                whitelist_tier: evaluated.effective_tier,
                matched_source: evaluated.matched_source?.name ?? null,
                paywall_suspected: true,
                recommended_access_status: 'abstract_only_paywall',
              },
              `目标站点返回 HTTP ${resp.status}（访问受限或处于付费墙边界）。请以 access_status="abstract_only_paywall" 或 "metadata_only_paywall" 记入 save_project_external_scan，并提醒 Jasmine 协助提供全文 PDF。`,
            );
          }

          if (!isAllowedFetchContentType(ct)) {
            await resp.body?.cancel();
            return fail(
              `目标返回不受支持的内容类型“${ct || 'unknown'}”。仅抓取 HTML/纯文本/XML/JSON；PDF 或二进制请改登记为付费墙/题录边界并请 Jasmine 上传全文。`,
            );
          }

          const rawBody = await readCappedResponseText(resp);
          const titleMatch = rawBody.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
          const pageTitle = titleMatch?.[1]?.replace(/\s+/g, ' ').trim() ?? null;

          // 提取外链供顺藤摸瓜溯源
          const outboundLinks: { text: string; url: string; domain: string | null; tier: string }[] = [];
          const seenHref = new Set<string>();
          const selfHost = extractHostFromUrl(finalUrl);
          for (const m of rawBody.matchAll(/<a\b[^>]*href=["'](https?:\/\/[^"'#\s]+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
            const href = m[1]!.trim();
            if (seenHref.has(href) || hasAiSearchTrackingParam(href)) continue;
            const linkHost = extractHostFromUrl(href);
            if (!linkHost || linkHost === selfHost) continue;
            const linkEval = evaluateUrlAgainstWhitelist(href, whitelist);
            if (linkEval.effective_tier === 'blocked') continue;
            const anchorText = m[2]!.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
            if (anchorText.length < 3) continue;
            seenHref.add(href);
            outboundLinks.push({
              text: anchorText.slice(0, 160),
              url: href,
              domain: linkHost,
              tier: linkEval.effective_tier,
            });
            if (outboundLinks.length >= 25) break;
          }

          const plain = ct.includes('html')
            ? rawBody
                .replace(/<script[\s\S]*?<\/script>/gi, ' ')
                .replace(/<style[\s\S]*?<\/style>/gi, ' ')
                .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
                .replace(/<\/(?:p|div|li|h[1-6]|tr|section|article|blockquote)>/gi, '\n')
                .replace(/<[^>]+>/g, ' ')
                .replace(/&nbsp;/gi, ' ')
                .replace(/&amp;/gi, '&')
                .replace(/&lt;/gi, '<')
                .replace(/&gt;/gi, '>')
                .replace(/&quot;/gi, '"')
                .replace(/[ \t]+/g, ' ')
                .replace(/\n{3,}/g, '\n\n')
                .trim()
            : rawBody.trim();

          const paywallSuspected =
            evaluated.matched_source?.paywall_type === 'paywall' ||
            (plain.length < 1200 && /(?:subscribe to read|purchase this article|institutional login|sign in to access|知网研学|下载全文)/i.test(plain));

          return ok({
            url: finalUrl,
            http_status: resp.status,
            content_type: ct,
            title: pageTitle,
            whitelist_tier: evaluated.effective_tier,
            matched_source: evaluated.matched_source
              ? {
                  name: evaluated.matched_source.name,
                  tier: evaluated.matched_source.tier,
                  paywall_type: evaluated.matched_source.paywall_type,
                  usage_rule: evaluated.matched_source.usage_rule,
                }
              : null,
            paywall_suspected: paywallSuspected,
            text_length: plain.length,
            text_excerpt: plain.slice(0, a.max_chars),
            outbound_cited_links: outboundLinks,
          });
        } catch (err) {
          return fail(`抓取外部页面失败（${rawUrl}）：${err instanceof Error ? err.message : String(err)}。若受站点反爬或付费墙限制，请按 abstract_only_paywall 登记并提醒 Jasmine 提供全文。`);
        }
      }),
  );

  server.registerTool(
    'save_project_external_scan',
    {
      title: 'S0→S1 登记近 3–5 年外部权威信源检索与付费墙边界台账',
      description:
        '新论文立项进入 S1 文献版图前的强制步骤：批量保存围绕选题方向检索到的近 3–5 年政府政策/法案/行政令（一级）、权威智库报告与核心期刊论文/数据库（二级）、官方与行业权威媒体报道（三级）。系统自动：① 对照三级白名单分级并拦截 blocked 黑名单域名与 AI 追踪参数 URL；② 将受限于付费墙（如 CNKI / Elsevier / JSTOR / FT）的条目标记进 paywall_items 供你明确提醒 Jasmine 提供全文 PDF；③ 从你填写的 upstream_citations 中自动学习并沉淀外部权威报告的引源偏好（citation_source_patterns）。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
        items: z.array(projectExternalSourceItemSchema).min(1).max(40),
        auto_learn_citations: z.boolean().default(true).describe('是否自动将 upstream_citations 沉淀至引源偏好库'),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        const p = await resolveProject(a.project_id);
        const res = await saveProjectExternalScanBatch(db, p.id, a.items, actorOf(ctx, a), {
          session_id: a.session_id ?? null,
          auto_learn_citations: a.auto_learn_citations,
        });
        const summary = await summarizeProjectExternalScan(db, p.id);
        const pwNote =
          summary.paywall_needed_count > 0
            ? `其中 ${summary.paywall_needed_count} 条命中付费墙边界，请务必向 Jasmine 清晰列出《付费墙边界待补材料清单》，请她协助提供全文 PDF 入库！`
            : '全部条目均已获取公开全文。';
        return ok(
          {
            saved_count: res.saved_count,
            paywall_count_added: res.paywall_count,
            learned_patterns_count: res.learned_patterns_count,
            warnings: res.warnings,
            scan_summary: summary,
          },
          `已登记外部权威检索 ${res.saved_count} 条（累计 ${summary.total} 条，自动沉淀上游引源规则 ${res.learned_patterns_count} 条）。${pwNote}`,
        );
      }),
  );

  server.registerTool(
    'list_project_external_sources',
    {
      title: '查看项目外部权威检索台账与付费墙待补清单',
      description: '返回指定写作项目已登记的近 3–5 年外部权威信源列表、按层级统计及受限于付费墙待 Jasmine 协助补充全文的条目清单。',
      inputSchema: {
        project_id: z.string().trim().min(1).max(64),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      domainGuard(async () => {
        const p = await resolveProject(a.project_id);
        return ok(await summarizeProjectExternalScan(db, p.id));
      }),
  );

  server.registerTool(
    'analyze_citation_sources',
    {
      title: '实测挖掘期刊或单篇论文的页下注引源构成与偏好',
      description:
        '对库内指定期刊（传中文/英文刊名或 journal_id）或单篇论文（传 paper_id）的全部真实页下注（footnote_text）执行确定性引源挖掘，返回：七大引源渠道占比分布（政府公报 / 国际组织 / 智库报告 / 外文期刊专著 / 中文期刊专著 / 数据库统计 / 权威媒体）、高频域名与权威层级、高频被引中英文期刊、访问日期格式惯例及潜在低质链接告警，同时返回已沉淀的引源偏好规则。归纳期刊风格档案或学习特定渠道引源喜好时必调。',
      inputSchema: {
        journal: z.string().trim().max(200).optional().describe('期刊 ID 或中英文刊名（与 paper_id 二选一）'),
        paper_id: z.string().trim().max(64).optional().describe('单篇库内论文 ID（与 journal 二选一）'),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      domainGuard(async () => {
        if (!a.journal && !a.paper_id) return fail('请提供 journal（刊名或 ID）或 paper_id。');
        let journalId: string | undefined;
        let journalName: string | null = null;
        if (a.journal) {
          const j = await resolveJournal(db, a.journal);
          if (!j) return fail(`未找到期刊“${a.journal}”。`);
          journalId = j.id;
          journalName = j.name_zh;
        }
        if (a.paper_id && !(await getPaper(db, a.paper_id))) {
          return fail(`未找到论文 ${a.paper_id}。`);
        }
        const [empirical, patterns] = await Promise.all([
          analyzeEmpiricalCitations(db, { journal_id: journalId, paper_id: a.paper_id }),
          listCitationPatterns(db, { journal_id: journalId, paper_id: a.paper_id, limit: 50 }),
        ]);
        return ok({
          scope: a.paper_id ? { paper_id: a.paper_id } : { journal_id: journalId, journal_name: journalName },
          empirical,
          saved_patterns: patterns,
        });
      }),
  );

  server.registerTool(
    'save_citation_patterns',
    {
      title: '沉淀期刊/论文/外部权威报告的引源偏好与引用方式',
      description:
        '将从库内期刊（journal_synthesis）、单篇精读论文（library_paper）或外部权威智库报告/报道（external_report）中学到的引源规律持久化入库：特定渠道/期刊喜欢从哪里引用（preferred_outlets）、该类信源承担什么论证职能（citation_role）、喜欢以何种句法与注释体例引用（how_cited_convention + sample_footnote）以及引源忌讳（taboo_or_pitfall）。沉淀后自动反哺分节写作简报与立项指导。',
      inputSchema: {
        patterns: z.array(citationPatternPayloadSchema).min(1).max(25),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) =>
      domainGuard(async () => {
        for (const p of a.patterns) {
          if (p.origin_type === 'journal_synthesis' && !p.journal_id) {
            return fail('origin_type="journal_synthesis" 时必须提供 journal_id。');
          }
          if (p.origin_type === 'library_paper' && !p.paper_id) {
            return fail('origin_type="library_paper" 时必须提供 paper_id。');
          }
          if (p.origin_type === 'external_report' && !p.external_origin_name?.trim()) {
            return fail('origin_type="external_report" 时必须提供 external_origin_name（外部报告或出处名称）。');
          }
        }
        const saved = await saveCitationPatternsBatch(db, a.patterns, actorOf(ctx, a));
        return ok({ saved_count: saved.length, items: saved }, `已沉淀 ${saved.length} 条引源偏好与引用习惯规则。`);
      }),
  );

  server.registerTool(
    'query_citation_patterns',
    {
      title: '查询已沉淀的引源偏好与引用习惯库',
      description: '按目标期刊（刊名或 ID）、论文 ID、来源类型（期刊画像 / 库内单篇 / 外部报告）或被引渠道类别检索已沉淀的引源偏好与真实页下注示例。',
      inputSchema: {
        journal: z.string().trim().max(200).optional().describe('期刊 ID 或中英文刊名'),
        paper_id: z.string().trim().max(64).optional(),
        origin_type: z.enum(CITATION_ORIGIN_TYPES).optional(),
        cited_channel_type: z.enum(CITED_CHANNEL_TYPES).optional(),
        review_status: z.enum(REVIEW_STATUSES).optional(),
        limit: z.number().int().min(1).max(150).default(40),
      },
      annotations: { readOnlyHint: true },
    },
    async (a) =>
      domainGuard(async () => {
        let journalId: string | undefined;
        if (a.journal) {
          const j = await resolveJournal(db, a.journal);
          if (!j) return fail(`未找到期刊“${a.journal}”。`);
          journalId = j.id;
        }
        const items = await listCitationPatterns(db, {
          journal_id: journalId,
          paper_id: a.paper_id,
          origin_type: a.origin_type,
          cited_channel_type: a.cited_channel_type,
          review_status: a.review_status,
          limit: a.limit,
        });
        return ok({ total: items.length, items });
      }),
  );

  // ----- P3：内置学术协同工作流 MCP Prompts --------------------------------

  server.registerPrompt(
    'literature-dialogue',
    {
      title: 'C 刊学术史对话型文献综述',
      description: '基于文库理论矩阵与目标期刊句法卡，先规划非罗列式学术史编组脉络，再协同起草带精确印刷页码引注的文献综述。',
      argsSchema: {
        topic: z.string().describe('研究议题或核心经验困惑（如“中等强国在大国竞争中的战略对冲分化”）'),
        target_journal: z.string().optional().describe('目标投稿期刊（如“世界经济与政治”或“外交评论”）'),
        paradigm: z.string().optional().describe('可选聚焦或对话的理论流派'),
      },
    },
    async ({ topic, target_journal, paradigm }) => ({
      description: `围绕「${topic}」构建学术史对话型文献综述`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `请协助我围绕议题「${topic}」${target_journal ? `（目标投稿期刊：《${target_journal}》）` : ''}${paradigm ? `（重点对话流派：${paradigm}）` : ''}撰写一段非罗列式、按学术史脉络与因果机制盲区推进的国际关系学术文献综述。

请严格按以下规范执行（完整协同写作总则附后）：
1. 先调用 \`query_theory_matrix\` 检索库内与「${topic}」相关的理论模型，梳理既有解释的归类轴线、因果链与边界条件；
2. ${target_journal ? `调用 \`get_journal_profile(journal="${target_journal}")\` 与 \`fetch_style_cards(journal="${target_journal}", section_type="literature_review")\`，` : `调用 \`fetch_style_cards(section_type="literature_review")\`，`}获取文献破题归类与“肯定前人并指明机制黑箱”的去事实化句法骨架；
3. **先向我展示文献编组大纲与拟切入的机制黑箱，等我确认后再展开成文**；
4. 成文时每处文献引证必须调用 \`verify_citation\` 核实原文与印刷页码，附上规范页下注。

---
${GUIDES.writing}`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'mechanism-architect',
    {
      title: '微观因果机制与竞争性解释架构师',
      description: '辅助构建“宏观/外生条件 → 单元中介传导机制 → 行为类型分化”的理论框架及竞争性解释经验排他方案。',
      argsSchema: {
        puzzle: z.string().describe('你的核心研究问题或待解释的经验反常'),
        proposed_mechanism: z.string().optional().describe('你初步设想的解释变量或传导机制草稿'),
        target_journal: z.string().optional().describe('目标投稿期刊（可选）'),
      },
    },
    async ({ puzzle, proposed_mechanism, target_journal }) => ({
      description: '构建微观因果机制框架与竞争性假说排他设计',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `我正在构思一篇国际关系论文的理论框架：
- 核心研究困惑（Puzzle）：${puzzle}
${proposed_mechanism ? `- 初步机制设想：${proposed_mechanism}\n` : ''}${target_journal ? `- 目标投稿期刊：《${target_journal}》\n` : ''}
请你按以下流程与我协同打磨理论模型：
1. 调用 \`query_theory_matrix\` 查找库内相近议题或相近流派文献是如何拆解微观传导步骤与限定边界条件的；
2. 调用 \`fetch_style_cards(${target_journal ? `journal="${target_journal}", ` : ''}section_type="theory_framework")\` 获取概念操作化与因果链递进句法卡；
3. 帮我诊断当前设想是否存在“跨层次机制黑箱跳跃”“内生性/循环论证”或“边界条件缺失”，给出清晰的 \`X → M1 → M2 → Y\` 操作化方案，以及至少 2 个严肃竞争性解释在经验案例/过程追踪中的排他证伪标准。

---
${GUIDES.writing}`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'de-ai-polisher',
    {
      title: '目标期刊对齐与去 AI 味深度润色（换句法不降维）',
      description: '调取目标期刊风格档案、行文记忆与项目学术锚点，在静默守住中介机制、排他命题与概念颗粒度的前提下消除翻译腔与 AI 套话。',
      argsSchema: {
        draft_text: z.string().describe('待润色的论文段落初稿'),
        target_journal: z.string().describe('目标对齐期刊（如“世界经济与政治”“国际政治科学”“外交评论”“现代国际关系”）'),
        section_type: z.string().optional().describe('所属模块，如 introduction / literature_review / theory_framework / case_tracing / conclusion'),
        project_id: z.string().optional().describe('可选写作项目 ID；传入时自动回挂题卡谜题、论证框架与证据命题防学术降维'),
        section_key: z.string().optional().describe('可选项目大纲章节键（如 s1_intro），与 project_id 搭配回挂本节证据'),
      },
    },
    async ({ draft_text, target_journal, section_type, project_id, section_key }) => ({
      description: `对齐《${target_journal}》语域并消除 AI 套话与翻译腔（静默保深）`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `请将下方初稿对齐《${target_journal}》的学术书面语语域进行深度润色${section_type ? `（所属模块：${section_type}）` : ''}：

1. 先调用 \`get_journal_profile(journal="${target_journal}")\` 与 \`suggest_rewrites(text=待润色初稿, journal="${target_journal}"${section_type ? `, section_type="${section_type}"` : ''}${project_id ? `, project_id="${project_id}"` : ''}${section_key ? `, section_key="${section_key}"` : ''})\`；
2. **静默执行“换句法不降维”四条红线**（严禁掺入句法卡原句中的他人事实，严禁向我输出自检核对表格）：
   - 不压扁中介机制：保留 \`X → M → Y\` 的中间传导环节，不缩成“X 影响 Y”的浅白判断；
   - 不抹除排他与边界命题：保留原段竞争性解释排除句（如“不能仅由……解释”）与证据/条件边界限定（如“尚不足以证明……”“取决于……”）；
   - 不泛化专业概念与一手事实颗粒度：保留理论概念与法案/许可的精确技术法律限定及全部 \`[[E..]]\` 引注标记；
   - 不把厚重学术复句切碎成口水短句：消除连续排比清单与模板套话（“首先/其次/最后”“值得注意的是”“总而言之”），但参照 \`journal_paths[*].reference_only_excerpt\` 保留“带让步/条件限定从句 + 专业概念主干 + 强因果谓语”的学术复句质感；
3. 若初稿引用了库内文献且未走项目 \`[[E..]]\` 台账，调用 \`verify_citation(target_journal="${target_journal}")\` 核对页码与注释体例；
4. 直接给出干净润色后文本（无需附保留要素自检清单；如需点出关键句法调整，至多附 2 条极简说明）。

【待润色初稿】
${draft_text}

---
${GUIDES.writing}`,
          },
        },
      ],
    }),
  );

  // ----- P4：论文产线 MCP Prompts -----------------------------------------

  server.registerPrompt(
    'topic-ideation',
    {
      title: '论文产线：立项 → 近3–5年外部权威扫描 → 文献版图 → 创造性选题',
      description: '只需给出选题大方向与目标期刊：建项目、强制检索近 3–5 年外部权威信源并提醒付费墙边界、算文献版图与缺口信号、生成 5–8 个经查新的候选选题，交由 Jasmine 选择。',
      argsSchema: {
        direction: z.string().describe('选题大方向（一句话即可）'),
        target_journals: z.string().describe('目标期刊，1–3 本，用顿号或逗号分隔，首项为主投'),
        project_id: z.string().optional().describe('已有项目 ID（接续时填写）'),
      },
    },
    async ({ direction, target_journals, project_id }) => ({
      description: `围绕「${direction}」立项、检索外部权威信源并生成候选选题`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `我想写一篇关于「${direction}」的论文，目标期刊：${target_journals}。${project_id ? `项目 ID：${project_id}。` : ''}

请按论文产线推进（严格门禁，每一步等我确认）：
1. ${project_id ? `调用 \`get_project_state(project_id="${project_id}")\` 接续` : '调用 `create_writing_project` 建项目，向我复述立项卡，我确认后再 `review_project_artifact`'}；
2. 调用 \`list_trusted_sources\` 查看三级权威信源白名单，围绕选题方向强制检索近 3–5 年相关政府政策/公报（一级）、权威智库报告与核心期刊/数据库（二级）、官方与行业权威媒体报道（三级），顺藤摸瓜提取报告中的上游权威引用，调用 \`save_project_external_scan\` 登记入账，**并单独列出受限于付费墙边界（如 CNKI / Elsevier / JSTOR / FT）的文献清单提醒我是否补充全文 PDF**；
3. 抽取 3–8 个检索关键词调用 \`build_topic_landscape\`，用凝练中文向我汇报库内覆盖度、近 3–5 年外部权威摸底与付费墙待补清单、最有价值的缺口信号与建议补读论文，我认可后再落槌；
4. 依据缺口信号与最新外部经验动态生成 5–8 个候选选题，每个先 \`check_topic_novelty\` 查新，再 \`save_project_artifact(kind="topic_candidates")\`，并给出你的推荐与理由，等我选择。

---
${GUIDES.project}

---
${GUIDES.project_topic}`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'structure-planner',
    {
      title: '论文产线：论证框架 → 期刊化结构',
      description: '在题卡已认可的项目上，搭建论证框架（机制可观察推论、竞争性解释排他、边界条件、案例选择），再对齐目标期刊档案与修辞动作分布生成期刊化结构。',
      argsSchema: {
        project_id: z.string().describe('写作项目 ID'),
      },
    },
    async ({ project_id }) => ({
      description: '搭建论证框架并生成期刊化结构',
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `请接续写作项目 ${project_id}：
1. 调用 \`get_project_state\` 与 \`get_project_artifact(kind="topic_card")\` 确认题卡；
2. 按论证框架规范搭建 argument（必要时调用 \`query_theory_matrix\` 与 \`verify_citation\`），**先向我展示，等我确认**后保存并落槌；
3. 调用 \`get_journal_profile\` 与 \`fetch_style_cards\` 对齐主投期刊，生成期刊化结构 outline，**先向我展示，等我确认**后保存并落槌。

---
${GUIDES.project_argument}

---
${GUIDES.project_outline}`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'mock-reviewer',
    {
      title: '论文产线：S7 全稿体检与目标期刊模拟匿名审稿',
      description:
        '对已完成分节写作的项目执行全稿确定性体检（lint_manuscript），并以主投期刊严苛匿名外审专家视角逐条审视机制咬合度、排他检验与期刊红线，生成 review_report 后推进至 S8 Word / Markdown 成稿导出。',
      argsSchema: {
        project_id: z.string().describe('写作项目 ID'),
        focus: z.string().optional().describe('可选：希望外审专家重点挑刺的方面（如“机制排他性”“案例证据密度”）'),
      },
    },
    async ({ project_id, focus }) => ({
      description: `对项目 ${project_id} 执行全稿体检与目标期刊模拟匿名审稿`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `请对写作项目 ${project_id} 执行 S7 统稿审校与模拟匿名审稿${focus ? `（重点审视：${focus}）` : ''}：
1. 先调用 \`get_project_state(project_id="${project_id}")\` 与 \`lint_manuscript(project_id="${project_id}")\`，检查是否存在任何硬性阻断错误、术语混用、篇幅偏差或题要缺漏；
2. 对照 \`get_project_artifact(kind="topic_card")\`、\`argument\`、\`outline\`、各节 \`section_draft\` 以及主投期刊的 \`get_journal_profile\`，站在该刊严苛匿名外审专家立场，直指研究谜题、微观因果链与案例过程追踪咬合度、竞争性假说排他力度及期刊语域上的薄弱点（拒绝空泛恭维）；
3. 调用 \`save_project_artifact(kind="review_report")\` 保存审查报告草稿，并用凝练中文向我汇报体检结果、核心审稿意见与拟修改清单，由我拍板采纳哪些修改；
4. 待我确认统稿审查通过（以及补齐 \`update_project_metadata\` 题要信息）后，再调用 \`assemble_manuscript\` 生成 Markdown 与 Word (.docx) 成稿。

---
${GUIDES.project_review}`,
          },
        },
      ],
    }),
  );

  return server;
}

/** 无状态 Streamable HTTP：每个请求新建 server + transport。 */
export async function handleMcpRequest(request: Request, ctx: Ctx): Promise<Response> {
  const server = buildServer(ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}
