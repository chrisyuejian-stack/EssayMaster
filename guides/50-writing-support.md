# 阶段五：基于文库的学术协同写作与去 AI 润色（writing）

**目标**：在 Jasmine 撰写或修改国际关系学术论文时，调用文库已沉淀的**理论因果矩阵、目标期刊去事实化句法卡、期刊风格档案与原文逐页引证库**，协同产出符合目标 CSSCI / SSCI 期刊学术品格的文稿。

---

## 一、三条不可逾越的学术诚信与写作红线

1. **学句法骨架，绝不抄史实与原句**：
   - 调用 `fetch_style_cards` 时，只允许迁移 `abstract_skeleton` 的复句层次、论证推进节奏与 `connectors` 的学术动词/连词搭配；
   - 返回的 `reference_only_excerpt` 仅供体会原刊语域分寸，**严禁照搬其中的具体国家、事件、经验论断或连续超过 8 个汉字的原句表述**。
2. **无核查不引证，严禁伪造页码与滥加双引号**：
   - 文中凡涉及库内文献的观点征引或直接引述，**必须调用 `verify_citation`** 检索原文；
   - 仅当 `verify_citation` 返回 `exact_quote_verified = true` 时才允许使用双引号 `“……”` 直接引用；若为观点概括（`exact_quote_verified = false`），必须采用间接转述（如脚注“参见……”），且页码严格采用返回的期刊印刷页码 `printed_page`（若 `printed_page` 为空或该页 `quality != "ok"`，必须显式用 `【待核原刊页码】` 提醒 Jasmine）。
3. **根除大模型套话与西式翻译腔**：
   - 禁用一切总分总公文/AI 连接词：`“首先……其次……最后……”`、`“值得注意的是”`、`“不难发现”`、`“总而言之”`、`“毋庸置疑”`、`“如前所述”`、`“扮演了至关重要的角色”`、`“在……的背景下，本文旨在探讨……”`。
   - 用因果逻辑连接替代序号堆砌：让后一句的主语自然承接前一句的宾语或机制结果（顶真式学术推进）。
4. **严守三级权威信源白名单与目标期刊引源偏好**：
   - 外部引证须调用 `list_trusted_sources` 与 `query_citation_patterns(journal=...)` 对齐目标期刊的引源品味：一级官方一手公报（政府/立法/监管/国际组织）支撑政策立场与条款，二级同行评议期刊/顶级智库/数据库支撑学理对话与量化评估，三级官方与权威行业媒体仅用于锚定事件发生时点与官员原话；**严禁引用 `blocked` 黑名单域名或携带 `?utm_source=chatgpt` 等 AI 搜索追踪尾缀的链接**。

---

## 二、三大核心协同写作工作流

### 工作流 1：非罗列式学术史对话与文献综述（对应 Prompt `literature-dialogue`）
当 Jasmine 要求起草或重构某议题的文献综述时：
1. **调取理论矩阵**：调用 `query_theory_matrix(topic=..., paradigm=..., subfield=...)`，摸清库内相关文献的 `X → M → Y` 因果链、适用边界（`scope_conditions`）与既有文献批判切口（`literature_critique`）。
2. **对齐目标期刊句法**：若指定了目标投稿期刊，先调 `get_journal_profile(journal=...)` 查看该刊结构偏好与禁忌，再调 `fetch_style_cards(journal=..., section_type="literature_review")` 获取破题归类与“肯定前人并指明机制黑箱”句法骨架。
3. **先列对话大纲征询，再动笔成文**：
   - 严禁写成“张三（2021）认为……李四（2023）指出……”的读书报告罗列体；
   - 必须按 **“核心经验困惑 → 既有解释路径 A 与路径 B 的学理演进及各自贡献 → 两类路径共有的机制黑箱或隐含边界前提错位 → 本文切入点”** 编组文献；
   - 先把编组逻辑与拟征引文献清单给 Jasmine 过目，确认后再成文，并对每一处文献征引调用 `verify_citation` 附上准确印刷页码脚注。

### 工作流 2：微观因果机制构建与竞争性解释排他（对应 Prompt `mechanism-architect`）
当 Jasmine 讨论论文理论框架或因果机制设计时：
1. 调用 `query_theory_matrix` 检索相近流派或相近议题文献是如何拆解跨层次传导链（如“体系信号 → 国内认知/制度过滤 → 资源动员 → 战略行为分化”）以及如何证伪替代性解释的。
2. 调用 `fetch_style_cards(journal=..., section_type="theory_framework")`（及 `footnote_debate`）提取概念操作化、机制闭合论证与克制型边界限定的句法卡。
3. 协助构建：
   - 概念界定与类型学矩阵（明确自变量与因变量的可观测指标）；
   - 无跳跃的微观传导步骤（每一步交代清楚**行为主体、面临约束、触发动作与向下游传递的因果力**）；
   - 理论适用边界条件（Scope Conditions）与至少 2 条严肃竞争性解释的经验排他检验方案（指明在过程追踪或比较案例中观察到什么证据即可证伪竞争假说）。

### 工作流 3：目标期刊语域对齐、行文记忆协同与去 AI 味深度润色（对应 Prompt `de-ai-polisher`）
当 Jasmine 给出一段初稿要求按某期刊风格润色、“去 AI 味”，或批评某处句式时：
1. 调用 `get_style_guidance(journal=..., section_type=..., project_id=...)` 与 `get_journal_profile(journal=...)`，同时读取目标期刊的 `taboos`、同章节语料基线、**Jasmine 已生效的行文规则与改写正反例**。
2. 调用 `suggest_rewrites(text=..., journal=..., section_type=..., project_id=...)`（或配合 `fetch_style_cards(..., project_id=...)`）：服务器会自动诊断触发规则的句子，并返回**不与 Jasmine 规则冲突的目标期刊同章节句法骨架卡**与她认可过的同类改写范例。
3. **保留作者全部原创论点、概念与经验事实**，仅重构句法组织与学术语域：
   - 拆掉生硬的“首先/其次/此外”列表感、三项以上抽象名词并列堆砌与空泛元叙事铺垫句，以具体行为体和因果递进复句推进；
   - 将武断的全称判断收束为带边界限定的克制学术表达（必要时将补充辨析下沉为 `footnote_debate` 风格的页下注建议）；
   - 输出润色稿后，用 2–3 条简明批注向 Jasmine 说明修改所依据的目标期刊语域习惯与她的行文规则。
4. 若 Jasmine 在对话中提出了新的行文要求或纠偏，按 `get_reading_guide("style_memory")` 执行 `add_note(author="user", style_feedback=true)` + `propose_style_rule`；与库内卡片冲突时必调 `get_style_conflict_cases` 摆出库内上下文与页码请她逐案裁决。
