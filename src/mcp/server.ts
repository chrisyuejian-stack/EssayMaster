import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Actor, Env } from '../env';
import { findJournalByName, listJournals } from '../db/journals';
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
  listNotes,
  startSession,
  upsertAnalysis,
} from '../db/reading';
import { corpusOverview, searchFulltext } from '../db/search';
import { addPaperTags, createTerm, findTerm, listPaperTags, listTerms } from '../db/taxonomy';
import { analysisSchema, bibliographicPatchSchema } from '../schemas';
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
} from '../shared/constants';
import type { PaperStatus } from '../shared/constants';
import { GUIDE_STAGES, GUIDES } from './guides';

export const SERVER_VERSION = '0.1.0';

const INSTRUCTIONS = `EssayMaster：国际关系（中文 CSSCI / 英文 SSCI）论文资料库。服务器只存储、校验与检索，阅读与抽取由你（AI 客户端）在对话中完成，并随时征询用户。
开始工作前请先调用 get_reading_guide("overview") 阅读工作总则；处理某一阶段前调用对应阶段的规范（如 "triage"）。
典型流程：start_session → corpus_overview / list_papers → get_paper_dossier → read_paper_pages（每次 ≤${MAX_PAGES_PER_READ} 页）→ 向用户展示草稿并征询 → save_triage / tag_paper → add_note 记录用户意见 → end_session。
AI 写入的内容均为草稿，由用户在 Web 后台审核认可。`;

interface Ctx {
  env: Env;
  /** 令牌名称，作为默认客户端名 */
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
  client: z.string().trim().max(40).optional().describe('客户端名称，如 codex / claude / antigravity；缺省为令牌名称'),
  model: z.string().trim().max(80).optional().describe('你的模型名称，如 gpt-6.3-astra；强烈建议填写'),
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

const NEXT_STEP: Record<PaperStatus, string> = {
  uploaded: '文本尚未入库，需用户在 Web 后台重新上传或提取文本。',
  text_ready: '下一步：分拣。调用 get_reading_guide("triage")。',
  triaged: '下一步：理论与因果机制抽取（P2 开放，当前可讨论并用 add_note 记录）。',
  theory_done: '下一步：文法与修辞卡片抽取（P2 开放）。',
  style_done: '等待用户审核。',
  reviewed: '已审核完成。',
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
      description: '返回文库统计：各状态论文数、按期刊与级别分布、常用标签、待审核数量、最近入库论文与最近活动。',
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
      description: '列出已登记期刊（CSSCI / CSSCI 扩展版 / SSCI 等）及库内论文数。期刊是一级分类：不同期刊的结构与文法偏好不同。',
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
          })),
      );
    },
  );

  server.registerTool(
    'get_paper_dossier',
    {
      title: '论文档案',
      description: '返回单篇论文的完整档案：题录、分拣分析（含审核状态）、标签、笔记（含用户意见）、分页文本质量，以及下一步建议。不含全文。',
      inputSchema: { paper_id: z.string().max(64) },
      annotations: { readOnlyHint: true },
    },
    async ({ paper_id }) => {
      const paper = await getPaper(db, paper_id);
      if (!paper) return fail(`论文 ${paper_id} 不存在。`);
      const [analysis, tags, notes, quality, counts] = await Promise.all([
        getAnalysis(db, paper_id),
        listPaperTags(db, paper_id),
        listNotes(db, { target_type: 'paper', target_id: paper_id, limit: 50 }),
        pageQualitySummary(db, paper_id),
        db
          .prepare(
            `SELECT (SELECT count(*) FROM theory_models WHERE paper_id = ?1) AS theory_models,
                    (SELECT count(*) FROM style_cards WHERE paper_id = ?1) AS style_cards`,
          )
          .bind(paper_id)
          .first<{ theory_models: number; style_cards: number }>(),
      ]);
      const { r2_key: _r2, file_sha256: _sha, ...bib } = paper;
      return ok({
        paper: { ...bib, status_label: PAPER_STATUS_LABELS[paper.status] },
        analysis,
        tags,
        notes,
        page_quality: quality,
        counts,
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
        '在所有论文（或指定论文/期刊）的正文与页下注中检索，返回命中片段、PDF 页码与印刷页码。多个检索词用空格分隔（AND）。每个词 ≥3 字时使用全文索引，较短的词退化为逐页扫描。',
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

  // ----- 阅读规范与词表 ----------------------------------------------------

  server.registerTool(
    'get_reading_guide',
    {
      title: '阅读与抽取规范',
      description:
        '返回指定阶段的阅读与抽取规范（Markdown）。overview=工作总则（首次使用必读），triage=分拣，theory=理论机制，style=文法卡片，journal_profile=期刊档案，writing=写作支持。',
      inputSchema: { stage: z.enum(GUIDE_STAGES) },
      annotations: { readOnlyHint: true },
    },
    async ({ stage }) => ({ content: [{ type: 'text', text: GUIDES[stage] }] }),
  );

  server.registerTool(
    'get_taxonomy',
    {
      title: '受控词表',
      description: '返回受控词表（子领域、理论流派、研究方法、修辞动作、区域国别、议题），含别名与使用次数。打标签只能使用 active 词条。',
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
      description: '向受控词表提议新词条（状态为 proposed，须用户在后台批准后才能用于打标签）。提议前务必先征得用户同意。',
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

  // ----- 写入 --------------------------------------------------------------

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

      // 章节大纲页码校验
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

      // 记录题录的前后变化，避免静默覆盖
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
        '记录用户在对话中给出的意见、更正、疑问（author="user"，请尽量保留原话），或你自己的重要观察（author="ai"）。可挂在论文、期刊、词条、会话上，或作为通用笔记。',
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
      if (a.target_type === 'paper' && !(await getPaper(db, a.target_id!))) return fail(`论文 ${a.target_id} 不存在。`);
      const id = await addNote(
        db,
        { target_type: a.target_type, target_id: a.target_id, author: a.author, kind: a.kind, content: a.content, session_id: a.session_id },
        actorOf(ctx, a),
      );
      if (a.target_type === 'paper') await touchSession(db, a.session_id, a.target_id!);
      return ok({ id }, '已记录。');
    },
  );

  // ----- 会话 --------------------------------------------------------------

  server.registerTool(
    'start_session',
    {
      title: '开始阅读会话',
      description: '开始一次阅读会话，返回 session_id、上一次会话的总结与遗留问题、当前待处理队列。请先向用户复述遗留问题。',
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
        .prepare(`SELECT status, count(*) AS n FROM papers WHERE status IN ('text_ready', 'triaged', 'uploaded') GROUP BY status`)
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

  return server;
}

/** 无状态 Streamable HTTP：每个请求新建 server + transport。 */
export async function handleMcpRequest(request: Request, ctx: Ctx): Promise<Response> {
  const server = buildServer(ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}
