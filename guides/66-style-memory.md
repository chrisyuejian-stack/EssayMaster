# 作者行文记忆 × 库内文法协同规范（style_memory）

当 Jasmine 在写作或审稿对话中指出某段话“AI 痕迹重”“并列太多”“引言不该这么交代方法”，或者亲手修改了一版正文、要求查看/整理她的文风偏好时，必先阅读本规范。

核心目标：**把 Jasmine 在真实改稿中的行文批评与亲手改写长期沉淀为“情境 + 推进方式 + 例外”的分层规则与去事实化改写范例，同时与库内期刊文法卡、期刊语料基线协同校准而不互相打架**。

---

## 一、六层仲裁次序（引证诚信永远高于文风，文风绝不硬性阻断）

任何写作、简报、分节保存体检与统稿体检，统一遵守以下优先级（由高到低）：

1. **引证零幻觉与证据台账**：`[[E..]]` 必须已入账且非 `needs_user`，库内直接引语必经逐字核验；
2. **反照抄文法卡原句**：只学句法推进结构，绝不照搬文法卡原句中的具体史实与超过 10 个连续汉字的表述；
3. **Jasmine 生效的行文规则**：作用域越具体优先级越高（`项目 > 期刊·章节 > 期刊 > 章节 > 语言 > 全部写作`）；
4. **目标期刊风格档案红线与篇章结构**；
5. **文法卡句法骨架**：与 Jasmine 规则存在张力（`tension_with_rules`）的卡片，**只借论证推进结构与问题切入角度，避开冲突的具体句式**（卡片本身绝不被取消 `approved` 资格）；
6. **模型默认写作习惯**。

> **铁律**：行文规则最高严重度为 `warn`（告警），**永远不构成阻止保存或阻止导出的硬性阻断（`blocker`）**。若某节确有充分学术理由保留某种受限句式（例如并列项本身是实质比较的三个机构方案），可在分节稿 `content_json.style_overrides` 中填入 `[{ "rule_id": "sr_...", "reason": "实质制度方案比较，非抽象名词堆砌" }]` 显式声明豁免。

---

## 二、从 Jasmine 的批评中提炼规则的标准动作链

当 Jasmine 批评某句/某段写法（如“并列短语太多”“引言不需要单列一段讲方法和材料”）时，依次执行以下四步：

### 第 1 步：原话留痕
调用 `add_note(author="user", style_feedback=true, project_id=..., content=她的原话)`，拿到 `note_id`。**严禁改写或浓缩她的原话**。

### 第 2 步：提炼“情境 + 推进方式 + 例外”规则（禁设死板词黑名单）
调用 `propose_style_rule`，遵守以下提炼准则：
- **写清情境与推进方式，不设机械禁词表**：
  - 不合格示例：`禁止使用顿号和“本文”`。
  - 合格示例：`statement="不用三项以上抽象名词并列短语堆叠论述；能写出具体机构行动时直接以行为体作主语"`，`applies_when="中文正文各章节阐述政策过程与因果机制时"`，`exceptions="并列项用于实质性跨案例比较或正式类型学划分时不受限"`。
- **选准作用域（`scope_level`）与检测器（`detector`）**：
  - 若针对某刊某节（如《现代国际关系》引言不单列方法材料段），设为 `journal_section` 并指定 `journal` + `section_type`；
  - 若针对所有中文引言（如引言少用“本文将从……层面展开”的元叙事句），设为 `section_type`（`introduction`）；
  - 若针对全部中文学术写作，设为 `language`（`zh`）；
  - 可绑定内置检测器（`cliche_phrases` / `shouxian_qici` / `numbered_enumeration` / `repeated_paragraph_opener` / `meta_narration` / `abstract_parallel` / `dense_enumeration` / `method_paragraph_in_intro` / `capital_metonymy`〔首都借代国家〕 / `quoted_abstract_and_vague`〔双引号抽象短语与“相关……”含混指代〕）或克制的正则检测器；若未传 `detector`，服务器也会根据规则表述自动识别匹配的内置检测器或编译禁用词表/模板句型；纯高阶语义或章法立场原则（如“一句围绕一个核心判断”“按国际政治解释需要取舍技术信息”）可显式传 `detector=null`（作为写前简报与改写保深规范注入生效，不作字面机械扫描）。
- **候选规则项目内即刻试行、跨项目必经确认**：
  - AI 调用 `propose_style_rule` 生成的规则默认为 `status="candidate"`；传入 `project_id` 后，它**立即在该项目内按提示级（`hint`）试行**，不影响其他项目；
  - 只有当 Jasmine 在对话中明确表态同意（如“可以，以后中文论文都按这个来”），才可调用 `review_style_rule(rule_id=..., action="activate", user_confirmation=她的原话)` 升级为跨项目生效（`active`）。

### 第 3 步：核查库内证据，冲突时必摆库内原文请她逐案裁决（机制 7）
`propose_style_rule` 会自动扫描库内已精读文法卡与 `journal_style_metrics` 语料基线，返回 `corpus_evidence` 与 `conflict_cases`。
- **若库内写法与规则一致**（`triggered_cards = 0`）：简明告知 Jasmine“库内同刊同章节卡片均支持这一要求”，并询问是否确认跨项目生效。
- **若规则与库内文法卡或期刊统计存在冲突**（如库内《现代国际关系》或《世界经济与政治》部分已认可卡片使用了同类句式）：
  1. **严禁私自替她抹平冲突，也严禁擅自推翻她的意见**；
  2. 调用 `get_style_conflict_cases(rule_id=...)`（或直接使用 `propose_style_rule` 返回的 `conflict_cases`），把 **2–4 个库内真实样本**清晰摆给 Jasmine，每条样本必须交代：
     - **出处**：《期刊名》、论文标题、所属章节、**印刷页码**；
     - **命中原句与前后约 120 字上下文**（`context_before` + 原句 + `context_after`），让她看清原作者在什么语境下这样写；
  3. 请 Jasmine 对样本对应的情境作出裁决，并调用 `record_style_adjudication` 原话记录：
     - **`verdict="allowed_here"`（那个情况下可以写）**：填入她指出的可写条件 `learned_condition`（若整类章节均可豁免，填 `applies_to_section_type`，如 `research_design`），该卡片转为 `exception` 例外示范，必要时配合 `review_style_rule(action="narrow")` 把例外写进 `exceptions`；
     - **`verdict="disallowed_here"`（这个情况下也不能写）**：记录具体情境原因，冲突卡片在检索中降权并加注张力提醒；
     - **`verdict="never"`（斩钉截铁任何情况都不能写）**：累计有效否定次数（`firm_never - allowed_here`）。达到 1 次升为抑制等级 1（告警 + 冲突卡明显降权）；**累计达到 3 次升为抑制等级 2**（`fetch_style_cards` 自动排除冲突卡片、简报下达强约束指令、体检醒目告警，使该写法出现概率极低，但仍不设硬性阻断）。

### 第 4 步：回挂学术锚点与段落弧线、静默执行“换句法不降维”改写
调用 `suggest_rewrites(text=待改段落, journal=..., section_type=..., project_id=..., section_key=...)`（凡属写作项目内的段落或分节改写，**必须同时传 `project_id` 与 `section_key`**，由服务器自动回挂题卡谜题、论证框架机制/竞争性解释、本节 `[[E..]]` 证据精确命题、关联理论模型、`paragraph_arc` 段落四步论证弧线，并在 `journal_paths` 中附原刊语域密度原句 `reference_only_excerpt`；若系外部导入的全篇半成品接力精修，先调 `diagnose_relay_manuscript` 一次性锁定全稿学术锚点、跨节重复段对与段间衔接断层）：
- **局部改写静默保深四铁律（内部强制核对，不考核字数增减，严禁向 Jasmine 贴保深自检清单）**：
  1. **不压扁中介机制（防 `causal_flattened`）**：保留 `X → M → Y` 的中间制度/认知/资源传导环节与条件/让步从句骨架，绝不为了消去长句或模板词而缩句为“X 对 Y 有显著影响”的平铺判断；
  2. **不抹除排他与边界命题**：原段中的竞争性解释排除句（如“不能仅由……解释”“并非充分解释”）以及证据效力/条件边界限定句（如“尚不足以证明……”“受制于/有赖于……”），改写后必须完整保留学理张力；
  3. **不泛化专业概念与一手事实颗粒度**：保留理论概念词根、引号界定术语以及法案/许可/文号的精确技术法律限定（如具体授权范围、条款号、`[[E..]]` 绑定），严禁偷懒替换为日常上位泛词；
  4. **不把厚重学术复句切碎成口水短句（防 `syntactic_atomization`）**：消除高频连续排比与密集套话，遵循 `paragraph_arc` 的四步推进节奏与目标刊句长 P50 基线，写出**“带让步/条件/范围限定从句 + 密集专业概念主干 + 强因果谓语”**的核心期刊书面语复句。
- 拟好改写稿后，可先传入 `suggest_rewrites(..., candidate_rewrite=改写草稿)` 做一次内部静默自检；确认文风告警消除且 `depth_retention.preserved = true`（`causal_flattened = false` 且 `syntactic_atomization = false`）后，直接向 Jasmine 输出干净学术正文（无需来回汇报“保留了哪些学术要素”）。

---

## 三、从 Jasmine 亲手改写中学习（最强学习信号）

1. **对话中粘贴改写稿**：当 Jasmine 直接发来她亲手改写的一节或几段正文时，调用 `record_user_revision(project_id, section_key, content_md, approve=...)`（若她同时明确定稿则传 `approve=true` 及 `user_confirmation`）。系统会保存为 `created_by="user"` 的新版本，自动与上一版做句级差分生成改写对（`style_exemplars`），并在认可时自动升级为 `gold` 范例、为本版已消除告警的规则记 `fixed_count + 1`。
2. **后台在线改写**：Jasmine 也可在 Web 后台「写作项目 → 产物全文审阅 → 在线改写本节」直接改稿保存，后台走同一差分与范例升级流水线。
3. **跨项目去事实化提炼**：同项目内的改写对可直接注入简报；若某组改写对极具代表性、值得跨项目复用，调用 `curate_style_exemplar` 为其补写一句话病因 `diagnosis` 以及**彻底剥离年份、数字、机构英文缩写与《篇名》的纯句式骨架**（`before_skeleton` / `after_skeleton`），设为 `status="gold"`。服务器会校验骨架中无专名硬编码残留，跨项目简报只注入骨架、绝不污染其他项目的经验事实。

---

## 四、日常维护与语料基线更新

- **开场自动唤醒**：`start_session` 会自动返回 `style_memory_digest`（当前生效规则、待确认作用域的候选规则、强抑制规则与待裁决冲突数），写作前无需 Jasmine 重复叮嘱旧规矩。
- **定期整理（`consolidate_style_memory`）**：当 Jasmine 说“看看/整理一下我的文风规则”或阶段性收工时调用，排查近义重复规则、同作用域“避免/偏好”冲突、长期未触发规则，以及多次带告警仍被她认可放行（`overridden_count >= 3`）建议收窄的规则，汇总请她拍板。
- **重算期刊章节基线（`refresh_style_baselines`）**：每完成一批论文精读入库后调用，只使用已精读论文的正文并按 `section_outline` 切分章节，更新各「期刊 × 章节」的句长、并列密度、元叙事密度、编号枚举比例与方法段比例（P50 / P90），供内置检测与冲突对照使用。
