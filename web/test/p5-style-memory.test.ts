import { describe, expect, it } from 'vitest';
import { addEvidence } from '../../src/db/evidence';
import { findJournalByName } from '../../src/db/journals';
import { lintManuscript } from '../../src/db/manuscript';
import { createPaper, getPaper, replacePages } from '../../src/db/papers';
import {
  createWritingProject,
  getProjectState,
  reviewProjectArtifact,
  saveProjectArtifact,
  saveUserSectionRevision,
} from '../../src/db/projects';
import { getSectionBrief } from '../../src/db/section-brief';
import { saveStyleCardsBatch } from '../../src/db/style';
import {
  annotateCards,
  evaluateDraftStyle,
  getPassageContext,
  getStyleConflictCases,
  getStyleRule,
  listStyleExemplars,
  proposeStyleRule,
  recordStyleAdjudication,
  resolveApplicableRules,
  reviewStyleRule,
  suppressionFor,
} from '../../src/db/style-memory';
import { fetchStyleCardsForWriting } from '../../src/db/writing';
import { diffSentences, runDetector } from '../../src/domain/style-detectors';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'antigravity', model: 'gemini-3.1-pro' };

const INTRO_PAGE =
  '近年来，大国围绕外空规则的竞争明显加剧，美欧在轨道资源分配上的分歧逐渐公开化。本文将从制度供给、议程设置与联盟协调三个层面考察这一过程，并说明其对全球外空治理的含义。由此引出的问题是，规则竞争为何在近期迅速升温。';
const CARD_A_EXCERPT = '本文将从制度供给、议程设置与联盟协调三个层面考察这一过程，并说明其对全球外空治理的含义。';
const DESIGN_PAGE =
  '本文旨在回答两个相互关联的问题：第一，规则竞争如何改变主要国家的外空政策选择；第二，这些选择又如何反作用于多边谈判进程。为此，下文以联合国外空委近十年的会议记录为主要材料。';
const CARD_B_EXCERPT = '本文旨在回答两个相互关联的问题：第一，规则竞争如何改变主要国家的外空政策选择；第二，这些选择又如何反作用于多边谈判进程。';

/** Jasmine 在 Codex 写作项目中批评的 v1 引言句（原话笔记 nt_01MAH5Y4NBCBZHG7WH7MN0TWQK 所引）。 */
const CODEX_V1 = [
  '人工智能与太空活动的结合已涉及不同任务、参与主体和政策工具。本文考察美国围绕空间科研、任务运行与商业在轨计算，对人工智能研发、采用及相关监管作出的政策安排，区分地面空间数据分析、在轨边缘处理与大型轨道数据中心 [[E1]]。',
  '本文将分析重心进一步落实到具体政策过程，追踪任务如何进入议程、参与主体如何组织资源、主管机构如何选择和运用政策工具。研究从任务需求、既有供给与部门权限的关联入手，辨析总体战略取向如何转化为不同的工具组合，同时区分议程宣示、组织安排、资源投入、任务交付及其实际影响。',
  '本文采用过程追踪法，材料来源主要为白宫、NASA与FCC的公开文件，研究时段为2025年1月至2026年11月。',
].join('\n\n');

/** Jasmine 认可方向的 v2 引言正文（去掉脚注标记）。 */
const CODEX_V2 = [
  '2026年7月，美国国家航空航天局（NASA）宣布支持“创世纪计划”，希望借助人工智能，更充分地利用长期积累的空间科学数据 [[E1]]。同年11月，美国联邦通信委员会（FCC）对SpaceX轨道数据中心系统的通信许可申请作出部分批准、部分暂缓的附条件决定。NASA着眼于既有科研任务，FCC面对的则是企业提出的商业开发申请。',
  '这些举措有着政策前史。特朗普第一任期的国家太空政策已强调商业采购和公私合作；拜登政府时期，NASA也已设置首席人工智能官，负责统筹相关工作。由此，本文要回答的问题是：特朗普第二任期如何在既有政策基础上推进太空人工智能发展，相关政策选择又是怎样形成的？',
  '已有研究将美国太空算力布局置于大国战略竞争中考察，并讨论其可能造成的安全后果。不过，战略目标如何影响具体政策，还涉及政府在技术发展中发挥怎样的作用。有关人工智能基础设施和政府技术治理的讨论，已揭示科技企业对政策推进的影响；商业航天研究也表明，政府采购能够为商业能力的发展提供需求。',
  '政策出台之后能否达到预期目标，还取决于其实施情况。FCC作出许可决定，尚不足以证明轨道数据中心已投入运营；科研机构报告试验进展，也不能据此认定相关技术已经具备持续服务能力。本文在分析政策形成原因的同时，将结合实施进展讨论其战略影响，并进一步考察中国应如何应对。',
].join('\n\n');

async function seed(db: D1Database) {
  const mir = (await findJournalByName(db, '现代国际关系'))!;
  const paperId = await createPaper(
    db,
    {
      sha256: 'f'.repeat(64),
      title: '外空规则竞争与大国政策选择',
      authors: [{ name: '李雷', affiliation: '某研究院' }],
      journal_id: mir.id,
      pub_year: 2025,
      issue: '6',
      page_start: '12',
      page_end: '30',
      printed_page_offset: 11,
      file_size: 2048,
      page_count: 2,
      keywords: ['外空治理'],
      language: 'zh',
    },
    USER,
  );
  await replacePages(
    db,
    paperId,
    [
      { pdf_page: 1, printed_page: '12', body_text: INTRO_PAGE, footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
      { pdf_page: 2, printed_page: '13', body_text: DESIGN_PAGE, footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
    ],
    11,
    USER,
  );
  const paper = (await getPaper(db, paperId))!;
  const cards = await saveStyleCardsBatch(
    db,
    paper,
    [
      {
        section_type: 'introduction',
        rhetorical_move: '肯定前人并指明机制黑箱',
        original_excerpt: CARD_A_EXCERPT,
        excerpt_pdf_page: 1,
        abstract_skeleton: '本文将从 [维度甲]、[维度乙] 与 [维度丙] 三个层面考察 [核心过程]，并说明其对 [治理领域] 的含义。',
        connectors: ['从……三个层面考察……', '并说明其对……的含义'],
        usage_notes: '引言交代分析框架',
      },
      {
        section_type: 'research_design',
        rhetorical_move: '肯定前人并指明机制黑箱',
        original_excerpt: CARD_B_EXCERPT,
        excerpt_pdf_page: 2,
        abstract_skeleton: '本文旨在回答两个相互关联的问题：第一，[自变量] 如何改变 [行为体] 的 [政策选择]；第二，[政策选择] 又如何反作用于 [制度进程]。',
        connectors: ['旨在回答两个相互关联的问题：第一，……第二，……'],
        usage_notes: '研究设计节列出研究问题',
      },
    ],
    USER,
  );
  expect(cards.saved_count).toBe(2);
  const cardA = cards.results[0]!.id!;
  const cardB = cards.results[1]!.id!;

  const { project, brief } = await createWritingProject(db, { direction: '特朗普第二任期美国太空人工智能政策', target_journal_ids: [mir.id] }, AI);
  await reviewProjectArtifact(db, brief.id, { decision: 'approve', note: '方向确认' }, AI);
  await saveProjectArtifact(
    db,
    {
      project_id: project.id,
      kind: 'outline',
      skip_gate_reason: '测试直达 S4 结构阶段',
      content_md: '# 论文结构\n\n引言\n一、研究设计\n二、结论',
      content_json: {
        target_journal: '现代国际关系',
        total_word_budget: 1500,
        sections: [
          { section_key: 's0_intro', heading: '引言', section_type: 'introduction', purpose: '提出问题', moves: ['推进论证'], word_budget: 600, evidence_slots: [], citation_slots: [] },
          { section_key: 's1_design', heading: '一、研究设计', section_type: 'research_design', purpose: '研究问题与材料', moves: ['推进论证'], word_budget: 500, evidence_slots: [], citation_slots: [] },
          { section_key: 's2_conc', heading: '二、结论', section_type: 'conclusion', purpose: '总结', moves: ['推进论证'], word_budget: 400, evidence_slots: [], citation_slots: [] },
        ],
      },
    },
    AI,
  );
  const st = (await getProjectState(db, project.id))!;
  const outlineId = st.artifacts.find((a) => a.kind === 'outline')!.effective!.id;
  await reviewProjectArtifact(db, outlineId, { decision: 'approve', note: '结构认可' }, AI);
  await addEvidence(
    db,
    project.id,
    { kind: 'library_paraphrase', section_key: 's0_intro', paper_id: paperId, pdf_page: 1, claim_or_summary: '外空规则竞争近期升温' },
    AI,
  );
  return { mir, paperId, cardA, cardB, project };
}

const META_RULE = {
  statement: '引言不用“本文将从……层面展开”式的元叙事交代结构，直接以经验困惑与研究问题推进',
  rule_kind: 'avoid' as const,
  scope_level: 'section_type' as const,
  section_type: 'introduction' as const,
  detector: { type: 'builtin' as const, id: 'meta_narration' as const },
  origin: 'user_correction' as const,
  user_quote: '你引言里的有些表述AI痕迹就比较明显',
};

describe('P5 行文记忆 × 库内文法协同', () => {
  it('候选规则只在来源项目内按提示生效；提出时自动做库内核验并给出带上下文的冲突样本', async () => {
    const db = new MemoryD1().asD1();
    const { mir, cardA, project } = await seed(db);

    await expect(proposeStyleRule(db, AI, { ...META_RULE, user_quote: null, project_id: project.id })).rejects.toMatchObject({ code: 'quote_required' });

    const res = await proposeStyleRule(db, AI, { ...META_RULE, project_id: project.id }, { session_id: 'ss_test' });
    expect(res.rule.status).toBe('candidate');
    expect(res.corpus_evidence.triggered_cards).toBeGreaterThanOrEqual(1);
    const c = res.conflict_cases.find((x) => x.card_id === cardA)!;
    expect(c).toBeTruthy();
    expect(c.paper_title).toBe('外空规则竞争与大国政策选择');
    expect(c.journal).toBe('现代国际关系');
    expect(c.printed_page).toBe('12');
    expect(c.context_before).toContain('分歧逐渐公开化');
    expect(c.context_after).toContain('由此引出的问题');

    const here = await resolveApplicableRules(db, { journal_id: mir.id, section_type: 'introduction', project_id: project.id });
    const mine = here.find((a) => a.rule.id === res.rule.id)!;
    expect(mine.candidate_local).toBe(true);
    expect(mine.effective_severity).toBe('hint');
    const elsewhere = await resolveApplicableRules(db, { journal_id: mir.id, section_type: 'introduction', project_id: 'wp_other' });
    expect(elsewhere.some((a) => a.rule.id === res.rule.id)).toBe(false);
    const noProject = await resolveApplicableRules(db, { journal_id: mir.id, section_type: 'introduction' });
    expect(noProject.some((a) => a.rule.id === res.rule.id)).toBe(false);

    // 作用域越具体、来源越接近 Jasmine，优先级越高
    const specific = await proposeStyleRule(db, USER, {
      statement: '《现代国际关系》引言不写“具有重要的理论与现实意义”',
      rule_kind: 'avoid',
      scope_level: 'journal_section',
      journal_id: mir.id,
      section_type: 'introduction',
      detector: { type: 'regex', pattern: '具有重要的理论与现实意义' },
      origin: 'user_correction',
    });
    expect(specific.rule.status).toBe('active');
    const ordered = await resolveApplicableRules(db, { journal_id: mir.id, section_type: 'introduction', project_id: project.id });
    const idx = (id: string) => ordered.findIndex((a) => a.rule.id === id);
    expect(idx(specific.rule.id)).toBeLessThan(idx('sr_builtin_cliche'));

    // 跨项目生效须 Jasmine 原话
    await expect(reviewStyleRule(db, AI, { rule_id: res.rule.id, action: 'activate' })).rejects.toMatchObject({ code: 'confirmation_required' });
    const act = await reviewStyleRule(db, AI, { rule_id: res.rule.id, action: 'activate', user_confirmation: '可以，所有中文引言都这样' });
    expect(act.rule.status).toBe('active');
    const after = await resolveApplicableRules(db, { journal_id: mir.id, section_type: 'introduction', project_id: 'wp_other' });
    expect(after.find((a) => a.rule.id === res.rule.id)?.effective_severity).toBe('warn');
  });

  it('内置检测按目标期刊同章节已认可卡片校准：研究设计节的“第一……第二……第三”降为提示，引言仍告警', async () => {
    const db = new MemoryD1().asD1();
    const { mir, project } = await seed(db);
    const md = '第一，规则竞争如何改变主要国家的政策选择。第二，政策选择如何影响多边谈判。第三，谈判结果如何反馈到国内议程。';
    const design = await evaluateDraftStyle(db, { md, ctx: { journal_id: mir.id, section_type: 'research_design', language: 'zh', project_id: project.id } });
    const d = design.items.find((i) => i.rule_id === 'sr_builtin_numbered')!;
    expect(d.severity).toBe('hint');
    expect(d.calibrated).toContain('降为提示');
    expect(design.warnings.some((w) => w.includes('sr_builtin_numbered'))).toBe(false);

    const intro = await evaluateDraftStyle(db, { md, ctx: { journal_id: mir.id, section_type: 'introduction', language: 'zh', project_id: project.id } });
    expect(intro.items.find((i) => i.rule_id === 'sr_builtin_numbered')?.severity).toBe('warn');
    expect(intro.warnings.some((w) => w.includes('sr_builtin_numbered'))).toBe(true);
  });

  it('三次“任何情况都不能写”后抑制等级升至 2：冲突卡被排除、简报强约束、保存与统稿一致告警但不阻断', async () => {
    const db = new MemoryD1().asD1();
    const { cardA, project } = await seed(db);
    expect(suppressionFor(3, 0)).toBe(2);
    expect(suppressionFor(3, 1)).toBe(1);
    expect(suppressionFor(0, 2)).toBe(0);

    const { rule } = await proposeStyleRule(db, AI, { ...META_RULE, project_id: project.id });
    const cases = await getStyleConflictCases(db, rule.id);
    expect(cases.cases[0]?.card_id).toBe(cardA);

    const r1 = await recordStyleAdjudication(db, AI, {
      rule_id: rule.id,
      case_kind: 'card',
      card_id: cardA,
      excerpt: CARD_A_EXCERPT,
      verdict: 'never',
      user_reason: '这种“从三个层面考察”的写法在引言里一定不能用',
    });
    expect(r1.rule.suppression_level).toBe(1);
    // 抑制等级 ≥1 时，即使是候选规则也升为告警
    const ev1 = await evaluateDraftStyle(db, {
      md: '本文将从三个方面展开讨论。',
      ctx: { section_type: 'introduction', language: 'zh', project_id: project.id },
    });
    expect(ev1.items.find((i) => i.rule_id === rule.id)?.severity).toBe('warn');

    for (const ex of ['本文拟从议程、组织与工具三方面展开。', '本研究首先梳理政策文本。']) {
      await recordStyleAdjudication(db, AI, { rule_id: rule.id, case_kind: 'draft_sentence', excerpt: ex, verdict: 'never', user_reason: '还是不能这样写' });
    }
    const saved = (await getStyleRule(db, rule.id))!;
    expect(saved.firm_never_count).toBe(3);
    expect(saved.suppression_level).toBe(2);

    // 检索：本项目内排除冲突卡；其他场景（候选规则不生效）不受影响
    const inProject = await fetchStyleCardsForWriting(db, { journal: '现代国际关系', section_type: 'introduction', project_id: project.id });
    expect(inProject.cards.some((c) => c.id === cardA)).toBe(false);
    expect(inProject.excluded_by_style_memory?.count).toBeGreaterThanOrEqual(1);
    const outside = await fetchStyleCardsForWriting(db, { journal: '现代国际关系', section_type: 'introduction' });
    expect(outside.cards.some((c) => c.id === cardA)).toBe(true);

    const brief = await getSectionBrief(db, project.id, 's0_intro');
    const packRule = brief.style_memory.rules.find((r) => r.id === rule.id)!;
    expect(packRule.suppression_level).toBe(2);
    expect(packRule.instruction).toContain('强约束');

    const draft = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's0_intro',
        content_md: '外空规则竞争近期明显升温 [[E1]]。本文将从制度供给与联盟协调两个层面考察这一过程。',
        content_json: { heading: '引言' },
      },
      AI,
    );
    const w = draft.artifact.warnings.find((x) => x.includes(rule.id));
    expect(w).toContain('多次明确否定');

    const lint = await lintManuscript(db, project.id);
    const issue = lint.issues.find((i) => i.code === 'style_rule' && i.message.includes(rule.id));
    expect(issue?.section_key).toBe('s0_intro');
    expect(issue?.severity).toBe('warning');
  });

  it('“这里可以写”裁决把章节列为豁免，卡片标为例外而非张力', async () => {
    const db = new MemoryD1().asD1();
    const { mir, cardB, project } = await seed(db);
    const { rule } = await proposeStyleRule(db, USER, {
      statement: '正文不以“第一，……第二，……”机械枚举推进论证，改用实质命题衔接',
      rule_kind: 'avoid',
      scope_level: 'language',
      language: 'zh',
      detector: { type: 'builtin', id: 'numbered_enumeration', params: { loose: true, min_items: 2 } },
      origin: 'user_correction',
    });
    const before = await annotateCards(db, [cardB], await resolveApplicableRules(db, { journal_id: mir.id, section_type: 'research_design' }));
    expect(before.get(cardB)!.tension.some((t) => t.rule_id === rule.id)).toBe(true);

    const adj = await recordStyleAdjudication(db, USER, {
      rule_id: rule.id,
      case_kind: 'card',
      card_id: cardB,
      excerpt: CARD_B_EXCERPT,
      verdict: 'allowed_here',
      user_reason: '研究设计里列研究问题可以这样写，正文推进论证时不行',
      learned_condition: '研究设计节列出研究问题时',
      applies_to_section_type: 'research_design',
    });
    expect(adj.rule.exempt_section_types).toContain('research_design');

    const md = '第一，规则竞争如何改变政策选择；第二，政策选择如何影响谈判。';
    const design = await evaluateDraftStyle(db, { md, ctx: { journal_id: mir.id, section_type: 'research_design', project_id: project.id } });
    expect(design.items.some((i) => i.rule_id === rule.id)).toBe(false);
    const theory = await evaluateDraftStyle(db, { md, ctx: { journal_id: mir.id, section_type: 'theory_framework', project_id: project.id } });
    expect(theory.items.find((i) => i.rule_id === rule.id)?.severity).toBe('warn');

    const ann = await annotateCards(db, [cardB], await resolveApplicableRules(db, { journal_id: mir.id, section_type: 'theory_framework' }));
    expect(ann.get(cardB)!.exceptions.some((e) => e.rule_id === rule.id)).toBe(true);
    expect(ann.get(cardB)!.tension.some((t) => t.rule_id === rule.id)).toBe(false);
  });

  it('回放 Codex 引言：v1 触发并列短语 / 元叙事 / 引言方法段规则，Jasmine 改写 v2 认可后生成金标正反例并记 fixed', async () => {
    const db = new MemoryD1().asD1();
    const { mir, project } = await seed(db);
    const base = { origin: 'user_correction' as const, source_note_ids: ['nt_01MAH5Y4NBCBZHG7WH7MN0TWQK'], project_id: project.id };
    const r1 = await proposeStyleRule(db, AI, {
      ...base,
      statement: '不用三项以上抽象名词并列短语堆叠论述；并列只保留在确有实质比较或分类之处',
      rule_kind: 'avoid',
      scope_level: 'language',
      language: 'zh',
      exceptions: '实质性比较或类型学分类',
      detector: { type: 'builtin', id: 'abstract_parallel' },
    });
    const r2 = await proposeStyleRule(db, AI, { ...base, ...META_RULE, user_quote: null });
    const r4 = await proposeStyleRule(db, AI, {
      ...base,
      statement: '《现代国际关系》引言不集中交代研究方法、材料与时段，放到第一节开头或注释',
      rule_kind: 'structure',
      scope_level: 'journal_section',
      journal_id: mir.id,
      section_type: 'introduction',
      exceptions: '方法本身即本文贡献时',
      detector: { type: 'builtin', id: 'method_paragraph_in_intro' },
    });
    // Jasmine 确认 R1、R2 跨项目生效；R4 仍为本项目候选
    await reviewStyleRule(db, AI, { rule_id: r1.rule.id, action: 'activate', user_confirmation: '并列短语这条所有中文写作都适用' });
    await reviewStyleRule(db, AI, { rule_id: r2.rule.id, action: 'activate', user_confirmation: '引言元叙事这条也通用' });

    const v1 = await saveProjectArtifact(
      db,
      { project_id: project.id, kind: 'section_draft', section_key: 's0_intro', content_md: CODEX_V1, content_json: { heading: '引言' } },
      AI,
    );
    const check1 = v1.artifact.content_json.style_check as { warned_rule_ids: string[]; hints: string[] };
    expect(check1.warned_rule_ids).toEqual(expect.arrayContaining([r1.rule.id, r2.rule.id]));
    expect(check1.hints.some((h) => h.includes(r4.rule.id))).toBe(true);

    const v2 = await saveUserSectionRevision(db, { project_id: project.id, section_key: 's0_intro', content_md: CODEX_V2, approve: true }, AI);
    expect(v2.artifact.status).toBe('approved');
    expect(v2.artifact.created_by).toBe('user');
    expect(v2.style_learning?.revision_pairs).toBeGreaterThan(0);
    const check2 = v2.artifact.content_json.style_check as { triggered_rule_ids: string[] };
    expect(check2.triggered_rule_ids).not.toContain(r1.rule.id);
    expect(check2.triggered_rule_ids).not.toContain(r2.rule.id);
    expect(check2.triggered_rule_ids).not.toContain(r4.rule.id);

    const ex = await listStyleExemplars(db, { project_id: project.id });
    expect(ex.length).toBeGreaterThan(0);
    expect(ex.every((e: { status: string; author_of_after: string }) => e.status === 'gold' && e.author_of_after === 'user')).toBe(true);
    expect((await getStyleRule(db, r1.rule.id))!.fixed_count).toBeGreaterThanOrEqual(1);
    expect((await getStyleRule(db, r2.rule.id))!.fixed_count).toBeGreaterThanOrEqual(1);

    const brief = await getSectionBrief(db, project.id, 's0_intro');
    expect(brief.style_memory.rules.map((r) => r.id)).toEqual(expect.arrayContaining([r1.rule.id, r2.rule.id, r4.rule.id]));
    expect(brief.style_memory.exemplars.some((e) => e.from_same_project)).toBe(true);
  });

  it('检测器与差分、库内上下文的基础行为', async () => {
    const db = new MemoryD1().asD1();
    const { paperId } = await seed(db);
    const ctx = await getPassageContext(db, paperId, 2, CARD_B_EXCERPT);
    expect(ctx.located).toBe(true);
    expect(ctx.printed_page).toBe('13');
    expect(ctx.context_after).toContain('会议记录');

    expect(runDetector({ type: 'builtin', id: 'numbered_enumeration', params: { loose: true } }, '特朗普第一任期与第二任期的政策差异').hits).toHaveLength(0);
    expect(runDetector({ type: 'builtin', id: 'abstract_parallel' }, '区分议程宣示、组织安排、资源投入和任务交付。').hits.length).toBe(1);

    // Jasmine 裁决校准：单处有实质指涉的并列（如 1A/1B/1C）放行，连续多次高频排比并列（如 CODEX_V1）告警
    const clusteredSpec = { type: 'builtin' as const, id: 'abstract_parallel' as const, params: { min_in_window: 2, window_chars: 320 } };
    expect(
      runDetector(
        clusteredSpec,
        '展望未来，太空算力竞争将超越单项技术优劣之争，演变为战略牵引能力、产业组织能力、资本动员能力与规则塑造能力的综合较量。',
      ).hits,
    ).toHaveLength(0);
    expect(
      runDetector(
        clusteredSpec,
        '该“概要”说明了特朗普政府太空战略将在建立有弹性的太空架构、强化太空威慑与作战能力、增强太空基础能力与结构和培育有利的国内外环境四个支柱基础上，实现确立太空领导地位、壮大太空工业基础、维持太空军事霸权三个目标。',
      ).hits,
    ).toHaveLength(0);
    expect(runDetector(clusteredSpec, CODEX_V1).hits.length).toBeGreaterThanOrEqual(4);
    expect(runDetector(clusteredSpec, CODEX_V2).hits).toHaveLength(0);

    const pairs = diffSentences('甲方案涉及任务、主体和工具。乙句不变。', '甲方案着眼于既有科研任务。乙句不变。');
    expect(pairs.length).toBe(1);
    expect(pairs[0]!.after).toContain('既有科研任务');
  });
});
