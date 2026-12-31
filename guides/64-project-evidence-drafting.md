# S5 证据台账与 S6 分节成文规范（project_drafting）

进入 S5 或 S6 前必先阅读本规范。在此阶段，论文产线从“结构图纸（S4）”转入“有据可查的逐节学术成文”。核心铁律：**一切引注先进证据台账，一切成文只学句法骨架不抄原句史实，每一节都须经 Jasmine 审读认可**。

---

## 一、S5 证据台账（evidence_items）：先立账、再动笔

S4「期刊化结构（outline）」获 Jasmine 认可后，不得直接提笔写正文，必须先对照每一节的 `evidence_slots` 与 `citation_slots` 建立证据台账。

### 1. 七类证据与三种确定性状态

| 类型（`kind`） | 适用材料 | 入账校验与状态 |
|---|---|---|
| `library_quote` | 库内论文的**逐字直接引语**（正文中拟加双引号引述） | 必填 `paper_id` + 连续原句 `excerpt`（可附 `pdf_page`）；服务器在原文与页下注中逐字核验，通过后标为 `verified`（`exact_quote_verified=true`）并自动生成精确印刷页码的页下注。未匹配会直接拒收（`quote_not_verified`） |
| `library_paraphrase` | 库内论文的**观点概括或间接转述** | 必填 `paper_id` + `claim_or_summary`（建议填 `pdf_page` 精确到页）；自动校验并生成规范引文，标为 `verified` |
| `external_literature` | 库外中外文专著、期刊论文（注意：外部雷达项不能直接作正式引文，须 Jasmine 确认题录或上传 PDF 入库） | 必填 `source_citation`（完整规范题录），服务器自动标为 `unverified_external` |
| `data` / `archive` / `interview` / `other` | 统计数据库、官方白皮书/档案卷宗、访谈记录或其他经验材料 | 填 `source_citation`（数据口径/档案号/访谈编号）或关联 `attachment_id`（亦可在 `add_evidence` 中直接附 `attachment_filename` + `attachment_text` 把 Jasmine 粘贴的 CSV/长文本同步存为项目附件），标为 `unverified_external` |
| 任意类型 + `status="needs_user"` | **缺口清单占位项**：库内找不到、必须由 Jasmine 提供外部文献/数据/档案的槽位 | 允许暂缺 `paper_id` / `source_citation`；在 `claim_or_summary` 中写清需要什么材料、用于证明哪一步机制。**未补齐前严禁在正文中引用该编号** |

### 2. S5 标准动作链与三级权威信源校验

1. 调用 `list_evidence(project_id)` 与 `list_project_external_sources(project_id)` 查看当前各节槽位覆盖情况、立项阶段已收集的外部权威一手材料及付费墙待补项。
2. 对库内可满足的引证槽位：先调 `verify_citation`（必要时配合 `read_paper_pages`）核准原文与页码，再逐条调用 `add_evidence` 入账，拿到固定编号 `E1`、`E2`……（编号一经分配永不改变）。
3. 对外部权威信源（政府公报、国际组织决议、顶级智库报告、统计数据库、权威行业媒体）：
   - 服务器会自动对照**三级权威信源白名单**校验 URL：**命中 `blocked` 禁引黑名单（如百科、股评网、自媒体门户）或携带 `?utm_source=chatgpt` 等 AI 搜索追踪参数的 URL 将被直接拒收**；
   - 三级媒体信源（`tier3_media`）仅宜用于锚定事件发生时点或官员表态原话，核心政策条款与统计论断应优先回溯一级官方公报与二级学术期刊/智库报告；
   - 对受限于付费墙尚未拿到全文的材料，或库内无法满足的经验数据/档案：以 `add_evidence(..., status="needs_user")` 登记缺口项，向 Jasmine 汇报简明「证据与付费墙待补清单」。
4. Jasmine 在对话中粘贴题录、档案段落或 CSV 数据表（或在后台上传全文 PDF）时：
   - 若补的是既有缺口（如 `E4`），调用 `update_evidence(evidence_id="E4", ...)`（不要填 `status="needs_user"`），系统会自动将其转为 `unverified_external`（或库内 `verified`）；
   - 若她粘贴了较长的数据表或档案全文，可在 `add_evidence` 中同时传入 `attachment_filename` 与 `attachment_text`，系统会自动存入项目附件并关联；已在后台上传的附件可用 `get_project_attachment` 查看列名、行数与文本切片。

---

## 二、S6 分节成文（section_draft）：一节一简报、一节一落槌

### 1. 动笔前必调 `get_section_brief`

每写一节（或大改一节）前，**必须调用 `get_section_brief(project_id, section_key)`**。它会一次性返回：
- `section_plan`：本节标题、体裁类型、论证功能、修辞动作序列（`moves`）、字数预算与推荐区间（±15%）；
- `neighbors`：上一节定稿/草稿的收尾段落与 `transition_to_next` 承接钩子、下一节标题与功能，确保跨节气脉贯通；
- `project_anchors`：已认可的题卡（研究问题、谜题、因果链）与论证框架（机制可观察推论、竞争性解释排他检验、边界条件、案例选择逻辑）；
- `journal_guidance`：主投期刊风格档案、忌讳红线，以及 **`citation_sourcing_guidance`（该刊实测页下注引源渠道占比、访问日期体例与已沉淀的“从哪里引 / 用来证什么 / 喜欢如何引”偏好规则）**；
- `section_architecture`：从库内已精读论文自动提炼的目标期刊本章节**二级子节结构样本（`outline_blueprints`）**与**自然段四步论证弧线（`paragraph_arc`：四步推进节奏、句长与段长实测基线、零套话实质命题起段骨架、段间尾首咬合原则）**；
- `style_skeletons`：按本节修辞动作匹配并按行文记忆偏好重排的去事实化句法骨架卡（`abstract_skeleton` + `connectors`；带 `tension_with_rules` 标记的卡片只借推进结构、不借冲突句式，多次坚决否定的冲突卡已自动排除）；
- `style_memory`：本节适用的 Jasmine 行文规则（`rules`，按作用域具体度排序）、已认可改写正反例（`exemplars`）、目标期刊同章节语料基线（`baseline`）与六层仲裁次序；
- `evidence`：本节可用的 `[[E..]]` 证据项、尚未补齐的 `gaps_needing_user` 及项目附件清单；
- `project_notes`：Jasmine 此前留下的原话批注。

### 2. 正文写作与引注五条硬约束（服务器保存时自动校验）

1. **统一 `[[E..]]` 台账引注**：正文（`content_md`）中每一处文献观点、直接引语、统计数据或档案史实，必须在句中或句末标注台账占位符。合法写法仅为 `[[E1]]`，或多编号 `[[E1, E2]]` / `[[E1；E3]]`（分隔符为英文/中文逗号或分号）。禁止把页码、参见、ibid 等修饰写进 `[[...]]`。
   - 引用台账中不存在的编号 → 服务器直接报错拒收（`unknown_evidence_codes`）；
   - 引用仍处于 `needs_user` 的缺口编号 → 服务器直接报错拒收（`unready_evidence_cited`）；
   - 严禁在正文中手写 `[^1]`、`①` 角注或未挂 `[[E..]]` 的 `（作者，年份）` 裸引用（服务器会发出警告）。
2. **直接引语与转述严格区分**：凡加双引号（`“……”`）直接引述库内文献原话，所挂 `[[E..]]` 必须是 `library_quote`（`exact_quote_verified=true`）；对 `library_paraphrase` 只能用你自己的学术语言概括转述，不得加双引号伪造原话。
3. **只学句法骨架、严禁照抄文法卡原句**：借鉴 `style_skeletons` 时，只迁移 `abstract_skeleton` 的句群推进结构与 `connectors` 的转折搭配，填入本文全新的理论与案例内容。
   - 请在 `content_json.style_card_ids_referenced` 中如实填入参考的卡片 ID；
   - 服务器会将草稿与文法卡片的 `original_excerpt` 做连续子串比对（已排除合法引证的 `library_quote`），凡连续超过 10 个汉字（或 8 个英文词）重合即触发防照抄警告，出现警告必须立即改写。
4. **段落四步弧线、平实不造词、隐身归因与纵向统计同源**：
   - 服务器自动计算**纯正文字数（不含页下注与参考文献）**并写入 `content_json.word_count`，各节与结语篇幅按**“项目显式设定 > 目标期刊库内实证基线 > 通用核心期刊基线”**三级优先级校准（详见 `word_budget_policy`）；
   - 自然段遵循 `section_architecture.paragraph_arc` 的四步推进弧线与句均字数基线，以平实准确的学术语言直陈制度条件与因果传导，**严禁自造未经学界公认的宏大复合词（无论是否加双引号）**，严禁将因果链切碎成口水短句；
   - **正文隐身归因与单方宣示分寸**：除引言文献述评与专门学术史对话外，正文直接陈述经核实的政策判断并将学者/智库姓名移入页下注；引述尚未兑现的官方规划、企业预期或单方报道时，必须显式标明主体口径（如“按研制方公布的估计”“俄方宣布拟于……”），绝不写成既成事实；
   - **跨年纵向统计表同源复算**：跨年度纵向统计表必须采用同一权威报告最新版本的完整回溯序列（若有口径折断须在表注说明），并逐行复算分项与合计，严禁把不同年份报告的当期初值机械拼接；
   - **全篇防重复与章节段落自然衔接**：落笔与保存时对照 `cross_section_anti_redundancy_and_flow` 严守各章职责边界，禁止跨章节或同节前后段重复铺陈相同背景、政策定义或同一案例事实，并确保章与章、段与段之间以实质逻辑自然承接；
   - 服务器统一执行行文记忆文风体检与跨节重复扫描（存入 `content_json.style_check`）：确有实质学术理由保留受限句式时，在 `content_json.style_overrides` 中写明 `[{ "rule_id": "...", "reason": "..." }]`。
5. **诚实标注未决事项**：若某处经验细节仍待 Jasmine 拍板或补材料，绝不自行编造史实填空；在正文中如实收束论证边界，并将待补事项写入 `content_json.open_issues`，同时在 `content_json.transition_to_next` 写清与下一节的衔接逻辑。

### 3. 提交、修订、行文沉淀与逐节认可

1. 起草完成后调用 `save_project_artifact(project_id, kind="section_draft", section_key="...", content_md, content_json)`。
2. 若返回 `warnings`（如跨章节重复论述提示、疑似照搬文法卡、行文规则告警、直接引语挂了转述编号、字数严重偏离预算），或首稿返回 `framework_landing` 提示核心机制/竞争对话/适用边界尚未落纸，或修订稿返回 `depth_retention` 静默保深提示（检测到丢失核心学理概念、竞争性解释排他命题、证据/条件边界、文号/引注标记，或出现**因果传导链压扁 `causal_flattened` / 学术复句碎化坍缩 `syntactic_atomization`**，绝不以总字数增减做武断卡控），**先调用 `save_project_artifact(..., artifact_id=刚生成的草稿ID)` 原地修正补齐**，再向 Jasmine 呈现干净正文（严禁把内部保深自检清单贴到对话里烦扰她）。
3. 向 Jasmine 展示该节全文（或核心段落 + 结构与证据对照说明：纯正文实测字数、使用了哪些 `[[E..]]`、有哪些 `open_issues`）。
4. **半成品论文接力精修模式（`diagnose_relay_manuscript`）**：
   - 当 Jasmine 交给你一篇外部未完成稿件要求接力续写、去 AI 味并消除重复与逻辑断层时，导入各节或传入 `raw_markdown` 调用 `diagnose_relay_manuscript`：
     - **保原题与标题骨架（`original_heading_skeleton`）**：默认保留原作者题目（或仅作平实微调，严禁强套“XX与XX：”预设二元概念大帽子）及原有一、二、三级标题体系，仅微调表述不严谨或漏序号的小标题；
     - **继承原注并单列出入核对（`original_footnotes_inventory`）**：完整保留原稿中准确权威的中/外文一手及学术引注并按目标期刊注释体例统一格式化，对页码、译名或公开访问范围有出入处单独附《原注核对说明》；
     - 对照 `extracted_locks`、`cross_section_redundancies`、`coherence_and_transition_gaps` 与 `journal_word_baseline`，逐节执行“保骨架与原注 → 锁核去造词 → 全文消重与自然衔接 → 对齐目标刊纯正文及结语篇幅”。
5. **必经人在回路与行文学习闭环**：
   - 她对句式/文风提出批评 → 调 `get_reading_guide("style_memory")`：先 `add_note(author="user", style_feedback=true, project_id=...)` 保留原话，再用 `propose_style_rule` 沉淀规则（未指定特定范围则按通用中文学术要求沉淀，指定特定期刊/章节/项目则严格按对应作用域沉淀；冲突时必调 `get_style_conflict_cases` 摆出库内上下文请她裁决）；局部改写单段或单句时务必传 `project_id` + `section_key` 调用 `suggest_rewrites`，由服务器同步核查上下段自然衔接与全篇防重复；
   - 她直接粘贴了自己亲手改写的本节正文 → 调用 `record_user_revision(project_id, section_key, content_md, approve=...)`；
   - 她明确表态认可该节后 → 调用 `review_project_artifact(artifact_id=..., decision="approve", user_confirmation=她的原话)`，再按 `next_step` 进入下一节。
   - 当大纲全部章节均获 `approved` 后，项目自动推进到 `review`（S7 统稿审校阶段）。
