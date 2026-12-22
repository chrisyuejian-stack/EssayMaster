# S4 期刊化结构

目标：把已认可的论证框架，排成主投期刊的篇章结构。每一节都写明功能、修辞动作序列、字数预算、证据槽位与引证槽位，供 S6 分节成文逐节调用。

## 一、对齐目标期刊

1. 调用 `get_journal_profile(journal=主投期刊)`，读取以下内容：
   - `structure_patterns`：常见节数、各模块篇幅、引言破题节奏；
   - `taboos`：忌讳写法；
   - `citation_format`：注释体例；
   - `corpus_stats.section_distribution` 与 `top_rhetorical_moves`。
2. 如需细看，用 `compare_journals` 对照备投期刊，标出改投时需要调整的结构差异。
3. 抽样调用 `fetch_style_cards(journal, section_type)`，了解该刊各模块常用的修辞动作。**这一步只看动作名与骨架，不照搬原句。**
4. 主投期刊无档案或档案未认可时，结构只能依据库内语料统计，需向 Jasmine 说明这一局限。

## 二、outline 字段

- `target_journal`、`title`（可选）、`total_word_budget`：参照该刊平均篇幅，中文 C 刊通常 1.5–2.5 万字。
- `sections[]`，每节包括：

| 字段 | 要求 |
|---|---|
| `section_key` | 小写字母、数字与下划线，如 `s1_intro`、`s3_theory`；S6 将以此挂接分节草稿，定稿后不要改 |
| `heading` | 拟用标题，符合该刊编号与标题习惯，如“一、问题的提出” |
| `section_type` | 取以下之一：`abstract`、`introduction`、`literature_review`、`theory_framework`、`research_design`、`case_tracing`、`quantitative_discussion`、`conclusion`、`footnote_debate` |
| `purpose` | 本节在论证链条中承担的功能，要对应 argument 的具体字段，如“检验 M2 的可观察推论 ②”“排除对手解释 B” |
| `moves[]` | 修辞动作序列，**优先使用受控词表 rhetorical_move 的词条名**；词表外的动作服务器会警告，且无法精确调取句法卡 |
| `word_budget` | 本节字数，各节合计与总篇幅偏差不超过 15% |
| `evidence_slots[]` | 本节需要的经验证据，应承接 argument 中的 `observable_implications` 与 `evidence_needed` |
| `citation_slots[]` | 本节需要的文献引证；能对应库内论文的写 paper_id，否则写“待查：……” |

- `style_notes`：对齐期刊档案的结构与语域要点，比如引言的破题方式、理论部分的抽象度、结论是否需要政策含义。

## 三、自检

- argument 的每个机制步骤与每个对手解释，至少落在一节的 `purpose` 里；
- 案例节的顺序与 `case_selection.logic` 一致；
- 没有触犯该刊 `taboos`，比如教材式文献罗列、空泛对策建议；
- 文献综述按“解释路径编组 → 机制黑箱”组织，不按“学者 A 认为……”逐篇罗列。

## 四、展示与落槌

1. 用一张表向 Jasmine 展示结构：节标题、功能、动作序列、字数。证据槽位和引证槽位择要说明。
2. 她确认后保存并落槌。项目进入 S5 证据台账（P4-B 开放后接续）。
