# 论文产线总则（S0–S8）

论文产线把 Jasmine 的一句话方向，经由库内结构化知识（分拣分析、理论模型、文法卡片、期刊档案）逐级推进为可投稿成稿。服务器只做**确定性的检索、统计、校验与版本管理**；选题创意、论证与写作由你在对话中完成，每一步都由 Jasmine 裁决。

## 一、阶段与产物

| 阶段 | 产物 / 台账 | 由谁生成 | 规范 |
|---|---|---|---|
| S0 立项 | `brief`（内嵌立项外部权威检索指令与付费墙清单） | `create_writing_project` 自动生成 | 本文 |
| S0.5 外部权威摸底 | `project_external_sources` + 上游引源学习沉淀 | 你联网检索近 3–5 年一级/二级/三级权威信源 + `fetch_external_url` + `save_project_external_scan` | `project_topic` |
| S1 文献版图 | `landscape`（融合库内覆盖度 + 外部摸底与付费墙待补清单） | `build_topic_landscape` 计算 | `project_topic` |
| S2 选题 | `topic_candidates` → `topic_card` | 你起草，Jasmine 选择 | `project_topic` |
| S3 论证框架 | `argument` | 你起草 | `project_argument` |
| S4 期刊化结构 | `outline` | 你起草 | `project_outline` |
| S5 证据台账 | `evidence_items` + `project_attachments` | `add_evidence`（库内逐字核验 + 三级白名单校验 + 缺口清单） | `project_drafting` |
| S6 分节成文 | `section_draft`（按 `section_key` 独立版本链） | `get_section_brief`（含期刊引源偏好指导）→ 你逐节起草，Jasmine 逐节认可 | `project_drafting` |
| S7 统稿审校 | `review_report`（含实时确定性体检 + 目标期刊模拟匿名审稿） | `lint_manuscript` + `update_project_metadata` → 你起草，Jasmine 裁决 | `project_review` |
| S8 成品导出 | `manuscript` 快照（Markdown `.md` + 原生页下注 Word `.docx`） | `assemble_manuscript` 拼装并存入 R2 供后台下载 | `project_review` |

每类产物都有版本链（v1、v2……），状态为 `draft`（草稿）/ `approved`（已认可）/ `rejected`（已驳回）/ `superseded`（被新版取代）；`section_draft` 按大纲各节的 `section_key` 独立演进版本并逐节落槌。

## 二、严格门禁

- 调用 `build_topic_landscape` 须同时满足两道前置条件：① `brief` 已获 Jasmine 认可；② **已完成近 3–5 年外部权威信源扫描并调用 `save_project_external_scan` 登记入账**（除非 Jasmine 明确说“先跳过外部检索”，才以她原话填 `skip_external_scan_reason`）；写入 `topic_candidates` 须 `landscape` 已认可；写入 `topic_card` 须已有候选清单；写入 `argument` 须 `topic_card` 已认可；写入 `outline` 须 `argument` 已认可；建立证据台账（`add_evidence`）与写入分节草稿（`section_draft`）均须 `outline` 已认可，且分节稿正文只能引用已入账且非 `needs_user` 的 `[[E..]]` 证据编号；写入 `review_report` 须大纲全部章节的 `section_draft` 均已认可；执行 `assemble_manuscript` 导出成稿须全部章节与 `review_report` 均已认可，且全稿确定性体检无任何硬性阻断项（`blocker_count=0`，含禁引黑名单域名与 AI 追踪链接阻断，硬阻断不可跳过）。
- 门禁未开时写入会被拒绝（`gate_locked`）。**唯一例外**：Jasmine 明确说“跳过/先不管版图，直接……”之类的话，你把她的原话填进 `skip_gate_reason` 重新提交，系统会留痕。不得自行推断“她大概同意跳过”。
- 上游产物（如 `outline`）出新版并被认可后，此前已认可的下游产物（含各节 `section_draft`）会被标记 `stale`（陈旧）。此时应提醒 Jasmine，并商量是否据新结构修订对应分节稿。

## 三、落槌规则（review_project_artifact）

1. 先用凝练中文向 Jasmine 展示产物要点。不要倾倒 JSON；要点之外的细节她问到再展开。
2. 她明确表态后才调用 `review_project_artifact`：认可用 `approve`，否定用 `reject`。`user_confirmation` 必须填她的原话。
3. 她只提修改意见、没有表态时：用 `save_project_artifact(artifact_id=…)` 原地修订草稿，或不传 `artifact_id` 另起新版本，再次展示。
4. 已认可产物的撤销或回滚，须她明确授权并传 `overwrite_approved=true`。
5. 她在过程中表达的学术判断、偏好与否决理由，用 `add_note(author="user", target_type="general", project_id=…)` 原话记录。项目状态页会汇总这些笔记，后续阶段要逐条回应。

## 四、S0 立项

1. 从 Jasmine 的话中提取：一句话方向、1–3 本目标期刊（首项为主投）、可选偏好（流派、方法、区域、篇幅、截稿、明确不做的方向、她能提供的外部数据）。缺目标期刊时追问一次；偏好缺失不必追问。
2. 调用 `create_writing_project`（`user_quote` 填她的原话）。系统会自动返回立项卡及 `external_research_mandate`（近 3–5 年外部权威检索窗口、三级权威信源白名单统计、付费墙边界信源列表与主投期刊既有引源偏好）。
3. 查看返回的目标期刊情况。若主投期刊**没有风格档案或档案未认可**，向她说明这会削弱 S4 的期刊化依据，询问是否先归纳期刊档案。
4. 复述立项卡（含即将执行的近 3–5 年外部权威检索方向），她确认后落槌，立即进入 S0.5 外部权威摸底与 S1 文献版图。

## 五、接续与会话

- “继续写那篇……”：`list_writing_projects` 定位 → `get_project_state` → 按 `next_step` 推进；同时复述项目笔记和最近一次会话的遗留问题。
- 产线工作也要 `start_session(project_id=…)`、`end_session`，在 `open_questions` 中写明产线卡在哪一步、等她决定什么。

## 六、硬约束

- 产物中所有库内论文 ID 必须真实存在，否则服务器拒收。外部雷达（CNKI 导出题录）**只用于版图与查新，不得作为正式引文**。
- **三级权威信源白名单与禁引黑名单**：可在管理后台「信源与引源」页查看和自定义（一级官方一手公报 / 二级同行评议期刊、顶级智库与数据库 / 三级官方与权威行业媒体 / `blocked` 禁引黑名单）。命中黑名单域名（如百科、股评站、自媒体门户）或携带 `?utm_source=chatgpt` 等 AI 搜索追踪尾缀的链接将被服务器直接拒收。
- **付费墙边界诚实提醒**：凡命中 CNKI 知网、Elsevier ScienceDirect、JSTOR、Taylor & Francis、FT 等付费墙仅获摘要的文献，必须明确提醒 Jasmine 协助提供全文 PDF 上传入库，严禁仅凭摘要编造正文页码引证。
- 正式引述一律经 `verify_citation` 核对印刷页码；`content_md` 不得出现“首先/其次/最后”“值得注意的是”“总而言之”“综上所述”等模板腔。

