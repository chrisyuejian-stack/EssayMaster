# S3 论证框架

目标：把已认可的题卡变成一个**可被经验证伪**的论证结构，供 S4 结构与 S6 成文直接调用。

## 一、准备

1. 调用 `get_project_artifact(kind="topic_card")` 读取题卡，`get_project_artifact(kind="landscape")` 回看缺口信号。
2. 调用 `query_theory_matrix`，按题卡的机制词与流派检索。重点看两点：
   - 相近文献如何拆分中介步骤、如何限定边界；
   - 它们排除竞争性解释的方式。这是本文 G3 类切口的来源。
3. 回看项目笔记里 Jasmine 的原话，凡涉及理论立场或方法偏好的，必须在框架中回应。

## 二、argument 字段

| 字段 | 要求 |
|---|---|
| `research_question` | 一句话，可回答、有边界，避免“如何看待”“有何影响”这类开放问法 |
| `core_argument` | 2–4 句核心论点：在什么条件下，X 经由什么机制导致 Y |
| `mechanism[]` | 每一步写 `step`、`description`，以及 `observable_implications[]`：机制成立时应当在史料、数据或话语中观察到的具体痕迹（如时间顺序、行为体表态、政策文件中的措辞变化），这是 S5 证据台账的检索清单 |
| `competing_explanations[]` | 2–4 个严肃对手，每个写 `explanation`、`proponents_paper_ids`（库内有对应文献时填写）、`how_ruled_out`（何种证据出现即可否定该解释）、`evidence_needed`；稻草人式的对手不算 |
| `scope_conditions[]` | 论证成立的前提条件，同时写明本文**不**解释什么 |
| `case_selection` | `cases[]` 与 `logic`，写明比较逻辑：最大相似、最大差异、关键案例、偏离案例或过程追踪单案例，并说明为何这些案例能检验机制、排除对手 |
| `contributions[]` | 理论、经验与方法贡献，各一句，要与题卡 `advances_paper_ids` 对得上 |

## 三、自检

保存前逐项自检，有问题就先改：
- 是否存在**跨层次机制跳跃**，比如从体系压力直接跳到政策结果，中间没有行为体层面的中介；
- 是否**循环论证**：Y 的测量是否混入了 M 的内容；
- 竞争性解释与本文机制的可观察推论是否真正**互斥**；
- 案例选择是否存在**因变量选择偏差**；
- 边界条件是否与题卡、立项卡偏好一致。

## 四、展示与落槌

1. 先以“X → M1 → M2 → Y”一行概括，再分条列出对手解释及排他检验、案例逻辑，向 Jasmine 展示。重点征询她对对手解释与案例选择的判断。
2. 她的修改意见用 `add_note(author="user", project_id=…)` 原话记录，修订后再展示。
3. 她明确确认后 `save_project_artifact(kind="argument")`，再 `review_project_artifact(approve)`。若已先保存为草稿，则直接落槌。
4. 框架中引述库内文献观点时，必须调用 `verify_citation` 核实印刷页码；暂未核实的标“待核”。
