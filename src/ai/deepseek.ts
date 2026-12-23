import { z } from 'zod';
import type { Actor, Env } from '../env';
import { FACETS, SECTION_TYPES } from '../shared/constants';
import type { AnalysisInput, BibliographicPatch } from '../schemas';
import { listJournals, resolveJournal } from '../db/journals';
import { advanceStatus, getPaper, updatePaper, type PageRow } from '../db/papers';
import { getAnalysis, upsertAnalysis } from '../db/reading';
import { addPaperTags, createTerm, findTerm, listTerms } from '../db/taxonomy';

export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-v4-pro';
const DEEPSEEK_ENDPOINT = 'https://api.deepseek.com/chat/completions';

export interface DeepSeekUsage {
  model: string;
  reasoning_effort: 'max';
  prompt_tokens?: number;
  completion_tokens?: number;
  reasoning_tokens?: number;
  reasoning_chars: number;
}

export class DeepSeekError extends Error {
  constructor(
    message: string,
    public status = 502,
    public code = 'deepseek_error',
  ) {
    super(message);
  }
}

export function getDeepSeekStatus(env: Env) {
  const key = env.DEEPSEEK_API_KEY?.trim();
  const model = env.DEEPSEEK_MODEL?.trim() || DEFAULT_DEEPSEEK_MODEL;
  return {
    configured: Boolean(key),
    model,
    thinking: true,
    reasoning_effort: 'max' as const,
  };
}

function stripJsonFence(raw: string): string {
  let s = raw.trim();
  if (s.startsWith('```')) {
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  return s;
}

/**
 * 调用 DeepSeek 官方旗舰模型（默认 deepseek-v4-pro），强制开启 thinking + reasoning_effort="max"。
 * 内部使用 SSE 流式读取以避免深度思考阶段上游连接空闲超时，最终校验并返回结构化 JSON。
 */
async function callDeepSeekJson<T>(
  env: Env,
  systemPrompt: string,
  userPrompt: string,
  schema: z.ZodType<T>,
  opts: { maxTokens?: number } = {},
): Promise<{ data: T; usage: DeepSeekUsage }> {
  const apiKey = env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) {
    throw new DeepSeekError('服务器尚未配置 DEEPSEEK_API_KEY', 503, 'deepseek_not_configured');
  }
  const model = env.DEEPSEEK_MODEL?.trim() || DEFAULT_DEEPSEEK_MODEL;

  let lastErr: Error | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(DEEPSEEK_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        thinking: { type: 'enabled' },
        reasoning_effort: 'max',
        response_format: { type: 'json_object' },
        max_tokens: opts.maxTokens ?? 32768,
        stream: true,
      }),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new DeepSeekError(`DeepSeek API 错误 (${res.status}): ${errText.slice(0, 400)}`, 502, 'deepseek_upstream_error');
    }
    if (!res.body) {
      throw new DeepSeekError('DeepSeek API 返回空流', 502, 'deepseek_empty_stream');
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let content = '';
    let reasoningChars = 0;
    let promptTokens: number | undefined;
    let completionTokens: number | undefined;
    let reasoningTokens: number | undefined;

    const processLine = (line: string) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) return;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      try {
        const chunk = JSON.parse(payload) as {
          choices?: { delta?: { content?: string | null; reasoning_content?: string | null } }[];
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            completion_tokens_details?: { reasoning_tokens?: number };
          };
        };
        const delta = chunk.choices?.[0]?.delta;
        if (delta?.reasoning_content) reasoningChars += delta.reasoning_content.length;
        if (delta?.content) content += delta.content;
        if (chunk.usage) {
          promptTokens = chunk.usage.prompt_tokens;
          completionTokens = chunk.usage.completion_tokens;
          reasoningTokens = chunk.usage.completion_tokens_details?.reasoning_tokens;
        }
      } catch {
        // 忽略个别非 JSON keepalive 行
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const ln of lines) processLine(ln);
    }
    buf += decoder.decode();
    if (buf.trim()) {
      for (const ln of buf.split('\n')) processLine(ln);
    }

    const cleaned = stripJsonFence(content);
    if (!cleaned) {
      lastErr = new DeepSeekError('DeepSeek 返回了空白 JSON 内容', 502, 'deepseek_blank_json');
      continue;
    }

    try {
      const rawJson: unknown = JSON.parse(cleaned);
      const parsed = schema.safeParse(rawJson);
      if (!parsed.success) {
        lastErr = new DeepSeekError(
          `DeepSeek JSON 结构不符合要求: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
          502,
          'deepseek_schema_mismatch',
        );
        continue;
      }
      return {
        data: parsed.data,
        usage: {
          model,
          reasoning_effort: 'max',
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          reasoning_tokens: reasoningTokens,
          reasoning_chars: reasoningChars,
        },
      };
    } catch (e) {
      lastErr = new DeepSeekError(`DeepSeek 返回的 JSON 解析失败: ${e instanceof Error ? e.message : String(e)}`, 502, 'deepseek_invalid_json');
    }
  }

  throw lastErr ?? new DeepSeekError('DeepSeek 调用失败', 502);
}

// ---------------------------------------------------------------------------
// 1. 题录精准抽取（上传预填 + 存量论文题录修复）
// ---------------------------------------------------------------------------

export const extractMetaRequestSchema = z.object({
  page_count: z.number().int().min(1).max(2000),
  detected_offset: z
    .object({
      value: z.number().int().nullable(),
      votes: z.number().int().optional(),
      candidates: z.number().int().optional(),
    })
    .optional(),
  sample_pages: z
    .array(
      z.object({
        pdf_page: z.number().int().min(1),
        detected_page_number: z.number().int().nullable().optional(),
        header_text: z.string().max(4000).optional(),
        body_text: z.string().max(50000),
        footnote_text: z.string().max(30000).optional(),
      }),
    )
    .min(1)
    .max(8),
});
export type ExtractMetaRequest = z.infer<typeof extractMetaRequestSchema>;

const coerceTierValue = (v: unknown) => {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') return 'OTHER';
  const s = v.trim().toUpperCase();
  if (!s) return null;
  if (s === 'CSSCI_EXT' || s.includes('扩展')) return 'CSSCI_EXT';
  if (s === 'CSSCI' || s.startsWith('CSSCI')) return 'CSSCI';
  if (s === 'SSCI' || s.startsWith('SSCI')) return 'SSCI';
  return 'OTHER';
};

const coerceLangValue = (v: unknown): 'zh' | 'en' | undefined => {
  if (typeof v !== 'string') return undefined;
  const s = v.trim().toLowerCase();
  if (s.startsWith('en') || s === '英文') return 'en';
  if (s.startsWith('zh') || s === 'cn' || s === '中文') return 'zh';
  return undefined;
};

const journalTierOptSchema = z.preprocess(coerceTierValue, z.enum(['CSSCI', 'CSSCI_EXT', 'SSCI', 'OTHER']).nullable().optional());

const optTrimmedStr = (max: number) =>
  z.preprocess((v) => {
    if (v === null || v === undefined) return null;
    const s = String(v).trim();
    return s ? s.slice(0, max) : null;
  }, z.string().max(max).nullable().optional());

const coercePubYear = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) {
    const n = Math.trunc(v);
    return n >= 1900 && n <= 2100 ? n : null;
  }
  if (typeof v === 'string') {
    const m = v.match(/\b(19\d{2}|20\d{2}|2100)\b/);
    if (m?.[1]) return Number(m[1]);
  }
  return null;
};

const coerceOffsetInt = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.trim()) : NaN;
  if (!Number.isFinite(n)) return null;
  const t = Math.trunc(n);
  return t >= -5000 && t <= 5000 ? t : null;
};

const coerceAuthorsArray = (v: unknown): { name: string; affiliation?: string | null }[] => {
  if (v === null || v === undefined || v === '') return [];
  if (typeof v === 'string') {
    const s = v.trim();
    return s ? [{ name: s.slice(0, 100) }] : [];
  }
  if (!Array.isArray(v)) return [];
  const out: { name: string; affiliation?: string | null }[] = [];
  for (const item of v) {
    if (typeof item === 'string') {
      const name = item.trim().slice(0, 100);
      if (name) out.push({ name });
    } else if (item && typeof item === 'object' && 'name' in item) {
      const rawName = (item as { name?: unknown }).name;
      const rawAff = (item as { affiliation?: unknown }).affiliation;
      const name = rawName == null ? '' : String(rawName).trim().slice(0, 100);
      const affiliation = rawAff == null ? null : String(rawAff).trim().slice(0, 300) || null;
      if (name) out.push({ name, affiliation });
    }
    if (out.length >= 30) break;
  }
  return out;
};

const coerceKeywordsArray = (v: unknown): string[] => {
  if (v === null || v === undefined || v === '') return [];
  const rawList =
    typeof v === 'string'
      ? v.split(/[;；,，]\s*/)
      : Array.isArray(v)
        ? v.map((x) => (x == null ? '' : String(x)))
        : [];
  return rawList
    .map((k) => k.trim().slice(0, 60))
    .filter(Boolean)
    .slice(0, 30);
};

export const aiMetaResponseSchema = z.object({
  title: z.preprocess((v) => (v == null ? '' : String(v).trim().slice(0, 500)), z.string().min(1).max(500)),
  subtitle: optTrimmedStr(500),
  title_en: optTrimmedStr(500),
  authors: z.preprocess(
    coerceAuthorsArray,
    z
      .array(
        z.object({
          name: z.string().trim().min(1).max(100),
          affiliation: z.string().trim().max(300).nullable().optional(),
        }),
      )
      .max(30),
  ),
  journal_id: optTrimmedStr(64),
  journal_hint: optTrimmedStr(200),
  journal_name_en: optTrimmedStr(200),
  journal_tier: journalTierOptSchema,
  pub_year: z.preprocess(coercePubYear, z.number().int().min(1900).max(2100).nullable().optional()),
  volume: z.union([z.string(), z.number()]).nullable().optional(),
  issue: z.union([z.string(), z.number()]).nullable().optional(),
  page_start: z.union([z.string(), z.number()]).nullable().optional(),
  page_end: z.union([z.string(), z.number()]).nullable().optional(),
  printed_page_offset: z.preprocess(coerceOffsetInt, z.number().int().min(-5000).max(5000).nullable().optional()),
  doi: optTrimmedStr(200),
  clc_code: optTrimmedStr(100),
  fund: optTrimmedStr(2000),
  keywords: z.preprocess(coerceKeywordsArray, z.array(z.string().trim().min(1).max(60)).max(30)),
  abstract: optTrimmedStr(20000),
  language: z.preprocess((v) => coerceLangValue(v) ?? 'zh', z.enum(['zh', 'en'])),
});

const normOptStr = (v: string | number | null | undefined): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s : null;
};

export async function extractMetaWithDeepSeek(env: Env, req: ExtractMetaRequest) {
  const journals = await listJournals(env.DB);
  const journalTable = journals
    .map((j) => `${j.id} | ${j.name_zh}${j.name_en ? ` (${j.name_en})` : ''} | ${j.language} | ${j.tier}`)
    .join('\n');

  const systemPrompt = `你是国际关系与人文社科领域（中文 CSSCI 源刊/扩展版、英文 SSCI/SCI 期刊及政府/智库战略报告）的资深文献编目专家。
请根据用户提供的 PDF 关键采样页提取文本，精确识别文献题录元数据，并仅以 JSON（json_object）格式输出。

### 核心抽取与纠错规则
1. **主标题与副标题（title / subtitle）**：
   - 仔细合并因排版折行被拆成多行的长标题；剔除标题上附带的星号或注号（如 *、∗、①）。
   - **英文期刊（如 ScienceDirect / Taylor & Francis / JSTOR）特别注意**：首页最顶部常见 \`Contents lists available at ScienceDirect\`、刊名横幅（如 \`Acta Astronautica\` / \`Space Policy\`）与 \`journal homepage:...\`，**刊名横幅绝不是论文标题**！必须取横幅下方真正的论文标题作为 title。
   - 中文破折号（——、—）或英文冒号（\`: \`）之后的副标题单独放入 subtitle（去掉开头的破折号或冒号），不要重复留在 title 中。
   - 中文论文若末页附有本文对应的英文标题（注意排除同刊其他文章的英文摘要合集），填入 title_en；英文文献的 title_en 填 null。
2. **作者与单位（authors，必输出数组，无则 []，严禁填 null）**：
   - 中文多位作者即使正文中“韩隽赵航”“高程董青青”缺失空格，也须对照【作者简介】或首页脚注拆分为独立作者；从单行简介（如“贾庆国，全国政协常委，北京大学国际关系学院教授”）准确提取姓名与单位职称。
   - 英文多位作者需去除姓名右上角的字母/星号上标（如 \`Alessandro Paravano a,*\` → \`name: "Alessandro Paravano"\`），并根据首页 \`a, b, c\` 机构地址列表或页脚通讯地址一一匹配填入各自的 \`affiliation\`。
   - **政府机构 / 国际组织 / 智库报告（如 NASA、RAND、CRS、CSIS、UN 等无个人署名文献）**：将发布机构名称作为机构作者填入 \`authors\`（例如 \`[{"name": "National Aeronautics and Space Administration (NASA)", "affiliation": "Low Earth Orbit Microgravity Strategy Team"}]\`），绝不要留空。
3. **发表期刊（journal_id / journal_hint）——严禁张冠李戴、严禁把机构报告当期刊**：
   - **若是期刊/杂志文章**：只能根据**本文自身的页眉书眉、首页刊头横幅、版权行、DOI 期刊代码或首页致谢**判断发表期刊；**绝对禁止**把正文或参考文献里引用的其他期刊误判为本文发表期刊！优先在下方【已登记期刊目录】匹配 \`journal_id\`，不在目录中的真实期刊则 \`journal_id: null\` 并在 \`journal_hint\` 填写真实规范刊名（英文期刊如 \`"Acta Astronautica"\` 同时填 \`journal_hint\` 与 \`journal_name_en\`，\`journal_tier\` 按实情填 \`"SSCI"\` 或 \`"OTHER"\`）。
   - **若是政府机构战略文件、白皮书、智库报告、学位论文或工作论文（如 NASA 报告）**：它们**不是期刊**！此时 \`journal_id\`、\`journal_hint\`、\`journal_name_en\` **必须全部填 null**，严禁把发布机构缩写（如 \`"NASA"\`）填入 \`journal_hint\`！
4. **年、卷、期、页码与偏移（pub_year / volume / issue / page_start / page_end / printed_page_offset）**：
   - 中文期刊优先从页眉（如“2025年第12期”）识别 \`pub_year\` 与 \`issue\`；英文期刊注意区分卷号与期号（如 \`Acta Astronautica 228 (2025) 453–473\` 中 \`228\` 是 \`volume\`，\`pub_year: 2025\`，无期号则 \`issue: null\`，\`page_start: "453"\`，\`page_end: "473"\`；若采用电子文章号如 \`Space Policy 65 (2023) 101549\` 且内部页码为 1~14，则 \`volume: "65"\`，\`page_start: "1"\`，\`page_end: "14"\`，\`printed_page_offset: 0\`）。
   - 机构报告从封面、扉页、前言签署年份或正文时间锚点识别 \`pub_year\`。
   - \`printed_page_offset\` 定义为 \`正文印刷页码 - PDF页码\`（如 PDF 第 1 页印刷页码为 453，则 \`printed_page_offset = 452\`）。若中文期刊末页附有页码跳变的全刊英文摘要合集页，仍取正文偏移与本文自身结束页。无印刷页码则填 null。
5. **DOI、中图分类号、基金、关键词、摘要（keywords 必输出数组，无则 []，严禁填 null）**：
   - \`doi\`：以 \`10.\` 开头的标准 DOI（去掉 \`https://doi.org/\` 前缀与内部排版空格），无则 null。
   - \`clc_code\`：中文论文中图分类号，英文文献或无分类号填 null。
   - \`fund\`：中文基金项目或英文 \`Funding / Acknowledgments\` 中的资助项目说明，无则 null。
   - \`keywords\`：拆分为独立关键词字符串数组（中文粘连关键词按学术语义切开；英文 \`Keywords\` 按行或分号切开；**若原文为时评/笔谈/机构报告无关键词，必须输出空数组 \`[]\`，严禁输出 \`null\` 或自行编造关键词**）。
   - \`abstract\`：完整忠实提取中文【内容提要】/【摘要】或英文 \`Abstract / A B S T R A C T\`；对于无独立 Abstract 但有 \`Executive Summary\`（执行摘要）或 \`Foreword\` 的机构战略报告，提取执行摘要的核心概括段落填入 \`abstract\`；若确无摘要（如短篇时评）则填 null。

### 输出 JSON 示例（严格遵循以下键名，authors 与 keywords 永远为数组）
{
  "title": "国际主导话语转换的逻辑",
  "subtitle": "以南极为案例的考察",
  "title_en": null,
  "authors": [{ "name": "王婉潞", "affiliation": "南京大学国际关系学院助理研究员" }],
  "journal_id": "jn_zh_001",
  "journal_hint": "世界经济与政治",
  "journal_name_en": "World Economics and Politics",
  "journal_tier": "CSSCI",
  "pub_year": 2025,
  "volume": null,
  "issue": "12",
  "page_start": "78",
  "page_end": "105",
  "printed_page_offset": 77,
  "doi": "10.19422/j.cnki.wep.2025.12.004",
  "clc_code": "D815",
  "fund": "国家社会科学基金青年项目“极地全球治理与国家治理互动研究”（项目批准号：24CGJ045）的阶段性成果",
  "keywords": ["话语政治", "话语转换", "全球公共区域", "新疆域", "南极治理"],
  "abstract": "话语既能体现国际秩序的现状，也可以改造国际秩序……",
  "language": "zh"
}

### 【已登记期刊目录】（格式：id | 刊名 | 语言 | 级别；未列出的真实发表期刊仍须填写 journal_hint，非期刊报告须填 null）
${journalTable}`;

  const pagesBlock = req.sample_pages
    .map(
      (p) =>
        `=== [PDF 第 ${p.pdf_page} 页 / 共 ${req.page_count} 页 | 本地识别页码: ${p.detected_page_number ?? '无'}] ===\n` +
        (p.header_text ? `[页眉/页脚]\n${p.header_text}\n` : '') +
        `[正文]\n${p.body_text}\n` +
        (p.footnote_text ? `[页下注]\n${p.footnote_text}\n` : ''),
    )
    .join('\n');

  const userPrompt =
    `PDF 总页数：${req.page_count}\n` +
    `本地页码投票推算偏移：${req.detected_offset?.value ?? '未识别'}（一致页数 ${req.detected_offset?.votes ?? 0}/${req.detected_offset?.candidates ?? 0}）\n\n` +
    `${pagesBlock}\n\n请严格按规则输出 JSON：`;

  const { data, usage } = await callDeepSeekJson(env, systemPrompt, userPrompt, aiMetaResponseSchema, { maxTokens: 32768 });

  const actor: Actor = { actor: 'ai', client: 'deepseek', model: `${usage.model}:max` };
  const journalHintRaw = data.journal_hint?.replace(/[《》]/g, '').trim() || null;
  const resolved = await resolveJournal(
    env.DB,
    {
      journal_id: data.journal_id,
      name: journalHintRaw,
      name_en: data.journal_name_en,
      language: data.language,
      tier: data.journal_tier,
    },
    actor,
  );
  const journalId = resolved.journal?.id ?? null;
  const journalHint = resolved.journal?.name_zh ?? journalHintRaw;

  return {
    meta: {
      title: data.title.replace(/[*∗＊※†‡]+$/g, '').trim(),
      subtitle: normOptStr(data.subtitle)?.replace(/^[—\-–―:：]+/, '').trim() ?? null,
      title_en: normOptStr(data.title_en),
      authors: data.authors
        .map((a) => ({
          name: a.name.replace(/[*∗＊※†‡①-⑳]+|(?<=\S)\d+$/g, '').trim(),
          affiliation: normOptStr(a.affiliation),
        }))
        .filter((a) => a.name.length > 0),
      journal_id: journalId,
      journal_hint: journalHint,
      journal_name: resolved.journal?.name_zh ?? journalHint,
      journal_created: resolved.created,
      pub_year: data.pub_year ?? null,
      volume: normOptStr(data.volume),
      issue: normOptStr(data.issue),
      page_start: normOptStr(data.page_start),
      page_end: normOptStr(data.page_end),
      printed_page_offset: data.printed_page_offset ?? req.detected_offset?.value ?? null,
      doi:
        normOptStr(data.doi)
          ?.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '')
          .replace(/\s+/g, '') ?? null,
      clc_code: normOptStr(data.clc_code)?.replace(/\.\s+/g, '.') ?? null,
      fund: normOptStr(data.fund),
      keywords: data.keywords.map((k) => k.trim()).filter(Boolean),
      abstract: normOptStr(data.abstract),
      language: data.language,
    },
    journal_id: journalId,
    journal_name: resolved.journal?.name_zh ?? journalHint,
    journal_created: resolved.created,
    usage,
  };
}

/** 对已入库论文基于其存储的首尾页（封面报告自动扩展前 5 页）调用 DeepSeek 修复题录并写回 D1。 */
export async function fixPaperMetaWithDeepSeek(
  env: Env,
  paperId: string,
  hint?: { detected_offset?: ExtractMetaRequest['detected_offset']; sample_pages?: ExtractMetaRequest['sample_pages'] },
) {
  const paper = await getPaper(env.DB, paperId);
  if (!paper) throw new DeepSeekError('论文不存在', 404, 'not_found');

  let samplePages = hint?.sample_pages;
  if (!samplePages?.length) {
    const baseNums = [
      1,
      2,
      3,
      4,
      5,
      Math.max(1, paper.page_count - 1),
      paper.page_count,
    ].filter((p) => p >= 1 && p <= paper.page_count);
    const pageNums = [...new Set(baseNums)].sort((a, b) => a - b);
    const { results } = await env.DB.prepare(
      `SELECT pdf_page, printed_page, body_text, footnote_text FROM paper_pages
       WHERE paper_id = ? AND pdf_page IN (${pageNums.map(() => '?').join(',')}) ORDER BY pdf_page`,
    )
      .bind(paperId, ...pageNums)
      .all<PageRow>();
    if (!results.length) throw new DeepSeekError('该论文尚无分页文本，请先重提取 PDF', 400, 'no_pages');
    const p1Len = results.find((r) => r.pdf_page === 1)?.body_text.trim().length ?? 0;
    const p2Len = results.find((r) => r.pdf_page === 2)?.body_text.trim().length ?? 0;
    const sparseFront = p1Len + p2Len < 1200;
    const keepSet = new Set<number>(
      sparseFront
        ? pageNums
        : [1, 2, ...(paper.page_count >= 5 ? [3] : []), Math.max(1, paper.page_count - 1), paper.page_count],
    );
    samplePages = results
      .filter((r) => keepSet.has(r.pdf_page))
      .slice(0, 8)
      .map((r) => ({
        pdf_page: r.pdf_page,
        detected_page_number: r.printed_page && /^\d+$/.test(r.printed_page) ? Number(r.printed_page) : null,
        body_text: r.body_text.slice(0, 24000),
        footnote_text: r.footnote_text.slice(0, 14000),
      }));
  }

  const detectedOffset =
    hint?.detected_offset ??
    (paper.printed_page_offset !== null ? { value: paper.printed_page_offset, votes: paper.page_count, candidates: paper.page_count } : undefined);

  const { meta, usage } = await extractMetaWithDeepSeek(env, {
    page_count: paper.page_count,
    detected_offset: detectedOffset,
    sample_pages: samplePages,
  });

  const patch: BibliographicPatch = {
    title: meta.title || paper.title,
    subtitle: meta.subtitle,
    title_en: meta.title_en ?? paper.title_en,
    authors: meta.authors.length ? meta.authors : paper.authors,
    journal_id: meta.journal_id ?? paper.journal_id,
    pub_year: meta.pub_year ?? paper.pub_year,
    volume: meta.volume ?? paper.volume,
    issue: meta.issue ?? paper.issue,
    page_start: meta.page_start ?? paper.page_start,
    page_end: meta.page_end ?? paper.page_end,
    printed_page_offset: meta.printed_page_offset ?? paper.printed_page_offset,
    doi: meta.doi ?? paper.doi,
    clc_code: meta.clc_code ?? paper.clc_code,
    fund: meta.fund ?? paper.fund,
    keywords: meta.keywords.length ? meta.keywords : paper.keywords,
    abstract: meta.abstract ?? paper.abstract,
    language: meta.language,
  };

  const actor: Actor = { actor: 'ai', client: 'deepseek', model: `${usage.model}:max` };
  const changed = await updatePaper(env.DB, paperId, patch, actor);
  return {
    changed,
    meta,
    journal_id: meta.journal_id,
    journal_name: meta.journal_name,
    journal_created: meta.journal_created,
    usage,
  };
}

// ---------------------------------------------------------------------------
// 2. 全文深度初筛分拣（Triage + 受控词表打标 + 候选词条提议）
// ---------------------------------------------------------------------------

const facetSchema = z.preprocess((v) => (v === 'method' ? 'methodology' : v), z.enum(FACETS));
const sectionTypeSchema = z.preprocess(
  (v) => (typeof v === 'string' && (SECTION_TYPES as readonly string[]).includes(v) ? v : undefined),
  z.enum(SECTION_TYPES).optional(),
);
const coercePageInt = z.preprocess((v) => (typeof v === 'string' ? Number(v.trim()) : v), z.number().int().min(1));
const nullToEmptyArray = <T extends z.ZodTypeAny>(arrSchema: T) =>
  z.preprocess((v) => (v == null ? [] : v), arrSchema);

const aiTriageResponseSchema = z.object({
  core_question: z.string().trim().min(1).max(20000),
  core_argument: z.string().trim().min(1).max(20000),
  research_design: z.string().trim().min(1).max(20000),
  contributions: z.array(z.string().trim().min(1).max(1000)).min(1).max(10),
  limitations: optTrimmedStr(20000),
  section_outline: z
    .array(
      z.object({
        heading: z.string().trim().min(1).max(200),
        section_type: sectionTypeSchema,
        pdf_page_start: coercePageInt,
        pdf_page_end: coercePageInt,
      }),
    )
    .min(1)
    .max(60),
  tags: nullToEmptyArray(
    z
      .array(
        z.object({
          facet: facetSchema,
          name: z.string().trim().min(1).max(60),
        }),
      )
      .max(25),
  ),
  proposed_terms: nullToEmptyArray(
    z
      .array(
        z.object({
          facet: facetSchema,
          name: z.string().trim().min(1).max(60),
          description: optTrimmedStr(500),
          aliases: nullToEmptyArray(z.array(z.string().trim().min(1).max(60)).max(10)),
        }),
      )
      .max(3),
  ),
  journal_name: optTrimmedStr(200),
  journal_name_en: optTrimmedStr(200),
  journal_language: z.preprocess((v) => (v == null ? null : (coerceLangValue(v) ?? null)), z.enum(['zh', 'en']).nullable().optional()),
  journal_tier: journalTierOptSchema,
});

export async function triagePaperWithDeepSeek(
  env: Env,
  paperId: string,
  opts: { overwrite_approved?: boolean; also_fix_meta?: boolean } = {},
) {
  const paper = await getPaper(env.DB, paperId);
  if (!paper) throw new DeepSeekError('论文不存在', 404, 'not_found');

  const existing = await getAnalysis(env.DB, paperId);
  if (existing?.review_status === 'approved' && !opts.overwrite_approved) {
    throw new DeepSeekError('该论文的分拣结果已被人工认可定稿，未覆盖（如需重跑请先改为草稿或传入 overwrite_approved）', 409, 'approved_protected');
  }

  const { results: pages } = await env.DB.prepare(
    'SELECT pdf_page, printed_page, body_text, footnote_text FROM paper_pages WHERE paper_id = ? ORDER BY pdf_page',
  )
    .bind(paperId)
    .all<PageRow>();
  if (!pages.length) throw new DeepSeekError('该论文尚无分页文本', 400, 'no_pages');

  let metaFixed: string[] = [];
  let journalCreatedFromMeta = false;
  if (opts.also_fix_meta) {
    const r = await fixPaperMetaWithDeepSeek(env, paperId);
    metaFixed = r.changed;
    journalCreatedFromMeta = Boolean(r.journal_created);
  }

  const journals = await listJournals(env.DB);
  const journalTable = journals
    .map((j) => `${j.id} | ${j.name_zh}${j.name_en ? ` (${j.name_en})` : ''} | ${j.language} | ${j.tier}`)
    .join('\n');

  const terms = await listTerms(env.DB, { statuses: ['active', 'proposed'] });
  const activeByFacet = new Map<string, string[]>();
  for (const t of terms) {
    if (t.status !== 'active') continue;
    const arr = activeByFacet.get(t.facet) ?? [];
    arr.push(t.aliases.length ? `${t.name}（别名: ${t.aliases.join('/')}）` : t.name);
    activeByFacet.set(t.facet, arr);
  }
  const vocabBlock = FACETS.map((f) => `- ${f}: ${(activeByFacet.get(f) ?? []).join('；') || '（暂无启用词条）'}`).join('\n');

  const systemPrompt = `你是国际关系与政治学领域的资深 CSSCI/SSCI 审稿人与学术文献解构专家。
请通读用户提供的整篇学术论文全文（含每页页下注），按照最高学术标准完成阶段一“深度初筛分拣（Triage）”，并仅以 JSON（json_object）格式输出。宁精勿滥、严格忠实原文。

### 各字段学术规范
1. **core_question（研究问题与困惑 Puzzle）**：
   - 用 1~2 句凝练的学术语言写出作者试图解释的**经验困惑（empirical puzzle）或理论张力**（最好保留“为什么在……条件下，……却呈现出……而非……”式的因果张力）。严禁写成主题词堆砌或泛泛的背景介绍。
2. **core_argument（核心论点与机制概览）**：
   - 用 2~4 句完整概括作者的回答：核心自变量/条件组合、关键中介传导机制（X 如何经由 M 导致 Y）、适用边界以及核心结论。涉及核心概念时严格沿用作者原文术语。
3. **research_design（研究设计）**：
   - 明确说明研究方法（如过程追踪、比较案例研究、单案例纵深考察、QCA、面板计量、形式博弈模型、话语分析等）、分析层次/单位、案例选择逻辑（如最相似/最不同体系设计、关键案例、极端案例）及经验材料/时间跨度。
4. **contributions（作者自称的学术贡献）**：
   - 逐条列出作者在引言或结论中**明确自称**的理论推进、概念创新或经验贡献（2~4 条）。不要掺入你的外部吹捧。
5. **limitations（局限与边界观察）**：
   - 先写作者在文中自述的研究局限或适用边界；接着补充 1~2 点你在深度审读中发现的机制缺环、内生性/案例选择偏误或竞争性解释遗漏，你的审读补充必须以“（阅读观察）”开头标明。
6. **section_outline（全文结构大纲与 PDF 页码锚定）**：
   - 覆盖全文（从第 1 页到第 ${paper.page_count} 页），列出所有一级章节标题（理论框架或长案例分析可列重要二级标题）。
   - heading 保留原文序号与标题（如“一、问题的提出”“二、既有研究及其不足”）。
   - section_type 只能从以下枚举中选取：${SECTION_TYPES.join(' | ')}。
   - pdf_page_start 与 pdf_page_end 必须是 **PDF 页码**（取值范围 1 ~ ${paper.page_count}，不是印刷页码！相邻章节同页交接时页码可重叠）。
7. **tags（受控词表打标）**：
   - facet 只能取：${FACETS.join(' | ')}；name 只能从下方【启用受控词表】中精确选择已存在的词条名称：
     - subfield（子领域）：必选 1~2 个；
     - paradigm（理论流派）：0~2 个（仅当作者明确依托或核心对话该流派时才打，不硬套）；
     - methodology（研究方法）：必选 1~2 个；
     - rhetorical_move（修辞动作）：选出本文在引言/综述/机制论证中最值得示范的 1~3 个修辞动作（可选）；
     - region（区域国别）、topic（议题）：若现有启用词表中有贴切词条则选。
8. **proposed_terms（提议新增受控词条，最多 3 个）**：
   - 仅当现有词表确实缺失本文最核心的理论流派（paradigm）、区域国别（region）或核心研究议题（topic），且该词条具有跨文献复用价值（不要把仅此一篇自造的狭隘词组提议为通用词条）时，在 proposed_terms 中提议（附 1 句简明学术定义与别名）。已存在于启用或待审词表中的词条绝不重复提议。
9. **发表期刊（journal_name / journal_name_en / journal_language / journal_tier）**：
   - 根据页眉、版权行、DOI 或首页致谢判断**本文自身**的发表期刊，填写真实刊名（不带书名号）。严禁把参考文献中的其他期刊当作本文发表期刊。
   - 若该刊已在下方【已登记期刊目录】中，沿用目录中的规范刊名；若不在目录中，仍填写真实刊名，系统将自动登记。无法判断时填 null，禁止填写“未知 / unknown / N/A”。
   - journal_language 取 zh 或 en；journal_tier 仅在有把握时填 CSSCI / CSSCI_EXT / SSCI / OTHER。

### 输出 JSON 示例（严格遵循以下键名）
{
  "core_question": "在大国技术竞争加剧的背景下，资源受限的国家为何以及在何种条件下会主动放弃已投入巨资的既有战略技术路线，转向其他新兴路线？",
  "core_argument": "作者从政策终止视角构建“政策再评估—议题联盟重组”两阶段分析框架，指出国家对特定技术的“地位敏感性”与技术自身的“资产专用性”共同决定了退出行为……",
  "research_design": "比较案例研究结合过程追踪；选取美国 5G 技术路线调整、日本 DRAM 产业政策退出与欧盟伽利略卫星导航系统三个具有变量差异的典型大国技术竞争案例……",
  "contributions": [
    "将政策终止理论引入国际技术竞争研究，弥补了既有文献只关注技术投入扩张而忽视战略退出的盲区",
    "区分了退出意愿（地位敏感性）与退出可行性（资产专用性）两阶段微观政治机制"
  ],
  "limitations": "作者指出本文主要聚焦发达经济体在大国竞争中的战略性技术调整。（阅读观察）三个案例横跨不同历史时期与制度政体，国内产业游说制度差异对议题联盟重组的调节效应尚未充分剥离。",
  "section_outline": [
    { "heading": "内容提要", "section_type": "abstract", "pdf_page_start": 1, "pdf_page_end": 1 },
    { "heading": "一、问题的提出", "section_type": "introduction", "pdf_page_start": 2, "pdf_page_end": 5 },
    { "heading": "二、既有研究回顾", "section_type": "literature_review", "pdf_page_start": 5, "pdf_page_end": 9 }
  ],
  "tags": [
    { "facet": "subfield", "name": "国际政治经济学" },
    { "facet": "subfield", "name": "科技与国际关系" },
    { "facet": "methodology", "name": "比较案例" },
    { "facet": "methodology", "name": "过程追踪" }
  ],
  "proposed_terms": [
    { "facet": "topic", "name": "大国技术竞争", "description": "围绕关键新兴技术标准、供应链与创新主导权的国家间战略博弈", "aliases": ["科技竞争", "技术博弈"] }
  ],
  "journal_name": "世界经济与政治",
  "journal_name_en": "World Economics and Politics",
  "journal_language": "zh",
  "journal_tier": "CSSCI"
}

### 【已登记期刊目录】（未列出的真实发表期刊仍须填写 journal_name）
${journalTable}

### 【启用受控词表】
${vocabBlock}`;

  const fullText = pages
    .map(
      (p) =>
        `=== [PDF 第 ${p.pdf_page} 页${p.printed_page ? ` | 印刷页 ${p.printed_page}` : ''}] ===\n` +
        `${p.body_text}` +
        (p.footnote_text ? `\n[本页脚注]\n${p.footnote_text}` : ''),
    )
    .join('\n\n');

  const refreshed = opts.also_fix_meta ? ((await getPaper(env.DB, paperId)) ?? paper) : paper;
  const userPrompt =
    `论文题录：\n` +
    `- 标题：${refreshed.title}${refreshed.subtitle ? `——${refreshed.subtitle}` : ''}\n` +
    `- 作者：${refreshed.authors.map((a) => a.name).join('、') || '未知'}\n` +
    `- 期刊：${refreshed.journal_name ?? '未关联'}（${refreshed.pub_year ?? '?'}年第${refreshed.issue ?? '?'}期）\n` +
    `- PDF 总页数：${refreshed.page_count}（必须使用 1..${refreshed.page_count} 的 PDF 页码标注 section_outline）\n` +
    `- 关键词：${refreshed.keywords.join('；') || '无'}\n\n` +
    `以下是论文全文：\n\n${fullText}\n\n请严格按学术规范输出 JSON：`;

  const { data, usage } = await callDeepSeekJson(env, systemPrompt, userPrompt, aiTriageResponseSchema, { maxTokens: 32768 });

  const clampPage = (n: number) => Math.max(1, Math.min(refreshed.page_count, n));
  const outline = data.section_outline.map((s) => {
    const a = clampPage(s.pdf_page_start);
    const b = Math.max(a, clampPage(s.pdf_page_end));
    return {
      heading: s.heading,
      section_type: s.section_type,
      pdf_page_start: a,
      pdf_page_end: b,
    };
  });

  const analysisInput: AnalysisInput = {
    core_question: data.core_question,
    core_argument: data.core_argument,
    research_design: data.research_design,
    contributions: data.contributions,
    limitations: data.limitations ?? undefined,
    section_outline: outline,
  };

  const actor: Actor = { actor: 'ai', client: 'deepseek', model: `${usage.model}:max` };

  let journalCreated = journalCreatedFromMeta;
  let journalId = refreshed.journal_id;
  let journalName = refreshed.journal_name;
  if (!journalId) {
    const resolved = await resolveJournal(
      env.DB,
      {
        name: data.journal_name,
        name_en: data.journal_name_en,
        language: data.journal_language ?? refreshed.language,
        tier: data.journal_tier,
      },
      actor,
    );
    if (resolved.journal) {
      journalId = resolved.journal.id;
      journalName = resolved.journal.name_zh;
      journalCreated = journalCreated || resolved.created;
      await updatePaper(env.DB, paperId, { journal_id: journalId }, actor);
    }
  }

  await upsertAnalysis(env.DB, paperId, analysisInput, actor);
  await advanceStatus(env.DB, paperId, 'triaged', actor);

  const matchedTermIds: string[] = [];
  const appliedTags: { facet: string; name: string }[] = [];

  const createdProposals: { id: string; facet: string; name: string }[] = [];
  for (const pt of data.proposed_terms) {
    const exists = await findTerm(env.DB, pt.facet, pt.name);
    if (!exists) {
      const id = await createTerm(
        env.DB,
        {
          facet: pt.facet,
          name: pt.name,
          description: pt.description ?? null,
          aliases: pt.aliases,
        },
        'proposed',
        actor,
      );
      createdProposals.push({ id, facet: pt.facet, name: pt.name });
      matchedTermIds.push(id);
      appliedTags.push({ facet: pt.facet, name: pt.name });
    } else if (exists.status !== 'deprecated' && !matchedTermIds.includes(exists.id)) {
      matchedTermIds.push(exists.id);
      appliedTags.push({ facet: exists.facet, name: exists.name });
    }
  }

  for (const tg of data.tags) {
    const found = await findTerm(env.DB, tg.facet, tg.name);
    if (found && found.status !== 'deprecated' && !matchedTermIds.includes(found.id)) {
      matchedTermIds.push(found.id);
      appliedTags.push({ facet: found.facet, name: found.name });
    }
  }
  if (matchedTermIds.length) {
    await addPaperTags(env.DB, paperId, matchedTermIds, actor);
  }

  return {
    ok: true,
    paper_id: paperId,
    meta_fixed: metaFixed,
    applied_tags: appliedTags,
    proposed_terms: createdProposals,
    journal_id: journalId,
    journal_name: journalName,
    journal_created: journalCreated,
    usage,
  };
}
