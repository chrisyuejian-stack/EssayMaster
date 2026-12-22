# EssayMaster 设计文档（v0.4）

> 个人自用的学术文献库 + 远程 MCP 服务器，服务于中文国际关系 CSSCI 论文（兼容英文 SSCI）的深度阅读、分类标注与协同写作。
>
> 状态：**P1、P2 与 P3 均已实现并部署**（见 §15、§17）；P4 可选增强按后续实际需要决定。

---

## 0. 目标与核心原则

| 原则 | 含义 |
|---|---|
| **智能分工：DeepSeek 初筛 + 主力 AI 深度协同** | 可选由服务端 `deepseek-v4-pro`（`thinking` + `max`）完成题录精准修复与初筛分拣草稿；深度阅读、因果解构、去事实化文法提炼与写作均由客户端（GPT/Codex、Claude、Antigravity）在与用户的对话中经 MCP 协同完成。 |
| **人在回路** | AI 在关键节点必须征询用户意见；所有 AI 写入默认是"草稿"，经用户认可后才算定稿。 |
| **期刊是一等公民** | 期刊之间的结构、文法、修辞偏好差异是核心资产，所有卡片和档案都按期刊组织、可跨期刊对比。 |
| **引文可核查** | 原文按页存储并记录期刊印刷页码；AI 写入的原文摘录必须在指定页（或相邻页）正文或页下注中连续逐字匹配到。 |
| **代码与数据分离** | 代码在 GitHub；PDF、文本、卡片、笔记与 OAuth 状态全部只存在 Cloudflare（R2 + D1，零 KV 依赖），绝不进入 Git。 |
| **简单优先** | 不使用 Workflows、AI Search、Vectorize；语义检索留作后续可选项。 |

---

## 1. 架构总览

```mermaid
flowchart LR
  U["用户"] -- "账号密码登录 / 上传 PDF / 审核" --> WEB["Web 后台 (SPA)"]
  WEB -- "浏览器内：pdf.js 分栏与页下注提取 + Tesseract OCR 兜底" --> API["/api/*"]
  C["AI 客户端<br/>GPT/Codex · Claude · ChatGPT · Antigravity"] -- "MCP Streamable HTTP<br/>OAuth 2.1 (PKCE) 或静态令牌" --> MCP["/mcp"]
  U <-- "对话：确认、补充意见" --> C
  subgraph W["Cloudflare Worker (单一项目)"]
    API
    MCP
    AUTH["认证：登录会话 + OAuth 2.1 (DCR/CIMD) + 静态令牌"]
  end
  W --> R2["R2：原始 PDF"]
  W --> D1["D1：页文本 / 题录 / 分析 / 理论模型 / 文法卡 / 标签 / 笔记 / OAuth"]
```

### 1.1 代码与数据边界

| 内容 | 存放位置 |
|---|---|
| Worker 源码、前端源码、迁移脚本、阅读规范（reading guides）、种子数据（期刊表、初始词表） | GitHub：`chrisyuejian-stack/EssayMaster` |
| 原始 PDF | R2 |
| 分页文本、题录、分析结果、卡片、标签、笔记、日志、登录限流计数、令牌哈希 | D1 |
| OAuth 授权数据（P2） | KV |
| 密码哈希、会话签名密钥 | Worker Secrets（`wrangler secret put`） |

仓库通过 `.gitignore` 屏蔽 `*.pdf`、`.dev.vars`、`.wrangler/`、本地数据库导出文件等，防止误提交。

---

## 2. 技术栈

| 层 | 选型 | 说明 |
|---|---|---|
| 语言 | TypeScript（strict） | 前后端统一 |
| 运行时 | Cloudflare Workers | 单一 Worker，静态资源用 Workers Static Assets |
| 路由 | Hono | Workers 原生、轻量 |
| 参数校验 | zod | 同时生成 MCP 工具的输入 Schema |
| MCP | `@modelcontextprotocol/sdk`（`WebStandardStreamableHTTPServerTransport`，无状态 + JSON 响应） | Streamable HTTP；未使用 Agents SDK（其依赖与前端构建工具冲突，且无状态模式已够用） |
| OAuth | `@cloudflare/workers-oauth-provider` | 支持 CIMD 与（已弃用但兼容的）DCR、PKCE、RFC 9728 |
| 数据库 | D1（SQLite）+ FTS5（trigram 分词） | 中文全文检索 |
| 对象存储 | R2 | PDF 原件 |
| 前端 | Vite + Preact | 单页应用（hash 路由） |
| PDF 解析 | `pdfjs-dist` v6 | 浏览器端分页提取 |
| OCR | `tesseract.js` v7（chi_sim + eng） | 仅对无文字层/乱码页触发；语言包由浏览器从 CDN 下载 |
| 测试 | `scripts/smoke-test.mjs`（对本地 `wrangler dev` 做端到端检查）+ Vitest（在 Node 中用 pdf.js legacy 构建测试提取与题录识别） | vitest-pool-workers 与当前 vitest 版本冲突，暂不使用 |

---

## 3. 项目目录规划

```
EssayMaster/
├── docs/design.md                # 本文档
├── migrations/
│   ├── 0001_init.sql             # 全部表 + FTS5(trigram)
│   └── 0002_seed.sql             # 期刊与初始词表（由 scripts/gen-seed.mjs 生成）
├── guides/                       # AI 阅读规范（Markdown，打包进 Worker，经 get_reading_guide 提供）
├── src/
│   ├── index.ts                  # Worker 入口：/healthz、/mcp、/api/*、静态资源
│   ├── env.ts  schemas.ts  types.d.ts
│   ├── ai/deepseek.ts            # DeepSeek (deepseek-v4-pro · max 推理) 题录识别与全文分拣
│   ├── auth/auth.ts              # 密码校验、会话 Cookie、登录限流（D1）、静态令牌
│   ├── api/routes.ts             # Web 后台 REST（Hono）
│   ├── mcp/server.ts guides.ts   # MCP 工具注册与阅读规范
│   ├── db/                       # D1 数据访问层（papers/reading/search/taxonomy/journals/activity）
│   ├── lib/util.ts
│   └── shared/constants.ts       # 前后端共享常量与枚举
├── web/                          # 前端 SPA（Vite + Preact）
│   └── src/
│       ├── pages/                # 登录/看板/上传/论文（含批量重提取与分拣）/检索/期刊/词表/日志/设置
│       ├── lib/extract.ts        # pdf.js 提取、方正空格/URL/DOI 修复、上标归位、书眉与页码偏移、OCR
│       ├── lib/reprocess.ts      # 已入库论文原地重提取与 DeepSeek 修复
│       ├── lib/metadata.ts       # 本地兜底题录识别
│       └── components/ui.tsx
├── scripts/                      # gen-seed / hash-password / smoke-test / copy-pdfjs-assets
├── wrangler.jsonc  package.json  tsconfig.json  .gitignore
```

---

## 4. Cloudflare 资源与配置

| 绑定名 | 类型 | 用途 |
|---|---|---|
| `DB` | D1（`essaymaster-db`） | 主数据库 |
| `PAPERS` | R2（`essaymaster-papers`） | PDF 原件 |
| `ASSETS` | Static Assets | 前端构建产物（`web/dist`） |
| `OAUTH_KV` | KV | P2：OAuth Provider 存储（需为 API 令牌增加 KV 权限） |

| Secret / 变量 | 说明 |
|---|---|
| `ADMIN_USERNAME` | 登录用户名 |
| `ADMIN_PASSWORD_HASH` | PBKDF2-SHA256（10 万次迭代——Workers WebCrypto 上限，16 字节盐），由 `npm run hash-password` 生成 |
| `SESSION_SECRET` | 会话 Cookie 签名密钥 |
| `DEEPSEEK_API_KEY` | （可选）DeepSeek API 密钥；配置后默认锁定 `deepseek-v4-pro`（`thinking: enabled` + `reasoning_effort: "max"`）完成题录抽取与初筛分拣草稿 |

R2 键规则：`papers/{paper_id}/original.pdf`。单个 PDF 上限 90 MB（Workers 请求体上限 100 MB）。

容量估算：200 篇 × 40 页 × 约 5 KB 文本 ≈ 40 MB，远低于 D1 单库上限；PDF 约 200 × 平均 5 MB ≈ 1 GB，R2 成本可忽略。

---

## 5. 数据模型

### 5.1 通用约定

- 主键：ULID 文本（按时间可排序）。
- 时间：ISO 8601 文本（UTC）。
- JSON 字段以 TEXT 存储，写入前由 zod 校验。
- **溯源字段**（所有 AI 可写的实体都带）：
  - `created_by`：`user` | `ai`
  - `client`：如 `claude` / `chatgpt` / `codex` / `antigravity` / `web`
  - `model`：客户端自报的模型名（可空）
  - `review_status`：`draft` | `approved` | `rejected`
  - `created_at` / `updated_at` / `reviewed_at`

### 5.2 实体关系

```mermaid
erDiagram
  journals ||--o{ papers : "刊载"
  journals ||--o{ journal_profiles : "风格档案(多版本)"
  papers ||--o{ paper_pages : "分页文本"
  papers ||--o| paper_analysis : "分拣与论证"
  papers ||--o{ theory_models : "理论模型"
  papers ||--o{ style_cards : "文法卡片"
  papers ||--o{ paper_tags : "标签"
  taxonomy_terms ||--o{ paper_tags : ""
  taxonomy_terms ||--o{ style_cards : "修辞动作"
  reading_sessions ||--o{ notes : ""
  papers ||--o{ notes : ""
```

### 5.3 表定义（字段级）

**`journals` 期刊**

| 字段 | 说明 |
|---|---|
| `id`, `name_zh`, `name_en` | |
| `language` | `zh` / `en` |
| `tier` | `CSSCI` / `CSSCI_EXT`（扩展版）/ `SSCI` / `OTHER` |
| `tier_list_version` | 如 `CSSCI 2025-2026` |
| `group` | `theory`（理论/综合）/ `policy`（综合/政策）/ `area`（区域国别）/ `adjacent`（相关学科）——仅为初始分组 |
| `sponsor` | 主办单位 |
| `citation_style` | 注释体例说明（Markdown） |
| `submission_notes` | 投稿须知要点（Markdown） |

**`papers` 文献与题录**

| 字段 | 说明 |
|---|---|
| `id` | |
| `file_sha256` | **UNIQUE**，用于去重 |
| `title`, `title_en`, `subtitle` | |
| `authors` | JSON：`[{name, affiliation}]` |
| `journal_id` | FK → journals |
| `pub_year`, `volume`, `issue` | |
| `page_start`, `page_end` | 期刊印刷页码 |
| `doi`, `clc_code`（中图分类号）, `fund`（基金项目） | |
| `keywords` | JSON array |
| `abstract` | |
| `language` | |
| `page_count` | PDF 页数 |
| `printed_page_offset` | 印刷页码 = PDF 页码 + offset（整数；特殊情况用 `paper_pages.printed_page` 逐页覆盖） |
| `r2_key` | |
| `status` | 见 §7.1 状态机 |
| `status_updated_at`, `created_at`, `updated_at` | |

**`paper_pages` 分页文本**

| 字段 | 说明 |
|---|---|
| `paper_id`, `pdf_page` | 复合主键 |
| `printed_page` | 期刊印刷页码（文本，兼容罗马数字等） |
| `body_text` | 正文（已按阅读顺序排列） |
| `footnote_text` | 页下注 |
| `text_source` | `pdfjs` / `ocr` / `manual` |
| `quality` | `ok` / `garbled` / `ocr_low` / `empty` |

`paper_pages_fts`：FTS5 虚拟表（`tokenize='trigram'`），索引 `body_text` + `footnote_text`，通过触发器同步。

**`paper_analysis` 分拣与论证（每篇 0..1 条）**

| 字段 | 说明 |
|---|---|
| `paper_id` | PK / FK |
| `core_question` | 研究问题 |
| `core_argument` | 核心论点 |
| `research_design` | 研究设计与方法说明 |
| `contributions` | JSON：作者自称的贡献 |
| `limitations` | 局限与未解决问题 |
| `section_outline` | JSON：`[{heading, section_type, pdf_page_start, pdf_page_end}]`——后续抽文法卡片时按章节定位 |
| 溯源字段 | |

**`theory_models` 理论与因果机制（每篇 0..N 条）**

| 字段 | 说明 |
|---|---|
| `id`, `paper_id`, `label`（模型简称） | |
| `paradigm_term_id` | FK → taxonomy_terms（理论流派） |
| `literature_critique` | 作者如何梳理并批判既有文献盲区 |
| `independent_vars` | JSON：`[{name, description}]` |
| `mechanism_chain` | JSON：`[{step, description, evidence_pages: [pdf_page]}]` |
| `dependent_var` | |
| `scope_conditions` | 理论成立的边界条件 |
| `competing_explanations` | JSON：`[{explanation, proponents, how_ruled_out, evidence_pages}]` |
| `empirical_cases` | JSON：`[{case, period, role}]` |
| 溯源字段 | |

**`style_cards` 去事实化文法与修辞卡片**

| 字段 | 说明 |
|---|---|
| `id`, `paper_id` | |
| `journal_id` | 冗余存储，便于按期刊筛选 |
| `language` | |
| `section_type` | 枚举：`introduction` / `literature_review` / `theory_framework` / `research_design` / `case_tracing` / `quantitative_discussion` / `conclusion` / `footnote_debate` / `abstract` |
| `move_term_id` | FK → taxonomy_terms（facet = `rhetorical_move`） |
| `abstract_skeleton` | **核心字段**：去除具体国家/事件名词后的句法骨架，使用 `[宏观结构压力]`、`[单元层认知变量]`、`[传导机制]` 等占位符 |
| `original_excerpt` | 原文示范句（必须能在原文中逐字匹配到，见 §9） |
| `excerpt_pdf_page` | |
| `connectors` | JSON array：高频学术连接词与动词搭配 |
| `usage_notes` | 使用要点：如何避免翻译腔与 AI 套话 |
| 溯源字段 | |

`style_cards_fts`：FTS5（trigram），索引 `abstract_skeleton`、`connectors`、`usage_notes`。

**`taxonomy_terms` 受控词表**

| 字段 | 说明 |
|---|---|
| `id` | |
| `facet` | `subfield`（子领域）/ `paradigm`（理论流派）/ `methodology`（研究方法）/ `rhetorical_move`（修辞动作）/ `region`（区域国别）/ `topic`（议题） |
| `name`, `description` | |
| `parent_id` | 支持层级 |
| `aliases` | JSON：同义词，用于消除同义不同名 |
| `status` | `active` / `proposed`（AI 提议待用户确认）/ `deprecated` |
| 溯源字段 | |

**`paper_tags`**：`paper_id`, `term_id`, `source`（`user`/`ai`）, `review_status`；主键 (`paper_id`, `term_id`)。

**`journal_profiles` 期刊风格档案（多版本）**

| 字段 | 说明 |
|---|---|
| `id`, `journal_id`, `version`, `is_current` | |
| `based_on_paper_ids` | JSON：本版依据的论文 |
| `structure_patterns` | 常见篇章结构（Markdown） |
| `preferred_moves` | 偏好的修辞动作及频率 |
| `stylistic_traits` | 句法与语域特点 |
| `taboos` | 该刊不喜欢的写法 |
| `citation_format` | 注释与引用格式要点 |
| `summary` | 一段话概括 |
| 溯源字段 | |

**`notes` 笔记与意见**

| 字段 | 说明 |
|---|---|
| `id` | |
| `target_type` | `paper` / `theory_model` / `style_card` / `journal` / `term` / `session` / `general` |
| `target_id` | |
| `author` | `user`（用户原话）/ `ai`（AI 观察） |
| `kind` | `opinion` / `correction` / `question` / `insight` |
| `content` | |
| `session_id` | 可空 |
| `client`, `created_at` | |

**`reading_sessions` 阅读会话**

| 字段 | 说明 |
|---|---|
| `id`, `client`, `model` | |
| `started_at`, `ended_at` | |
| `paper_ids` | JSON |
| `summary` | 本次做了什么 |
| `decisions` | 用户做出的判断 |
| `open_questions` | 遗留问题（下次会话开头会读取） |

**`activity_log` 变更日志**：`id`, `ts`, `actor`（`user`/`ai`）, `client`, `model`, `action`（`create`/`update`/`approve`/`reject`/`delete`）, `entity_type`, `entity_id`, `diff`（JSON）。

**`api_tokens` 静态访问令牌**：`id`, `name`, `token_hash`（SHA-256）, `created_at`, `last_used_at`, `revoked_at`。令牌明文只在创建时显示一次。

---

## 6. PDF 入库流程（浏览器端，无 AI）

```mermaid
flowchart TD
  A["选择 PDF（可批量）"] --> B["计算 SHA-256，查重"]
  B -->|已存在| X["提示并跳过"]
  B --> C["pdf.js 逐页提取文本与坐标"]
  C --> D["分栏检测 → 按阅读顺序重排"]
  D --> E["按字号/位置分离页下注"]
  E --> F["清理知网水印与下载信息行"]
  F --> G{"页面质量检测"}
  G -->|无文字层 或 乱码比例过高| H["Tesseract.js OCR"]
  G -->|正常| I
  H --> I["解析首页题录：标题/作者/单位/摘要/关键词/基金/DOI/中图分类号"]
  I --> J["识别页眉页脚印刷页码 → 推算 offset"]
  J --> K["用户确认：期刊、题录、页码 offset"]
  K --> L["上传 PDF 至 R2 + 分页文本写入 D1"]
  L --> M["状态 = text_ready"]
```

要点：

- **乱码检测**：统计私有区字符、替换字符、非常用 CJK 比例；超过阈值的页走 OCR。知网部分 PDF 字体编码不规范，此类比扫描件更常见。
- **OCR 模型**：首次使用下载约 20 MB 语言包，浏览器缓存。
- **上传**：50 MB 以内单次请求即可（Workers 请求体上限 100 MB）；如遇限制再切换为 R2 分片上传。
- **页码 offset**：自动推算结果需用户确认；AI 在分拣阶段会再次核对。

---

## 7. AI 协同阅读流程

### 7.1 论文状态机

```mermaid
stateDiagram-v2
  [*] --> uploaded
  uploaded --> text_ready: 文本入库
  text_ready --> triaged: save_triage
  triaged --> theory_done: save_theory_model
  theory_done --> style_done: save_style_cards
  style_done --> reviewed: 用户审核通过
  reviewed --> [*]
  triaged --> text_ready: 驳回重做
  theory_done --> triaged: 驳回重做
  style_done --> theory_done: 驳回重做
```

### 7.2 一次典型会话

1. AI 调用 `start_session`，读取上次会话的遗留问题。
2. AI 调用 `corpus_overview` / `list_papers(status=text_ready)`，与用户商定本次处理哪几篇。
3. **分拣阶段**：`get_reading_guide("triage")` → 读首页与目录相关页 → 起草题录补全、研究问题、核心论点、章节大纲、标签建议 → **向用户展示并征询** → `save_triage`、`tag_paper`。
4. **理论阶段**：`get_reading_guide("theory")` → 按章节大纲分批读理论与案例部分（每批 5–10 页） → 起草理论模型 → **征询** → `save_theory_model`。
5. **文法阶段**：`get_reading_guide("style")` → 按章节读 → 起草 12–20 张卡片 → `save_style_cards`（服务器校验摘录与骨架，退回问题项） → 用户抽查。
6. 用户的意见随时通过 `add_note` 原话记录。
7. 某期刊累计 ≥5 篇已审核论文时，AI 提议更新期刊风格档案。
8. AI 调用 `end_session` 写入总结、决定与遗留问题。

### 7.3 必须征询用户的节点（写入阅读规范）

- 期刊归属、题录存疑，或印刷页码 offset 与自动推算不一致。
- 需要新增词表条目（只能以 `proposed` 状态提交）。
- 理论模型定稿前（展示因果链与竞争性解释摘要）。
- 期刊风格档案的每次新版本。
- 用户此前笔记与当前抽取结论冲突时。

---

## 8. MCP 工具清单

所有工具返回结构化 JSON + 简短的文字说明。写入工具统一接受可选的 `client`、`model`、`session_id` 参数用于溯源。

### 8.1 概览与读取

| 工具 | 作用 |
|---|---|
| `corpus_overview` | 文库统计：按期刊/状态/子领域/流派分布，待处理队列，最近活动 |
| `list_papers` | 按期刊、年份、标签、状态、关键词筛选，分页返回 |
| `get_paper_dossier` | 单篇完整档案：题录、分析、理论模型、卡片、标签、笔记（不含全文） |
| `read_paper_pages` | 按 PDF 页码区间读取正文与页下注（单次上限约 10 页），附印刷页码 |
| `search_fulltext` | 全文检索，返回命中片段、PDF 页码与印刷页码 |

### 8.2 阅读规范与词表

| 工具 | 作用 |
|---|---|
| `get_reading_guide` | 返回指定阶段（overview/triage/theory/style/journal_profile/writing）的阅读与抽取规范 |
| `get_taxonomy` | 返回受控词表（可按 facet 过滤），含别名 |
| `propose_term` | 提议新词条（状态为 `proposed`） |

### 8.3 写入

| 工具 | 作用 |
|---|---|
| `save_triage` | 写入/更新题录补全与 `paper_analysis` |
| `save_theory_model` | 新增或更新理论模型 |
| `save_style_cards` | 批量写入卡片，逐条返回校验结果 |
| `tag_paper` | 打标签（只能使用 `active` 词条） |
| `add_note` | 记录用户意见或 AI 观察 |
| `update_journal_profile` | 生成期刊档案新版本 |
| `start_session` / `end_session` | 阅读会话管理 |

### 8.4 写作支持

| 工具 | 作用 |
|---|---|
| `query_theory_matrix` | 按议题/流派/机制关键词，返回多篇论文的 X→M→Y、边界条件、竞争性解释对比表 |
| `fetch_style_cards` | 按期刊 + 章节 + 修辞动作返回 5–10 张卡片，附写作约束（学习句法节奏，严禁照搬事实与原句） |
| `compare_journals` | 对比两本或多本期刊在指定章节/修辞动作上的差异（基于卡片与档案） |
| `get_journal_profile` | 读取期刊当前风格档案 |
| `verify_citation` | 输入论点或关键词，返回原文片段、印刷页码与规范注释格式 |

### 8.5 MCP Prompts（可选）

为支持 Prompts 的客户端（如 Claude）提供 `literature-dialogue`、`mechanism-architect`、`de-ai-polisher` 三个模板；其内容与 `guides/50-writing-support.md` 同源，不支持 Prompts 的客户端通过 `get_reading_guide("writing")` 获得等效内容。

---

## 9. 写入校验规则（服务器端）

| 规则 | 处理 |
|---|---|
| 字段类型、枚举、必填项 | zod 校验，不通过则拒绝并返回逐字段错误 |
| 词表引用必须是 `active` 词条 | 拒绝；提示先 `propose_term` |
| `evidence_pages` / `excerpt_pdf_page` 必须在论文页码范围内 | 拒绝 |
| **`original_excerpt` 必须在指定页（或相邻页）原文中逐字匹配**（忽略空白与标点差异） | 拒绝——防止 AI 编造原文 |
| `abstract_skeleton` 至少含一个 `[占位符]` | 拒绝 |
| `abstract_skeleton` 含有该论文 `empirical_cases` 中的专有名词 | 警告，标记待审 |
| 所有写入 | 记入 `activity_log`，默认 `review_status = draft` |

---

## 10. 认证

| 场景 | 方式 |
|---|---|
| Web 后台 | 单用户账号密码（PBKDF2-SHA256）；登录成功后发放 HMAC 签名的 HttpOnly Cookie；D1 `login_attempts` 记录失败次数做登录限流 |
| Claude / ChatGPT 等云端客户端 | OAuth 2.1（`workers-oauth-provider`，P2）；授权页即账号密码登录页，登录后确认授权 |
| Codex / Antigravity / 本地客户端 | 静态令牌 `Authorization: Bearer <token>`；在后台生成、命名、吊销，仅存哈希 |

后台"设置"页提供各客户端的一键复制连接配置。

---

## 11. Web 后台页面

| 页面 | 内容 |
|---|---|
| 登录 | 账号密码 |
| 总览看板 | 各状态论文数、按期刊分布、待审核项、最近活动 |
| 上传 | 拖拽批量上传，逐篇显示提取进度、质量检测、题录确认 |
| 论文列表 / 详情 | 筛选；详情页含分页原文、分析、理论模型、卡片、标签、笔记，可编辑与审核 |
| 期刊 | 期刊信息、风格档案（含历史版本）、该刊卡片浏览与跨刊对比 |
| 词表 | 管理各 facet 词条，处理 AI 提议 |
| 活动日志 | 按时间/客户端/实体筛选，查看变更 diff |
| 设置 | 令牌管理、MCP 连接配置 |

---

## 12. 可观测性汇总

1. **进度**：论文状态机 + 看板 + `corpus_overview`。
2. **溯源**：每条数据记录由谁（用户/哪个客户端/哪个模型）何时写入。
3. **质量**：草稿/认可/驳回三态；可按客户端或模型批量筛出重做。
4. **历史**：`activity_log` 记录全部变更与 diff。
5. **用户意见**：对话中由 `add_note` 原话记录；后台可直接编辑与批注。
6. **连续性**：`reading_sessions` 让不同客户端、不同日期的工作能接续。

---

## 13. 预置期刊（种子数据）

依据 **CSSCI（2025–2026）** 目录（写入前将对照权威目录再次核实，个别期刊来源刊/扩展版归属在不同转录件中存在出入）。

**CSSCI 来源期刊**

| 初始分组 | 期刊 |
|---|---|
| 理论 / 综合研究型 | 世界经济与政治、外交评论、国际政治科学、国际政治研究、当代亚太、国际安全研究 |
| 综合 / 政策研究型 | 现代国际关系、国际问题研究、国际观察、国际展望、国际论坛、和平与发展、当代世界、太平洋学报、亚太安全与海洋研究 |
| 区域国别 | 美国研究、当代美国评论、欧洲研究、德国研究、日本学刊、东北亚论坛、东南亚研究、南洋问题研究、南亚研究、西亚非洲 |
| 相关学科 | 国际经济评论、世界经济与政治论坛、中国社会科学、政治学研究 |

**CSSCI 扩展版**：国际关系研究、俄罗斯东欧中亚研究、俄罗斯研究、阿拉伯世界研究、拉丁美洲研究、边界与海洋研究、南亚研究季刊、印度洋经济体研究

**英文 SSCI（已预置）**：International Organization、International Security、World Politics、International Studies Quarterly、European Journal of International Relations、Security Studies、Review of International Political Economy、The Chinese Journal of International Politics

> 分组仅为初始标签；期刊的真实风格差异以语料归纳出的 `journal_profiles` 为准。

---

## 14. 初始词表（种子，用户可增删）

- **子领域**：国际关系理论、国际安全、国际政治经济学、外交政策分析、全球治理、区域国别研究、中国外交、国际组织与国际制度、科技与国际关系
- **研究方法**：过程追踪、比较案例、单案例研究、定性比较分析（QCA）、面板计量、调查实验、形式模型/博弈论、话语分析、历史制度分析、文本分析/计算社会科学
- **理论流派**：结构现实主义、进攻性现实主义、防御性现实主义、新古典现实主义、新自由制度主义、建构主义、英国学派、批判理论、安全化理论、规范扩散/本土化、关系理论、道义现实主义、国际政治心理学
- **修辞动作**：破题悖论引入、现实困惑引出研究问题、肯定前人并指明机制黑箱、学术史脉络梳理、概念界定与操作化、理论假设提出、微观因果链条递进、竞争性解释排他、案例选择论证、过程追踪证据锚定、研究发现总结、理论贡献阐述、政策启示、研究局限与展望、克制型学术商榷脚注

---

## 15. 分阶段计划

| 阶段 | 范围 | 完成标准 |
|---|---|---|
| **P1 基础可用** ✅ | 项目骨架、D1 schema 与种子数据、Web 登录、上传与浏览器端提取（含 OCR 兜底）、分页文本与全文检索、静态令牌认证；Web 后台全部页面（含审核、标签、词表、活动日志、阅读会话）；MCP 14 个工具 | 用真实知网论文验证提取质量；Codex/Antigravity 能连上并完成分拣 |
| **P2 深度阅读** ✅ | 跨页全局字号 + 分栏独立页下注分离；理论模型与去事实化文法卡片写入及校验（原文连续逐字匹配、`[语义占位符]` 约束、专名残留告警）；对应 Web 审核编辑界面与国关阅读规范（`20-theory.md` / `30-style-cards.md`）；纯 D1 版 OAuth 2.1（RFC 9728 / RFC 8414 / DCR / CIMD / PKCE `S256` / `refresh_token` 轮换，接入 Claude/ChatGPT 网页版）；MCP 工具扩充至 20 个 | 本地与云端客户端均可完成“分拣 → 理论模型 → 去事实化文法卡”完整三阶精读流程 |
| **P3 写作支持** ✅ | `query_theory_matrix`、`fetch_style_cards`（同组期刊降级补齐 + 防抄袭/去 AI 约束）、`compare_journals`、`verify_citation`（逐字引文校验 + CSSCI/SSCI 页下注格式化）、多版本期刊风格档案（`get_journal_profile` / `update_journal_profile` + Web「期刊」工作台）、3 个内置 MCP Prompts（`literature-dialogue` / `mechanism-architect` / `de-ai-polisher`）；MCP 工具扩充至 26 个 | 能基于库内数据完成学术史对话型文献综述、因果机制构建与去 AI 润色全流程 |
| **P4 可选增强** | Workers AI 向量检索、OCR 改进、数据导出与备份脚本 | 按实际需要决定 |

---

## 16. 实现阶段的验证结论

1. 英文 SSCI 期刊：已预置 8 种（共 45 种期刊、47 个初始词条）。
2. D1 FTS5 `trigram`：**已验证可用**（`paper_pages_fts` 与 `style_cards_fts` 均已启用）。≥3 字的查询走 FTS，1–2 字的查询退化为 `LIKE`。
3. MCP 与 OAuth 2.1：采用官方 MCP SDK 的 Web 标准无状态传输；OAuth 2.1（`0003_oauth.sql` + `src/auth/oauth.ts`）直接持久化在 D1，无需额外绑定 Cloudflare KV，同时支持动态客户端注册（DCR）、客户端元数据文档（CIMD）与静态 `em_...` Bearer 令牌共存。
4. 套餐：Workers 付费版（\$5/月），`cpu_ms` 设为 30000。
5. 备份：D1 Time Travel（付费版 30 天）+ 定期 `wrangler d1 export` 到本地（不进 Git）。注意 `wrangler d1 export` 不能导出 FTS 虚拟表——恢复后需重建索引（P4 提供脚本）。

---

## 17. 部署与运维

```bash
npm install
npm run migrate:remote                 # 应用 D1 迁移（含种子数据）
npm run hash-password | npx wrangler secret put ADMIN_PASSWORD_HASH
npx wrangler secret put ADMIN_USERNAME
openssl rand -hex 32 | npx wrangler secret put SESSION_SECRET
npm run deploy                         # 构建前端 + 部署 Worker
```

本地开发：`.dev.vars` 写入以上三个变量，`npm run migrate:local` 后执行 `npx wrangler dev`；`node scripts/smoke-test.mjs` 对本地服务做端到端检查（API、MCP、审核保护、清理）。
