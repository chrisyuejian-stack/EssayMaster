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
  journalProfilePayloadSchema,
  styleCardPayloadSchema,
  theoryModelPayloadSchema,
} from '../schemas';
import {
  FACETS,
  FACET_LABELS,
  JOURNAL_GROUPS,
  JOURNAL_TIERS,
  MAX_PAGES_PER_READ,
  NOTE_KINDS,
  NOTE_TARGETS,
  PAPER_STATUSES,
  PAPER_STATUS_LABELS,
  REVIEW_STATUSES,
  SECTION_TYPES,
} from '../shared/constants';
import type { PaperStatus } from '../shared/constants';
import { GUIDE_STAGES, GUIDES } from './guides';

export const SERVER_VERSION = '0.3.0';

const INSTRUCTIONS = `EssayMaster：管理员兼研究者 Jasmine 的国际关系（中文 CSSCI / 英文 SSCI）论文资料库、深度解构与协同写作引擎。
【自然语言指令路由】用户（Jasmine）只会用简短日常自然语言下达指令（如“开始精读新上传的论文”“归纳《世界经济与政治》风格档案”“对比《世界经济与政治》和《外交评论》”“帮我按《外交评论》风格写一段文献综述”“核查这段引文页码”），无需用户输入工具名或流程细节。你必须自动识别意图，并在进入任一环节前主动调用 get_reading_guide(stage) 拉取内部规范执行：
- 首次开始工作 / 盘点待处理论文 / “开始精读新上传的论文” → 先调 get_reading_guide("overview")，再调 start_session（复述上次 open_questions）与 corpus_overview / list_papers；
- 阶段 1 分拣 → 必先调 get_reading_guide("triage")，分批 read_paper_pages（每次 ≤${MAX_PAGES_PER_READ} 页，含页下注），征询确认后 save_triage + tag_paper；
- 阶段 2 理论与因果机制 → 必先调 get_reading_guide("theory")，定稿写入 save_theory_model 前必须先向用户展示 X→M→Y 因果链与竞争性解释排他逻辑征得同意；
- 阶段 3 去事实化文法卡片 → 必先调 get_reading_guide("style")，跨模块精选 12–20 张卡片（original_excerpt 须与原文连续逐字一致，abstract_skeleton 须剥离专名/年份并使用 [语义占位符]），调用 save_style_cards 并修正任何失败或 warnings 项；
- 阶段 4 期刊风格归纳与跨刊对比 → 必先调 get_reading_guide("journal_profile")，配合 get_journal_profile / compare_journals，先向用户展示草稿征得同意后再调 update_journal_profile；
- 阶段 5 协同写作与去 AI 润色 → 必先调 get_reading_guide("writing")，组合 query_theory_matrix + get_journal_profile + fetch_style_cards（只学句法骨架、严禁照搬原句史实）+ verify_citation（逐处核查原文与印刷页码并生成合规页下注）；
- 随时用 add_note(author="user") 原话记录 Jasmine 的学术判断与偏好；所有写入均填真实 client、model 与 session_id；绝不擅自覆盖 approved 内容；收工时调用 end_session。`;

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
  text_ready: '下一步：分拣。调用 get_reading_guide("triage") 阅读规范后进行分拣。',
  triaged: '下一步：理论与因果机制解构。调用 get_reading_guide("theory")，精读后向用户展示因果链与竞争性解释并调用 save_theory_model。',
  theory_done: '下一步：去事实化学术文法与修辞卡片抽取。调用 get_reading_guide("style")，跨模块精选 12–20 张卡片调用 save_style_cards。',
  style_done: '分拣、理论模型与文法卡片均已入库（含草稿项），等待用户在 Web 后台审核认可。',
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
        '返回指定阶段的阅读与协同规范（Markdown）。overview=工作总则（首次使用必读），triage=分拣，theory=理论机制，style=文法卡片，journal_profile=期刊风格档案与跨刊对比，writing=学术协同写作与去 AI 润色。',
      inputSchema: { stage: z.enum(GUIDE_STAGES) },
      annotations: { readOnlyHint: true },
    },
    async ({ stage }) => ({ content: [{ type: 'text', text: GUIDES[stage] }] }),
  );

  server.registerTool(
    'get_taxonomy',
    {
      title: '受控词表',
      description: '返回受控词表（子领域、理论流派、研究方法、修辞动作、区域国别、议题），含别名与使用次数。引用或打标签只能使用 active 词条。',
      inputSchema: {
        facet: z.enum(FACETS).optional(),
        include_proposed: z.boolean().default(false).describe('是否包含待用户批准的提议词条'),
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
      title: '提议新词条',
      description: '向受控词表提议新词条（状态为 proposed，须用户在后台批准后才能用于打标签或引用）。提议前务必先征得用户同意。',
      inputSchema: {
        facet: z.enum(FACETS),
        name: z.string().trim().min(1).max(60),
        description: z.string().trim().min(1).max(2000).describe('一句话定义'),
        aliases: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
        reason: z.string().trim().max(2000).optional().describe('为何需要该词条（例如哪篇论文用到）'),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) => {
      const existing = await findTerm(db, a.facet, a.name);
      if (existing) return ok({ existing }, `词表中已有该词条（状态：${existing.status}），无需重复提议。`);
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
      return ok({ id, status: 'proposed' }, '已提交提议，等待用户在 Web 后台「词表」页批准。');
    },
  );

  // ----- 精读写入 ----------------------------------------------------------

  server.registerTool(
    'save_triage',
    {
      title: '保存分拣结果',
      description:
        '写入或更新一篇论文的分拣结果：题录修正、期刊归属、页码 offset、研究问题、核心论点、研究设计、贡献、局限、章节大纲。只传需要写入的字段（未传字段保持原值）。成功后状态推进到 triaged。写入前必须已向用户展示并征询。',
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
        '新建或更新（传 id 时更新）论文的理论与因果机制模型（X → M1 → M2 → Y、适用边界条件、竞争性解释排他逻辑与经验案例）。写入前必须先调用 get_reading_guide("theory") 并向用户展示因果链与竞争性解释摘要征得同意。成功后状态推进到 theory_done。',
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
          `已${res.created ? '创建' : '更新'}理论模型（草稿，待用户审核）。下一步可调用 get_reading_guide("style") 抽取去事实化文法卡片。`,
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
        '批量校验并保存（1..30 张）去事实化学术文法与修辞卡片。服务端会对每张卡片逐条执行：① original_excerpt 在 excerpt_pdf_page（或相邻页）正文/页下注中连续逐字匹配（禁止用省略号删节中间词句）；② abstract_skeleton 至少含一个 [语义占位符] 且检查是否残留案例专有名词；③ rhetorical_move 须为 active 词条。校验通过的卡片直接入库，失败项在 results 中逐条返回原因（含正确页码或目标页邻近片段提示）以便修正重提。≥1 张入库后论文状态推进到 style_done。',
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
        const notes: string[] = [`成功保存 ${batchRes.saved_count} 张文法卡片（草稿，待用户审核）。`];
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
      title: '打标签',
      description:
        '为论文添加受控标签（只能使用 active 词条；可用名称或别名）。词表中没有的标签会被列出，请先征询用户再用 propose_term 提议。',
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
        if (!term) problems.push({ ...t, reason: '词表中不存在' });
        else if (term.status !== 'active') problems.push({ ...t, reason: `词条状态为 ${term.status}，尚不可用` });
        else resolved.push(term.id);
      }
      const actor = actorOf(ctx, a);
      await addPaperTags(db, a.paper_id, [...new Set(resolved)], actor);
      await touchSession(db, a.session_id, a.paper_id);
      return ok(
        { added: resolved.length, problems, current_tags: await listPaperTags(db, a.paper_id) },
        problems.length ? '部分标签未添加，见 problems。如确需新词条，请先征询用户再 propose_term。' : '标签已添加（草稿，待用户审核）。',
      );
    },
  );

  server.registerTool(
    'add_note',
    {
      title: '记录笔记/意见',
      description:
        '记录用户在对话中给出的意见、更正、疑问（author="user"，请尽量保留原话），或你自己的重要观察（author="ai"）。可挂在论文、理论模型、文法卡片、期刊、词条、会话上，或作为通用笔记。',
      inputSchema: {
        target_type: z.enum(NOTE_TARGETS),
        target_id: z.string().max(64).optional().describe('目标 ID；general 类型可省略'),
        author: z.enum(['user', 'ai']),
        kind: z.enum(NOTE_KINDS).default('opinion').describe('opinion=意见，correction=更正，question=疑问，insight=洞见'),
        content: z.string().trim().min(1).max(20000),
        ...writeMeta,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) => {
      if (a.target_type !== 'general' && !a.target_id) return fail('除 general 外，target_id 必填。');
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
        { target_type: a.target_type, target_id: targetId, author: a.author, kind: a.kind, content: a.content, session_id: a.session_id },
        actorOf(ctx, a),
      );
      if (touchPaperId) await touchSession(db, a.session_id, touchPaperId);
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

  // ----- 会话 --------------------------------------------------------------

  server.registerTool(
    'start_session',
    {
      title: '开始阅读会话',
      description: '开始一次阅读或写作协同会话，返回 session_id、上一次会话的总结与遗留问题、当前各阶段待处理队列。请先向用户复述遗留问题。',
      inputSchema: {
        goal: z.string().trim().max(2000).optional().describe('本次会话目标'),
        paper_ids: z.array(z.string().max(64)).max(50).optional(),
        client: writeMeta.client,
        model: writeMeta.model,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) => {
      const last = await lastEndedSession(db);
      const id = await startSession(db, a.goal ?? null, a.paper_ids ?? [], actorOf(ctx, a));
      const queue = await db
        .prepare(`SELECT status, count(*) AS n FROM papers WHERE status != 'reviewed' GROUP BY status`)
        .all<{ status: string; n: number }>();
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
      title: '目标期刊对齐与去 AI 味深度润色',
      description: '调取目标期刊风格档案与去事实化句法卡，在不改动作者原创观点与史实的前提下消除翻译腔与总分总 AI 套话。',
      argsSchema: {
        draft_text: z.string().describe('待润色的论文段落初稿'),
        target_journal: z.string().describe('目标对齐期刊（如“世界经济与政治”“国际政治科学”“外交评论”）'),
        section_type: z.string().optional().describe('所属模块，如 introduction / literature_review / theory_framework / case_tracing / conclusion'),
      },
    },
    async ({ draft_text, target_journal, section_type }) => ({
      description: `对齐《${target_journal}》语域并消除 AI 套话与翻译腔`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `请将下方初稿对齐《${target_journal}》的学术书面语语域进行深度润色${section_type ? `（所属模块：${section_type}）` : ''}：

1. 先调用 \`get_journal_profile(journal="${target_journal}")\` 与 \`fetch_style_cards(journal="${target_journal}"${section_type ? `, section_type="${section_type}"` : ''})\`；
2. **保留我初稿中的全部核心论点、概念与经验事实**，严禁掺入句法卡原句中的他人事实；
3. 彻底剔除生硬的“首先/其次/最后”“值得注意的是”“总而言之”及西式长定语翻译腔，改用目标期刊凝练、克制、因果咬合的学术推进句式；若初稿引用了库内文献，调用 \`verify_citation(target_journal="${target_journal}")\` 核对页码与注释体例；
4. 给出润色后文本，并用 2–3 条简短说明点出关键句法调整理由。

【待润色初稿】
${draft_text}

---
${GUIDES.writing}`,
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
