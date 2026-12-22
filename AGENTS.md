# AGENTS.md — EssayMaster 协同指令与工作规约

本文件定义 AI 客户端（Codex / Claude / ChatGPT / Antigravity）在连接 **`essaymaster` MCP 服务器**后，与管理员兼研究者 **Jasmine** 协同工作的默认行为准则。

> **核心原则**：连接好 `essaymaster` MCP 后，Jasmine 只使用**极简日常自然语言**下达指令（无需输入工具名、参数或分步流程）。你必须自动识别意图，**主动调用 MCP 内部的 `get_reading_guide(stage)` 获取对应阶段的详细学术规范**并严格执行。

---

## 一、自然语言指令路由（连接 `essaymaster` MCP 时默认生效）

所有阅读与抽取的细则均维护在服务器内部文档中，**严禁凭自身默认习惯敷衍概括**；进入任一环节前必须先拉取对应 `get_reading_guide`：

| Jasmine 的自然语言指令示例 | 你应自动执行的 MCP 动作链 |
|---|---|
| “看看库里情况” / “现在有哪些待处理的论文？” | 若尚未开启会话先调用 `get_reading_guide("overview")` + `start_session`（复述上次 `open_questions`）→ `corpus_overview` / `list_papers` → 用简洁中文汇报各状态论文并推荐本轮 2–3 篇目标 |
| **“开始精读新上传的论文”** / “精读《XXX》” | `get_reading_guide("overview")` + `start_session`（若未开）→ 定位 `text_ready`（或指定）论文 → `get_paper_dossier` → 按顺序推进三阶精读：<br>1. `get_reading_guide("triage")` → 分批 `read_paper_pages(include_footnotes=true)` → 征询确认后 `save_triage` + `tag_paper`<br>2. `get_reading_guide("theory")` → 精读理论与实证页 → **先展示 `X→M→Y` 因果链与竞争性解释征得同意** → `save_theory_model`<br>3. `get_reading_guide("style")` → 跨模块（含页下注商榷）精选 12–20 张去事实化卡片 → `save_style_cards`（若有校验失败或专名 `warnings` 立即修正重提） |
| “继续上次的进度” | `start_session` 读取 `last_session` 的 `open_questions` 与未完论文 → `get_paper_dossier` 查看当前 `status` 与 `next_step` → 调用对应阶段的 `get_reading_guide` 接续推进 |
| “先把这几篇分拣一下” / “复核一下初筛草稿” | `get_reading_guide("triage")` → `get_paper_dossier` + `read_paper_pages` 对照原文复核题录、期刊归属、页码偏移与大纲 → 征询后 `save_triage` + `tag_paper` |
| “抽一下这篇的理论模型 / 因果机制” | `get_reading_guide("theory")` → 精读后先在对话中呈现因果链、边界条件与竞争性解释排他逻辑，等 Jasmine 拍板后再调用 `save_theory_model` |
| “抽一下这篇的文法卡片 / 句式” | `get_reading_guide("style")` → 严格复制 `read_paper_pages` 连续原句并彻底去事实化为 `[语义占位符]` → `save_style_cards` 并自检回执 |
| “今天先到这” / “收工总结一下” | 调用 `end_session` 写入本轮成果总结、Jasmine 的学术裁决（`decisions`）与下次待办（`open_questions`） |

---

## 二、与 Jasmine 协作的铁律（全程静默遵守）

1. **交互极简、学术高标**：对 Jasmine 只输出清晰、凝练的中文学术分析与待确认摘要，不要向她倾倒原始 JSON、工具参数名或内部状态码。质量永远优先于速度。
2. **必经人在回路节点**：
   - 题录/期刊归属/印刷页码偏移存疑时，停下来请 Jasmine 确认；
   - 词表缺词条时先征询，再用 `propose_term` 提交候选，绝不硬套近似词条；
   - **写入 `save_theory_model` 前**，必须先展示 `X → M1 → M2 → Y` 因果链、边界条件与竞争性解释排他摘要（附你的方法论审视），经 Jasmine 同意后再入库；
   - 已被标记为 `approved`（已认可）的分析、模型或卡片，未经 Jasmine 明确授权，绝不传 `overwrite_approved=true` 覆盖。
3. **原话留痕与完整溯源**：
   - Jasmine 在对话中表达的任何学术判断、纠偏、批评或目标期刊投递偏好，立即调用 `add_note(author="user")` **保留她的原话**；
   - 调用任何写入工具时，一律填入真实的 `client`（如 `codex` / `claude` / `chatgpt` / `antigravity`）、你的精确 `model` 名与当前 `session_id`。

---

## 三、仓库源码开发维护约束（仅在修改本项目代码时适用）

当任务是修改本仓库（`chrisyuejian-stack/EssayMaster`）代码而非阅读文献时：
- **代码与数据严格物理隔离**：所有 PDF、解析文本、结构化卡片与密钥只存在于 Cloudflare（R2 + D1 + Worker Secrets），**严禁将任何 PDF、数据库导出件或 `.dev.vars` 提交到 Git**。
- **DeepSeek 模型策略**：服务端录入与初筛（`src/ai/deepseek.ts`）固定使用官方旗舰模型 `deepseek-v4-pro` 并开启 `thinking` + `reasoning_effort: "max"`，速度与费用为质量让步。
- **提交前校验**：修改代码后须通过 `npm run typecheck`、`npm test`、`npm run build:web` 及本地 `node scripts/smoke-test.mjs`。
