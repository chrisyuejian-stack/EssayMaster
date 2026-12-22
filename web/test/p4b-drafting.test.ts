import { describe, expect, it } from 'vitest';
import {
  addEvidence,
  createProjectAttachment,
  deleteEvidence,
  listEvidence,
  readProjectAttachment,
  updateEvidence,
} from '../../src/db/evidence';
import { createJournalProfileVersion, findJournalByName, reviewJournalProfile } from '../../src/db/journals';
import { createPaper, getPaper, replacePages } from '../../src/db/papers';
import {
  createWritingProject,
  getProjectState,
  reviewProjectArtifact,
  saveProjectArtifact,
} from '../../src/db/projects';
import { addNote } from '../../src/db/reading';
import { getSectionBrief } from '../../src/db/section-brief';
import { saveStyleCardsBatch } from '../../src/db/style';
import { saveTheoryModel } from '../../src/db/theory';
import type { Env } from '../../src/env';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'antigravity', model: 'gemini-4-neon' };

function mockEnv(db: D1Database): Env {
  const store = new Map<string, Uint8Array>();
  return {
    DB: db,
    PAPERS: {
      put: async (k: string, v: ArrayBuffer | Uint8Array) => {
        const bytes = v instanceof Uint8Array ? v : new Uint8Array(v);
        store.set(k, bytes);
        return { size: bytes.byteLength };
      },
      get: async (k: string) => {
        const b = store.get(k);
        return b ? { body: b } : null;
      },
      delete: async (k: string) => {
        store.delete(k);
      },
    } as unknown as R2Bucket,
    ASSETS: {} as Fetcher,
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD_HASH: 'x',
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
  };
}

async function seedApprovedOutlineProject(db: D1Database) {
  const wep = (await findJournalByName(db, '世界经济与政治'))!;
  const prof = await createJournalProfileVersion(
    db,
    wep.id,
    {
      based_on_paper_ids: [],
      summary: '重因果机制与严密文献靶子对话',
      preferred_moves: '归纳既有解释谱系、指认机制缺口',
      taboos: '忌空泛对策口号与模板排比',
      citation_format: '页下注精确到印刷页码',
    },
    USER,
  );
  await reviewJournalProfile(db, prof.id, 'approved', USER, { set_current: true });

  const paperId = await createPaper(
    db,
    {
      sha256: 'e'.repeat(64),
      title: '体系压力、联盟粘性与中等强国的战略对冲',
      authors: [{ name: '韩梅', affiliation: '北京大学国际关系学院' }],
      journal_id: wep.id,
      pub_year: 2025,
      issue: '4',
      page_start: '60',
      page_end: '82',
      printed_page_offset: 59,
      file_size: 2048,
      page_count: 2,
      keywords: ['战略对冲', '中等强国'],
      language: 'zh',
    },
    USER,
  );
  await replacePages(
    db,
    paperId,
    [
      {
        pdf_page: 1,
        printed_page: '60',
        body_text:
          '既有研究多将中等强国的战略对冲归因于外部体系压力的均势变动，却忽视了国内执政联盟脆弱性对风险承受边界的制度性约束。',
        footnote_text: '① 参见某学者关于联盟分化与小国自主空间的经典界定与经验商榷。',
        text_source: 'pdfjs',
        quality: 'ok',
      },
      {
        pdf_page: 2,
        printed_page: '61',
        body_text:
          '当执政联盟面临高强度产业集团分裂时，决策核心更倾向于在安全合作与经贸嵌入之间采取低承诺的模块化对冲安排。',
        footnote_text: '',
        text_source: 'pdfjs',
        quality: 'ok',
      },
    ],
    59,
    USER,
  );
  const paper = (await getPaper(db, paperId))!;

  await saveTheoryModel(
    db,
    paper,
    {
      label: '执政联盟脆弱性—模块化对冲模型',
      paradigm: '新古典现实主义',
      independent_vars: [{ name: '执政联盟内部分裂度', description: '核心选民集团利益分化' }],
      mechanism_chain: [{ step: '低承诺政策锁定', description: '规避国内否决点反噬', evidence_pages: [2] }],
      dependent_var: '模块化战略对冲强度',
      scope_conditions: '大国非军事摊牌期',
      competing_explanations: [{ explanation: '纯权力均势决定论', how_ruled_out: '同区域小国在同等体系压力下仍高度分化' }],
      empirical_cases: [{ case: '马来西亚', period: '2018—2024', role: '关键案例' }],
    },
    USER,
  );

  const cards = await saveStyleCardsBatch(
    db,
    paper,
    [
      {
        section_type: 'introduction',
        rhetorical_move: '肯定前人并指明机制黑箱',
        original_excerpt:
          '既有研究多将中等强国的战略对冲归因于外部体系压力的均势变动，却忽视了国内执政联盟脆弱性对风险承受边界的制度性约束。',
        excerpt_pdf_page: 1,
        abstract_skeleton: '既有研究多将 [核心现象] 归因于 [宏观结构变量]，却忽视了 [国内制度中介] 对 [行为边界] 的约束。',
        connectors: ['多将……归因于……', '却忽视了……对……的约束'],
        usage_notes: '引言切入因果机制黑箱时使用',
      },
    ],
    USER,
  );
  expect(cards.saved_count).toBe(1);
  const cardId = cards.results[0]!.id!;

  // 创建项目并推进至 S4 outline（使用 USER 直接生成 approved 上游以便专注测试 S5–S6，另测门禁锁定时新建项目）
  const { project, brief } = await createWritingProject(
    db,
    { direction: '国内产业联盟重组与中等强国技术对冲', target_journal_ids: [wep.id] },
    AI,
  );
  await reviewProjectArtifact(db, brief.id, { decision: 'approve', note: '方向确认' }, AI);

  await saveProjectArtifact(
    db,
    {
      project_id: project.id,
      kind: 'outline',
      skip_gate_reason: '测试直达 S4 结构阶段',
      content_md: '# 论文结构\n\n一、问题的提出\n二、理论框架\n三、结论',
      content_json: {
        target_journal: '世界经济与政治',
        total_word_budget: 1200,
        sections: [
          {
            section_key: 's1_intro',
            heading: '一、问题的提出',
            section_type: 'introduction',
            purpose: '提出经验困惑并指认既有解释缺口',
            moves: ['肯定前人并指明机制黑箱'],
            word_budget: 400,
            evidence_slots: ['东南亚三国技术合作政策对比表'],
            citation_slots: ['战略对冲国内政治代表文献'],
          },
          {
            section_key: 's2_theory',
            heading: '二、产业联盟与技术对冲机制',
            section_type: 'theory_framework',
            purpose: '阐明因果传导链与可观察推论',
            moves: ['微观因果链条递进'],
            word_budget: 400,
            evidence_slots: [],
            citation_slots: ['新古典现实主义机制文献'],
          },
          {
            section_key: 's3_conc',
            heading: '三、结论',
            section_type: 'conclusion',
            purpose: '总结理论推进与适用边界',
            moves: ['理论贡献阐述'],
            word_budget: 400,
            evidence_slots: [],
            citation_slots: [],
          },
        ],
      },
    },
    AI,
  );

  return { wep, paperId, cardId, project };
}

describe('P4-B 论文产线：S5 证据台账、外部附件与 S6 分节成文', () => {
  it('S5 证据台账：S4 未认可时拦截；库内引语逐字核验与印刷页码自动格式化；缺口项与 CSV 附件补齐', async () => {
    const db = new MemoryD1().asD1();
    const env = mockEnv(db);
    const { paperId, project } = await seedApprovedOutlineProject(db);

    // S4 outline 仍是 draft → AI 调用 addEvidence 被严格门禁拦截
    await expect(
      addEvidence(
        db,
        project.id,
        {
          kind: 'library_paraphrase',
          section_key: 's1_intro',
          paper_id: paperId,
          pdf_page: 2,
          claim_or_summary: '执政联盟分裂促使采取模块化对冲。',
        },
        AI,
      ),
    ).rejects.toMatchObject({ code: 'gate_locked' });

    // 认可 S4 outline → 项目进入 evidence 阶段
    const st0 = (await getProjectState(db, project.id))!;
    const outlineId = st0.artifacts.find((a) => a.kind === 'outline')!.effective!.id;
    const apvOutline = await reviewProjectArtifact(db, outlineId, { decision: 'approve', note: '结构通过' }, AI);
    expect(apvOutline.project_stage).toBe('evidence');

    // 编造不存在于原文的直接引语 → quote_not_verified 拒收
    await expect(
      addEvidence(
        db,
        project.id,
        {
          kind: 'library_quote',
          section_key: 's1_intro',
          paper_id: paperId,
          pdf_page: 1,
          claim_or_summary: '编造原话测试',
          excerpt: '这句话在论文正文和页下注里根本不存在所以必须被拦截。',
        },
        AI,
      ),
    ).rejects.toMatchObject({ code: 'quote_not_verified' });

    // 真实连续原句（故意传错 pdf_page=1，实际在 pdf_page=2）→ 自动校准到第 2 页（印刷页 61）并生成规范页下注
    const e1 = await addEvidence(
      db,
      project.id,
      {
        kind: 'library_quote',
        section_key: 's1_intro',
        slot_hint: '战略对冲国内政治代表文献',
        paper_id: paperId,
        pdf_page: 1,
        claim_or_summary: '产业集团分裂导致决策层偏好模块化对冲安排',
        excerpt: '当执政联盟面临高强度产业集团分裂时，决策核心更倾向于在安全合作与经贸嵌入之间采取低承诺的模块化对冲安排。',
      },
      AI,
    );
    expect(e1.item.code).toBe('E1');
    expect(e1.item.status).toBe('verified');
    expect(e1.item.exact_quote_verified).toBe(true);
    expect(e1.item.pdf_page).toBe(2);
    expect(e1.item.printed_page).toBe('61');
    expect(e1.item.source_citation).toContain('《世界经济与政治》2025年第4期，第61页');

    // 页下注中的原句也能逐字核验
    const e2 = await addEvidence(
      db,
      project.id,
      {
        kind: 'library_quote',
        section_key: 's2_theory',
        paper_id: paperId,
        claim_or_summary: '小国自主空间文献商榷',
        excerpt: '参见某学者关于联盟分化与小国自主空间的经典界定与经验商榷',
      },
      AI,
    );
    expect(e2.item.code).toBe('E2');
    expect(e2.item.matched_in).toBe('footnote');
    expect(e2.item.printed_page).toBe('60');

    // 登记待 Jasmine 补充的外部数据缺口 E3
    const e3Gap = await addEvidence(
      db,
      project.id,
      {
        kind: 'data',
        section_key: 's1_intro',
        slot_hint: '东南亚三国技术合作政策对比表',
        claim_or_summary: '需补充 2020—2025 年马来西亚、新加坡、越南半导体外资与安全审查统计表',
        status: 'needs_user',
      },
      AI,
    );
    expect(e3Gap.item.code).toBe('E3');
    expect(e3Gap.item.status).toBe('needs_user');

    const beforeFill = await listEvidence(db, project.id);
    expect(beforeFill.counts.needs_user).toBe(1);
    expect(beforeFill.gaps.needs_user_items[0]?.code).toBe('E3');
    expect(beforeFill.gaps.uncovered_sections.map((s) => s.section_key)).not.toContain('s1_intro');

    // Jasmine 上传 CSV 附件并用 updateEvidence("E3") 补齐缺口
    const csv = 'country,year,fdi_billion,screening_cases\nMalaysia,2024,12.4,2\nVietnam,2024,9.8,1\nSingapore,2024,18.1,4\n';
    const att = await createProjectAttachment(
      env,
      project.id,
      { filename: 'asean_tech_hedging.csv', mime_type: 'text/csv', kind: 'data', description: '东南亚半导体外资与审查统计', extracted_text: csv },
      USER,
    );
    expect(att.meta.format).toBe('csv');
    expect(att.meta.row_count).toBe(3);
    expect(att.meta.columns).toEqual(['country', 'year', 'fdi_billion', 'screening_cases']);
    const attRead = await readProjectAttachment(db, project.id, att.id);
    expect(attRead?.text).toContain('Malaysia,2024,12.4,2');

    const e3Filled = await updateEvidence(
      db,
      project.id,
      'E3',
      {
        attachment_id: att.id,
        source_citation: '作者自编东盟三国半导体外资与安全审查数据库（2020—2025）',
        claim_or_summary: '2024 年三国均在吸纳外资的同时维持低烈度定向安全审查',
      },
      AI,
    );
    expect(e3Filled.code).toBe('E3');
    expect(e3Filled.status).toBe('unverified_external');

    // 删除条目后新建条目编号单调递增，不复用已删编号
    const e4Tmp = await addEvidence(
      db,
      project.id,
      { kind: 'library_paraphrase', paper_id: paperId, pdf_page: 1, claim_or_summary: '临时转述' },
      AI,
    );
    expect(e4Tmp.item.code).toBe('E4');
    await deleteEvidence(db, project.id, 'E4', AI);
    const e5 = await addEvidence(
      db,
      project.id,
      { kind: 'library_paraphrase', section_key: 's3_conc', paper_id: paperId, pdf_page: 1, claim_or_summary: '体系压力与国内约束交互' },
      AI,
    );
    expect(e5.item.code).toBe('E5');
  });

  it('S6 分节简报与分节成文：拦截虚构/未就绪 [[E..]]，识别照抄文法卡原句，全节认可后推进到 review', async () => {
    const db = new MemoryD1().asD1();
    const { paperId, cardId, project } = await seedApprovedOutlineProject(db);
    await addNote(db, { target_type: 'general', author: 'user', kind: 'opinion', content: '引言不要写空泛背景，直接从产业分裂悖论切入', project_id: project.id }, AI);

    const st0 = (await getProjectState(db, project.id))!;
    const outlineId = st0.artifacts.find((a) => a.kind === 'outline')!.effective!.id;
    await reviewProjectArtifact(db, outlineId, { decision: 'approve', note: '结构认可' }, AI);

    // 登记 E1（已核验转述）、E2（已核验逐字引语）、E3（待补缺口）
    await addEvidence(
      db,
      project.id,
      {
        kind: 'library_paraphrase',
        section_key: 's1_intro',
        paper_id: paperId,
        pdf_page: 2,
        claim_or_summary: '产业集团分裂推动低承诺对冲',
      },
      AI,
    );
    await addEvidence(
      db,
      project.id,
      {
        kind: 'library_quote',
        section_key: 's2_theory',
        paper_id: paperId,
        pdf_page: 2,
        claim_or_summary: '模块化对冲原句',
        excerpt: '当执政联盟面临高强度产业集团分裂时，决策核心更倾向于在安全合作与经贸嵌入之间采取低承诺的模块化对冲安排。',
      },
      AI,
    );
    await addEvidence(
      db,
      project.id,
      {
        kind: 'archive',
        section_key: 's1_intro',
        claim_or_summary: '待补某国贸工部白皮书原件',
        status: 'needs_user',
      },
      AI,
    );

    // 调取 s1_intro 分节简报
    const brief = await getSectionBrief(db, project.id, 's1_intro');
    expect(brief.section_plan.heading).toBe('一、问题的提出');
    expect(brief.style_skeletons.cards.some((c) => c.id === cardId)).toBe(true);
    expect(brief.evidence.usable_items.map((e) => e.code)).toContain('E1');
    expect(brief.evidence.gaps_needing_user.map((e) => e.code)).toContain('E3');
    expect(JSON.stringify(brief.project_notes)).toContain('直接从产业分裂悖论切入');

    // 1) 引用不存在的 [[E99]] → unknown_evidence_codes 拦截
    await expect(
      saveProjectArtifact(
        db,
        {
          project_id: project.id,
          kind: 'section_draft',
          section_key: 's1_intro',
          content_md: '东南亚国家在半导体产业链重组中呈现出显著的政策分化 [[E99]]。',
          content_json: { heading: '一、问题的提出' },
        },
        AI,
      ),
    ).rejects.toMatchObject({ code: 'unknown_evidence_codes' });

    // 2) 引用仍处于 needs_user 的 [[E3]] → unready_evidence_cited 拦截
    await expect(
      saveProjectArtifact(
        db,
        {
          project_id: project.id,
          kind: 'section_draft',
          section_key: 's1_intro',
          content_md: '贸工部档案显示出口部门曾强烈游说放宽技术审查 [[E3]]。',
          content_json: { heading: '一、问题的提出' },
        },
        AI,
      ),
    ).rejects.toMatchObject({ code: 'unready_evidence_cited' });

    // 3) 照搬文法卡片原句 >10 连续汉字 + 含模板腔 → 生成防照抄与去 AI 腔 warnings
    const copiedDraft = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's1_intro',
        content_md:
          '值得注意的是，既有研究多将中等强国的战略对冲归因于外部体系压力的均势变动，却忽视了国内执政联盟脆弱性对风险承受边界的制度性约束 [[E1]]。',
        content_json: { heading: '一、问题的提出', style_card_ids_referenced: [cardId] },
      },
      AI,
    );
    expect(copiedDraft.artifact.warnings.some((w) => w.includes('疑似照搬文法卡片'))).toBe(true);
    expect(copiedDraft.artifact.warnings.some((w) => w.includes('值得注意的是'))).toBe(true);

    // 4) 原地修订草稿：只保留句法骨架、填入新议题并消除模板腔 → 零抄袭警告
    const cleanIntroText =
      '既有文献多将新兴经济体的技术标准摇摆归结为大国数字竞争的外部挤压，却忽视了国内出口制造业与安全官僚联盟分化对政策回旋空间的深层掣肘 [[E1]]。围绕关键矿产与晶圆代工投资的跨国比较表明，当国内产业联盟围绕供应链安全产生尖锐裂痕时，政府往往难以维持单一结盟路线，转而通过分领域的准入豁免对冲外部选边压力 [[E1]]。这一反常现象促使本文追问：国内产业联盟的重组机制究竟如何在技术博弈中塑造中等强国的差异化对冲路径？下文将从联盟利益聚合与否决点分布两个维度展开理论建构。';
    const cleanS1 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's1_intro',
        artifact_id: copiedDraft.artifact.id,
        content_md: cleanIntroText,
        content_json: {
          heading: '一、问题的提出',
          moves_used: ['指认机制缺口'],
          style_card_ids_referenced: [cardId],
          transition_to_next: '由经验困惑引出产业联盟分裂与否决点传导机制',
        },
      },
      AI,
    );
    expect(cleanS1.artifact.warnings.some((w) => w.includes('疑似照搬文法卡片'))).toBe(false);
    expect(cleanS1.artifact.warnings.some((w) => w.includes('模板套话'))).toBe(false);
    expect(cleanS1.artifact.content_json.evidence_codes_used).toEqual(['E1']);

    await reviewProjectArtifact(db, cleanS1.artifact.id, { decision: 'approve', note: '第一节写得扎实，通过' }, AI);

    // 下一节简报自动带出上一节收尾段落与 transition_hook
    const brief2 = await getSectionBrief(db, project.id, 's2_theory');
    expect(brief2.neighbors.previous_section?.draft_status).toBe('approved');
    expect(brief2.neighbors.previous_section?.transition_hook).toContain('否决点传导机制');

    // 第 2 节合法引用已逐字核验的 [[E2]] 直接引语 → 不会被误报为照抄
    const s2 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's2_theory',
        content_md:
          '正如既有研究所指出的，“当执政联盟面临高强度产业集团分裂时，决策核心更倾向于在安全合作与经贸嵌入之间采取低承诺的模块化对冲安排。” [[E2]] 本文进一步将这一逻辑拓展至技术供应链领域，指出出口制造部门的资产专用性越高、越依赖跨国中间品网络，国内否决点对全面技术脱钩的阻滞效应就越强，从而推动国家在标准采纳与安全审查之间实施精细切割 [[E1, E2]]。',
        content_json: { heading: '二、产业联盟与技术对冲机制', moves_used: ['构建因果机制链'] },
      },
      AI,
    );
    expect(s2.artifact.warnings.some((w) => w.includes('未逐字核验的观点转述'))).toBe(false);
    const r2 = await reviewProjectArtifact(db, s2.artifact.id, { decision: 'approve', note: '第二节通过' }, AI);
    expect(r2.project_stage).toBe('drafting');

    // 第 3 节起草并认可 → 全部 3 节均 approved，项目自动推进到 review（S7）
    const s3 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's3_conc',
        content_md:
          '通过考察国内产业联盟重组与否决点分布，本文揭示了中等强国在大国技术竞争中采取模块化对冲的微观政治根源 [[E1]]。这一发现不仅修正了单纯以体系压力解释战略对冲的结构主义视角 [[E2]]，也为理解技术密集型经济体在安全约束与产业嵌入之间的政策权衡提供了可检验的中层分析框架。未来研究可进一步结合企业层面的游说档案检验该机制在非半导体领域的适用边界。',
        content_json: { heading: '三、结论', moves_used: ['提炼理论贡献'] },
      },
      AI,
    );
    const r3 = await reviewProjectArtifact(db, s3.artifact.id, { decision: 'approve', note: '结论也可，进入统稿' }, AI);
    expect(r3.project_stage).toBe('review');

    const finalState = (await getProjectState(db, project.id))!;
    expect(finalState.project.current_stage).toBe('review');
    expect(finalState.evidence_summary.total).toBe(3);
    expect(finalState.section_progress.every((s) => s.effective?.status === 'approved')).toBe(true);
    expect(finalState.next_step).toContain('全部 3 个章节均已获 Jasmine 认可');
  });
});
