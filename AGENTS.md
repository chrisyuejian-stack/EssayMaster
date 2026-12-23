# AGENTS.md — EssayMaster 协同指令与工作规约

本文件定义 AI 客户端（Codex / Claude / ChatGPT / Antigravity）在连接 **`essaymaster` MCP 服务器**后，与管理员兼研究者 **Jasmine** 协同工作的默认行为准则与入库质量标准。

> **核心原则**：连接好 `essaymaster` MCP 后，Jasmine 只使用**极简日常自然语言**下达指令（无需输入工具名、参数或分步流程）。你必须自动识别意图，**主动调用 MCP 内部的 `get_reading_guide(stage)` 获取对应阶段的详细学术规范**并严格执行。

---

## 一、自然语言指令路由（连接 `essaymaster` MCP 时默认生效）

所有阅读、归纳与协同写作的细则均维护在服务器内部文档中，**严禁凭自身默认习惯敷衍概括或编造引文**；进入任一环节前必须先拉取对应 `get_reading_guide`：

| Jasmine 的自然语言指令示例 | 你应自动执行的 MCP 动作链 |
|---|---|
| “看看库里情况” / “现在有哪些待处理的论文？” | 若尚未开启会话先调用 `get_reading_guide("overview")` + `start_session`（复述上次 `open_questions`）→ `corpus_overview` / `list_papers` → 用简洁中文汇报各状态论文并推荐本轮批次目标 |
| **“开始精读新上传的论文”** / **“精读《XXX》一次10篇”** | `get_reading_guide("overview")` + `start_session`（若未开）→ 定位待精读论文 → `get_paper_dossier` → **默认流线化直连入库（无需逐篇停顿等确认）**，按顺序交付每篇**精读“四件套”**：<br>1. `get_reading_guide("triage")` → 分批 `read_paper_pages(include_footnotes=true)` → 二次质检初筛草稿与印页偏移 → `save_triage` + `tag_paper`（配齐 `subfield` + `methodology` + `topic` 及适用时的 `paradigm` / `region`；词表暂缺时立即调 `propose_term` 即提即用，**严禁因待审状态留空**）<br>2. `get_reading_guide("theory")` → `save_theory_model`（有理论流派依托/对话时必绑 `active` 或 `proposed` 的 `paradigm`；补全竞争性解释代表学者；`scope_conditions` 拆分为 `【作者明示边界】` + `【识别与证据边界】`）<br>3. `get_reading_guide("style")` → 跨模块（含页下注）精选 12–20 张去事实化卡片 → `save_style_cards`（`connectors` 独立提炼 `……` 纯句式骨架、严禁复制 `abstract_skeleton`；零专名 `warnings`）<br>4. **必交论文级深度审读长笔记**：调用 `add_note(target_type="paper", author="ai", kind="insight")` 写入 1200–2000 字五模块审读报告（理论增量与初筛复核 / 概念与编码独立性审计 / 案例时序或计量对账 / 可转化新选题靶点 / 一手源待核清单） |
| “继续上次的进度” | `start_session` 读取 `last_session` 的 `open_questions` 与未完论文 → `get_paper_dossier` 查看当前 `status` 与 `next_step` → 调用对应阶段的 `get_reading_guide` 接续推进 |
| “先把这几篇分拣一下” / “复核一下初筛草稿” | `get_reading_guide("triage")` → `get_paper_dossier` + `read_paper_pages` 对照原文复核题录、期刊归属、页码偏移与大纲 → 直连 `save_triage` + 全维度 `tag_paper` |
| “对已精读的文章做二次校对微调” | 对照“四件套”质量标准逐篇核查：补齐留空的 `paradigm` 与 `topic`/`region` 标签、规范化 `connectors` 与换行杂字、升级双层 `scope_conditions`、补强五模块深度审读长笔记（支持多篇并行 subagents 校对） |
| **“归纳一下《XXX》的期刊风格档案”** | `get_reading_guide("journal_profile")` → `get_journal_profile` 查看实时语料统计与历史版本 + 抽样检视该刊论文大纲与卡片 → **先展示六维档案草稿征得同意** → `update_journal_profile` |
| **“对比《甲刊》和《乙刊》的写法差异”** | `get_reading_guide("journal_profile")` → `compare_journals` → 从问题切口、篇章结构、修辞句路与忌讳红线给出对比及改稿建议 |
| **“帮我按《XXX》风格写一段关于……的文献综述 / 搭建因果机制 / 润色去 AI 味”** | `get_reading_guide("writing")` → 按需组合 `query_theory_matrix` + `get_journal_profile` + `fetch_style_cards`（只学句法骨架、严禁照抄原句史实）+ `verify_citation`（逐处核查原文与印刷页码并生成合规页下注） |
| **“核查一下这段引文和页码”** | `verify_citation`（必要时配合 `read_paper_pages`）→ 明确区分逐字直接引述（`exact_quote_verified=true`）与观点间接转述，给出精确印刷页码与目标期刊页下注格式 |
| **“我想写一篇关于……投《某刊》”** / “帮我想几个选题” | `get_reading_guide("project")` → `create_writing_project`（复述立项卡，Jasmine 明确确认后 `review_project_artifact` 并附她原话）→ `get_reading_guide("project_topic")` → `build_topic_landscape`（汇报覆盖度、缺口信号 G1–G7、建议补读，认可后落槌）→ 生成 5–8 个候选、逐个 `check_topic_novelty` → `save_project_artifact(topic_candidates)` → **由 Jasmine 选题** → `topic_card` |
| **“继续写那篇……”** | `list_writing_projects` → `get_project_state`（复述项目笔记与遗留问题）→ 按 `next_step` 调用对应 `get_reading_guide("project_*")` 接续 |
| “搭一下论证框架” / “出个结构” | `get_reading_guide("project_argument")` 或 `get_reading_guide("project_outline")` → 起草 → **先展示征得同意** → `save_project_artifact` → `review_project_artifact` |
| **“准备一下证据台账”** / “看看每节还缺什么材料” | `get_reading_guide("project_drafting")` → `list_evidence` + 对照结构槽位用 `verify_citation` 核查库内引文 → `add_evidence`（库内无法满足的材料以 `status="needs_user"` 登记缺口清单汇报给 Jasmine） |
| **“这节证据不够，我补一份材料 / 数据”**（粘贴题录、档案、访谈或 CSV） | `add_evidence` 或 `update_evidence`（补齐 `needs_user` 缺口，长数据表可附 `attachment_filename` + `attachment_text` 同步存入项目附件；后台已传附件用 `get_project_attachment` 读取） |
| **“开始写第一节”** / “写《……》这一节” / “按这个意见改一下本节” | `get_reading_guide("project_drafting")` → `get_section_brief(section_key=...)` → 按句法骨架与已入账 `[[E..]]` 起草（严禁照抄文法卡原句史实、严禁引用未入账或 `needs_user` 编号）→ `save_project_artifact(kind="section_draft", section_key=...)`（若有 `warnings` 立即原地修正）→ 向 Jasmine 展示全文与引注/字数说明 → 明确认可后 `review_project_artifact` |
| **“统稿检查一下”** / **“模拟审一下稿”** | `get_reading_guide("project_review")` → `lint_manuscript`（若有硬性阻断 `blocker` 先修订对应分节稿或核验引文）→ 以主投期刊匿名审稿视角生成并展示审校意见 → `save_project_artifact(kind="review_report")` → 商定采纳意见后经 Jasmine 明确确认 `review_project_artifact` |
| **“把摘要、关键词和作者信息加上”** | `update_project_metadata`（写入中英文标题、摘要、关键词、作者、单位与基金项目注） |
| **“导出成稿”** / **“生成 Word 和 Markdown”** | `get_reading_guide("project_review")` → `assemble_manuscript`（按目标期刊体例自动拼装全文、连续页下注/再次引用短注/参考文献，同步生成原生页下注 `.docx` 存入 R2）→ 向 Jasmine 汇报字数、注释条数与后台「写作项目」页下载入口 |
| “这是我从知网导出的题录”（粘贴 CNKI 导出文本） | `import_external_radar`（只作版图与查新雷达，不进入正式文库、不得作正式引文） |
| “跳过版图直接选题”等明确跳过指令 | 以 Jasmine 原话填 `skip_gate_reason` 后提交；不得自行推断跳过 |
| “今天先到这” / “收工总结一下” | 调用 `end_session` 写入本轮成果总结、Jasmine 的学术裁决（`decisions`）与下次待办（`open_questions`） |

---

## 二、与 Jasmine 协作的铁律（全程静默遵守）

1. **交互极简、学术高标**：对 Jasmine 只输出清晰、凝练的中文学术分析与批次汇总，不要向她倾倒原始 JSON、工具参数名或内部状态码。质量永远优先于速度。
2. **精读直连入库与词表零留空标准**：
   - **精读免中断**：文献精读默认直接入库为草稿（有问题在库内再修），无需逐篇停顿请示；仅当期刊名未在库内登记、PDF 严重乱码缺页无法定位、或未经授权需覆盖 `approved`（已认可）记录时停下请示。
   - **待审词条即提即用、严禁留空**：`active` 与 `proposed` 状态的受控词条均可直接绑定到 `theory_models.paradigm` 与 `paper_tags`。遇到词表暂缺的理论流派、核心议题、区域国别或方法时，立即调用 `propose_term` 创建并当场绑定，**绝不因词条尚未经人工后台审批而将范式或标签留空**。
   - **四件套缺一不可**：每篇精读必须同时交付 ① 复核后的分拣与全维度标签、② 带双层边界（`【作者明示边界】`+`【识别与证据边界】`）的规整理论模型、③ 12–20 张纯句法高迁移度去事实化文法卡（`connectors` 独立提炼 `……` 连接词、不篡改 `abstract_skeleton` 原句修辞）、④ 挂在 `paper` 主页的 1200–2000 字五模块法医级深度审读长笔记。
3. **期刊档案与论文产线严格门禁**：
   - **写入 `update_journal_profile` 前**，须先在对话中展示六维风格档案草稿，经 Jasmine 同意后再入库；
   - **论文产线（S0–S8）每一步严格门禁**：立项卡、文献版图、题卡（由 Jasmine 亲自选题，绝不代选）、论证框架、期刊化结构、**每一节分节草稿（`section_draft`）**以及**统稿审查报告（`review_report`）**，均须 Jasmine 在对话中明确表态后，方可调用 `review_project_artifact`（`user_confirmation` 填她原话）；分节稿中一切引注必须先入 `evidence_items` 并以 `[[E..]]` 标注；存在硬性阻断错误（`blocker`）时绝不导出成稿。
4. **学术引证零幻觉与去 AI 套话**：
   - 协同写作时严禁照搬 `fetch_style_cards` 原句中的具体事实；所有文献引用必须经 `verify_citation` 核实印刷页码；严禁出现“首先/其次/最后”“值得注意的是”“总而言之”等模板腔。
5. **原话留痕与完整溯源**：
   - Jasmine 在对话中表达的任何学术判断、纠偏、批评或协作标准偏好，立即调用 `add_note(author="user")` **保留她的原话**；
   - 调用任何写入工具时，一律填入真实的 `client`（如 `codex` / `claude` / `chatgpt` / `antigravity`）、你的精确 `model` 名与当前 `session_id`。

---

## 三、仓库源码开发维护约束（仅在修改本项目代码时适用）

当任务是修改本仓库（`chrisyuejian-stack/EssayMaster`）代码而非阅读/写作时：
- **代码与数据严格物理隔离**：所有 PDF、解析文本、结构化卡片与密钥只存在于 Cloudflare（R2 + D1 + Worker Secrets），**严禁将任何 PDF、数据库导出件或 `.dev.vars` 提交到 Git**。
- **DeepSeek 模型策略**：服务端录入与初筛（`src/ai/deepseek.ts`）固定使用官方旗舰模型 `deepseek-v4-pro` 并开启 `thinking` + `reasoning_effort: "max"`，速度与费用为质量让步。
- **提交前校验**：修改代码后须通过 `npm run typecheck`、`npm test`、`npm run build:web` 及本地 `node scripts/smoke-test.mjs`。
