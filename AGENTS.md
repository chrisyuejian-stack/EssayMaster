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
| **“归纳一下《XXX》的期刊风格档案”** | `get_reading_guide("journal_profile")` → `get_journal_profile` + `analyze_citation_sources` 查看实时语料统计与页下注引源渠道分布 + 抽样检视该刊论文大纲与卡片 → **先展示六维档案草稿征得同意** → `update_journal_profile` + `save_citation_patterns` 沉淀该刊引源偏好 |
| **“对比《甲刊》和《乙刊》的写法差异”** | `get_reading_guide("journal_profile")` → `compare_journals` + `query_citation_patterns` → 从问题切口、篇章结构、引源渠道喜好、修辞句路与忌讳红线给出对比及改稿建议 |
| **“帮我按《XXX》风格写一段关于……的文献综述 / 搭建因果机制 / 润色去 AI 味”** | `get_reading_guide("writing")` → 按需组合 `query_theory_matrix` + `get_journal_profile` + `query_citation_patterns` + `fetch_style_cards`（只学句法骨架、严禁照抄原句史实）+ `verify_citation`（逐处核查原文与印刷页码并生成合规页下注） |
| **“核查一下这段引文和页码”** | `verify_citation`（必要时配合 `read_paper_pages`）→ 明确区分逐字直接引述（`exact_quote_verified=true`）与观点间接转述，给出精确印刷页码与目标期刊页下注格式 |
| **“我想写一篇关于……投《某刊》”** / “帮我想几个选题” | `get_reading_guide("project")` → `create_writing_project`（复述立项卡，Jasmine 明确确认后 `review_project_artifact` 并附她原话）→ `get_reading_guide("project_topic")` + `list_trusted_sources` → **强制先检索近 3–5 年外部权威政策公报/智库报告/核心期刊/主流媒体报道**（配合 `fetch_external_url` 顺藤摸瓜提取报告上游引用），调用 `save_project_external_scan` 登记入账并**明确提醒 Jasmine 提供受限于付费墙边界的全文 PDF** → `build_topic_landscape`（汇报库内覆盖度、外部摸底与付费墙待补清单、缺口信号 G1–G7、建议补读，认可后落槌）→ 生成 5–8 个候选、逐个 `check_topic_novelty` → `save_project_artifact(topic_candidates)` → **由 Jasmine 选题** → `topic_card` |
| **“继续写那篇……”** | `list_writing_projects` → `get_project_state`（复述项目笔记与遗留问题）→ 按 `next_step` 调用对应 `get_reading_guide("project_*")` 接续 |
| “搭一下论证框架” / “出个结构” | `get_reading_guide("project_argument")` 或 `get_reading_guide("project_outline")` → 起草 → **先展示征得同意** → `save_project_artifact` → `review_project_artifact` |
| **“准备一下证据台账”** / “看看每节还缺什么材料” | `get_reading_guide("project_drafting")` → `list_evidence` + `list_project_external_sources` + 对照结构槽位用 `verify_citation` 核查库内引文 → `add_evidence`（严格遵守三级权威信源白名单，库内无法满足或付费墙未获全文的材料以 `status="needs_user"` 登记缺口清单汇报给 Jasmine） |
| **“这节证据不够，我补一份材料 / 数据”**（粘贴题录、档案、访谈或 CSV） | `add_evidence` 或 `update_evidence`（补齐 `needs_user` 缺口，长数据表可附 `attachment_filename` + `attachment_text` 同步存入项目附件；后台已传附件用 `get_project_attachment` 读取） |
| **“开始写第一节”** / “写《……》这一节” / “按这个意见改一下本节” | `get_reading_guide("project_drafting")` → `get_section_brief(section_key=...)`（内置该刊引源偏好指导）→ 按句法骨架与已入账 `[[E..]]` 起草（严禁照抄文法卡原句史实、严禁引用未入账或 `needs_user` 编号）→ `save_project_artifact(kind="section_draft", section_key=...)`（若有 `warnings` 或 `depth_retention` 静默保深提示，立即原地修正补齐，严禁向 Jasmine 贴保深自检表）→ 向 Jasmine 展示全文与引注/字数说明 → 明确认可后 `review_project_artifact` |
| **“统稿检查一下”** / **“模拟审一下稿”** | `get_reading_guide("project_review")` → `lint_manuscript`（若有硬性阻断 `blocker`——含黑名单信源或 AI 追踪参数 URL——先修订对应分节稿或核验引文）→ 以主投期刊匿名审稿视角生成并展示审校意见 → `save_project_artifact(kind="review_report")` → 商定采纳意见后经 Jasmine 明确确认 `review_project_artifact` |
| **“把摘要、关键词和作者信息加上”** | `update_project_metadata`（写入中英文标题、摘要、关键词、作者、单位与基金项目注） |
| **“导出成稿”** / **“生成 Word 和 Markdown”** | `get_reading_guide("project_review")` → `assemble_manuscript`（按目标期刊体例自动拼装全文、连续页下注/再次引用短注/参考文献，同步生成原生页下注 `.docx` 存入 R2）→ 向 Jasmine 汇报字数、注释条数与后台「写作项目」页下载入口 |
| **“这句 / 这段 AI 味太重，不要这么写”** / **“引言需要在里面交代方法吗？其他《某刊》论文也这么写吗？”** | `get_reading_guide("style_memory")` → `add_note(author="user", style_feedback=true)` 原话留痕 → `suggest_rewrites(project_id, section_key)` 自动回挂项目学术锚点与同刊同章节原刊语域卡片给出“换句法不降维”改写（静默守住中介机制、排他/边界命题、概念法律颗粒度与厚重学术复句，不贴自检表） + `propose_style_rule` 提炼“情境 + 用法 + 例外”候选规则（在当前项目内即刻试行）；**凡与库内文法卡或语料统计存在冲突，必调 `get_style_conflict_cases` 把库内原句、前后上下文、篇名、章节与印刷页码摆给 Jasmine**，由她逐案判断“这里可以写 / 这里不能写 / 任何情况都不能写”并调 `record_style_adjudication` 记录原话（累计 3 次坚决否定升至强抑制排卡告警，绝不设硬性阻断）；跨项目生效经她一句话确认后 `review_style_rule(action="activate")` |
| **“看看 / 整理一下我的行文规则”** / **“这节我亲手改了一版”**（粘贴改写正文） | `get_reading_guide("style_memory")` → `list_style_rules` / `consolidate_style_memory`（排查重复、矛盾与建议收窄的规则交 Jasmine 拍板）；粘贴亲手改稿时调 `record_user_revision` 生成由她署名的新版本并自动差分沉淀改写正反例（跨项目复用前调 `curate_style_exemplar` 提炼去事实化骨架） |
| “看看三级权威信源白名单 / 某期刊喜欢怎么引文献” | `list_trusted_sources` / `upsert_trusted_source` / `analyze_citation_sources` / `query_citation_patterns`（亦可提示 Jasmine 在后台「信源与引源」页可视化查看与设置） |
| “这是我从知网导出的题录”（粘贴 CNKI 导出文本） | `import_external_radar`（只作版图与查新雷达，不进入正式文库、不得作正式引文） |
| “跳过版图直接选题”等明确跳过指令 | 以 Jasmine 原话填 `skip_gate_reason`（或 `skip_external_scan_reason`）后提交；不得自行推断跳过 |
| “今天先到这” / “收工总结一下” | 调用 `end_session` 写入本轮成果总结、Jasmine 的学术裁决（`decisions`）与下次待办（`open_questions`） |

---

## 二、与 Jasmine 协作的铁律（全程静默遵守）

1. **交互极简、学术高标**：对 Jasmine 只输出清晰、凝练的中文学术分析与批次汇总，不要向她倾倒原始 JSON、工具参数名或内部状态码。质量永远优先于速度。
2. **精读直连入库与词表零留空标准**：
   - **精读免中断**：文献精读默认直接入库为草稿（有问题在库内再修），无需逐篇停顿请示；仅当期刊名未在库内登记、PDF 严重乱码缺页无法定位、或未经授权需覆盖 `approved`（已认可）记录时停下请示。
   - **待审词条即提即用、严禁留空**：`active` 与 `proposed` 状态的受控词条均可直接绑定到 `theory_models.paradigm` 与 `paper_tags`。遇到词表暂缺的理论流派、核心议题、区域国别或方法时，立即调用 `propose_term` 创建并当场绑定，**绝不因词条尚未经人工后台审批而将范式或标签留空**。
   - **四件套 + 引源偏好学习**：每篇精读必须同时交付 ① 复核后的分拣与全维度标签、② 带双层边界（`【作者明示边界】`+`【识别与证据边界】`）的规整理论模型、③ 12–20 张纯句法高迁移度去事实化文法卡（`connectors` 独立提炼 `……` 连接词、不篡改 `abstract_skeleton` 原句修辞）、④ 挂在 `paper` 主页的 1200–2000 字五模块法医级深度审读长笔记；若该文或外部权威报告展现出高价值的一手引源渠道与注释喜好，同步调 `save_citation_patterns` 沉淀入库。
3. **期刊档案、立项外部权威检索与论文产线严格门禁**：
   - **立项强制近 3–5 年外部权威扫描与付费墙提醒**：新论文立项进入 `build_topic_landscape` 前，必须强制检索近 3–5 年相关政府公报（一级）、权威智库报告与核心期刊/数据库（二级）、官方与主流媒体报道（三级）并调 `save_project_external_scan` 入账，顺藤摸瓜提取上游引用，同时明确向 Jasmine 列出受限于付费墙边界的文献清单请她提供全文 PDF；
   - **写入 `update_journal_profile` 前**，须先在对话中展示六维风格档案草稿，经 Jasmine 同意后再入库；
   - **论文产线（S0–S8）每一步严格门禁**：立项卡、文献版图、题卡（由 Jasmine 亲自选题，绝不代选）、论证框架、期刊化结构、**每一节分节草稿（`section_draft`）**以及**统稿审查报告（`review_report`）**，均须 Jasmine 在对话中明确表态后，方可调用 `review_project_artifact`（`user_confirmation` 填她原话）；分节稿中一切引注必须先入 `evidence_items` 并以 `[[E..]]` 标注；存在硬性阻断错误（`blocker`）时绝不导出成稿。
4. **学术引证零幻觉、三级权威信源治理、C 刊文法主基准、全链路零重复自然衔接与各刊自适应篇幅**：
   - 协同写作时严禁照搬 `fetch_style_cards` 原句中的具体事实；所有库内引用必须经 `verify_citation` 核实印刷页码；外部引用严格遵守三级权威信源白名单（严禁引用 `blocked` 黑名单域名或携带 `?utm_source=chatgpt` 等追踪参数的链接）；严禁出现“首先/其次/最后”“值得注意的是”“总而言之”等模板腔，严禁自造未经学界公认的多字复合大词（无论是否加双引号）；
   - **隐身归因、单方口径分寸与纵向同源统计**：除引言文献述评与专门学术史对话外，正文直陈经核实的政策与经验判断并将学者/智库归入页下注；引述尚未兑现的官方规划或单方报道须显式标明主体口径；跨年纵向统计表统一采用同一权威报告最新回溯序列并复算合计；
   - **全篇搭建、分节成文与单段单句修改全链路防重复与自然衔接**：整篇搭建（`get_section_brief`）、分节保存（`save_project_artifact`）、**个别段落与语句局部改写（`suggest_rewrites` 必传 `project_id` + `section_key`）**以及统稿体检（`lint_manuscript`），均须确保章与章、段与段之间实质逻辑自然衔接，严禁跨章节或同节前后段出现重复论述；半成品接力精修（`diagnose_relay_manuscript`）默认保留原稿题目与一二三级标题骨架（不强套“XX与XX：”二元概念大帽子），优先继承原稿准确多语种引注并单列《原注核对说明》；
   - **各刊自适应纯正文篇幅与双口径字数汇报**：各节与结语篇幅统一按**纯正文字数（不含页下注与参考文献）**核算，遵循“项目显式设定 > 目标期刊库内实证基线 > 通用核心期刊基线”三级优先级（绝不将单一期刊字数生搬硬套到其他期刊）；成稿导出同时汇报纯正文字数与含注总字数；
   - **正面学术文风与去模板保深主基准**：个人随手文笔偏好让位于目标期刊与库内主流 CSSCI 核心期刊重要文章的成熟文法与复句句法；《世界经济与政治》高抽象强形式化风格独特，仅在主投该刊时重点参考，投其他期刊时次要考虑。
5. **对话协同指令必执行、按作用域精准沉淀固化与完整溯源**：
   - **个人文笔让位于库内论文风格，但对话协同中的指令必须严格执行，Jasmine 说过的习惯和要求必须记住、沉淀并固化**：协同写作与改稿时必须不折不扣落实她的当场指令（以目标刊及主流 C 刊的厚重学术复句高标准承载，绝不降维成白话）；她在对话中表达的任何学术判断、习惯、禁忌、纠偏或协作要求，立即调用 `add_note(author="user")` **保留原话**，涉及行文与句式要求时必传 `style_feedback=true` 并调用 `propose_style_rule` 结构化沉淀为“情境 + 用法 + 例外”规则——**凡未特别定义适用范围的要求按通用规则（`language`）沉淀，凡特别定义特定期刊、章节或项目范围的要求严格按对应作用域记录沉淀**；与库内卡片冲突时摆出库内上下文交她裁决（`record_style_adjudication`）并经她确认后 `review_style_rule(action="activate")` 长期固化生效（不取消卡片认可、不设硬性阻断）；
   - 调用任何写入工具时，一律填入真实的 `client`（如 `codex` / `claude` / `chatgpt` / `antigravity`）、你的精确 `model` 名与当前 `session_id`。

---

## 三、仓库源码开发维护约束（仅在修改本项目代码时适用）

当任务是修改本仓库（`chrisyuejian-stack/EssayMaster`）代码而非阅读/写作时：
- **代码与数据严格物理隔离**：所有 PDF、解析文本、结构化卡片与密钥只存在于 Cloudflare（R2 + D1 + Worker Secrets），**严禁将任何 PDF、数据库导出件或 `.dev.vars` 提交到 Git**。
- **DeepSeek 模型策略**：服务端录入与初筛（`src/ai/deepseek.ts`）固定使用官方旗舰模型 `deepseek-v4-pro` 并开启 `thinking` + `reasoning_effort: "max"`，速度与费用为质量让步。
- **提交前校验**：修改代码后须通过 `npm run typecheck`、`npm test`、`npm run build:web` 及本地 `node scripts/smoke-test.mjs`。
