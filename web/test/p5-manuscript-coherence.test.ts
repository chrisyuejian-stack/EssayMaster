import { describe, expect, it } from 'vitest';
import { addEvidence } from '../../src/db/evidence';
import { findJournalByName } from '../../src/db/journals';
import { lintManuscript } from '../../src/db/manuscript';
import {
  createWritingProject,
  reviewProjectArtifact,
  saveProjectArtifact,
  saveUserSectionRevision,
  updateWritingProject,
} from '../../src/db/projects';
import { diagnoseRelayManuscript } from '../../src/db/relay-diagnosis';
import { consolidateStyleMemory, proposeStyleRule } from '../../src/db/style-memory';
import { runMacroManuscriptCoherenceAudit } from '../../src/domain/manuscript-coherence';
import { runDetector } from '../../src/domain/style-detectors';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'antigravity', model: 'gemini-3.1-pro' };

describe('P5.7 阶段三：统稿级跨节靶点闭合、篇幅配比、概念漂移、论断过载与离线改稿隐式归因（v0.9.13）', () => {
  it('统稿宏观一致性引擎：精准检出“立靶未打”“框架实证两张皮”“头重脚轻/实证单薄”“核心概念断层与俗白漂移”及“媒体过载强论断”，且严豁免学术否定边界句', () => {
    const introPadding = '围绕大国高技术竞争与工业转型背景，既有宏观议程讨论持续升温。'.repeat(35);
    const litPadding = '既有文献围绕外部压力与产业演化展开了多角度梳理，但仍留有讨论空间。'.repeat(32);

    const report = runMacroManuscriptCoherenceAudit({
      sections: [
        {
          section_key: 's1_intro',
          heading: '一、问题的提出',
          section_type: 'introduction',
          content_md: `${introPadding}本文聚焦制裁冲击下的“能力分化”与“资源挤出”现象，指出传统“技术决定论”无法解释同一封锁周期内的军民异质性产出。`,
        },
        {
          section_key: 's2_lit',
          heading: '二、文献综述',
          section_type: 'literature_review',
          content_md: `${litPadding}既有“技术决定论”将受制裁国工业体系视为同质性整体，忽视了“能力分化”与“资源挤出”背后的国内筛选机制。`,
        },
        {
          section_key: 's3_theory',
          heading: '三、理论分析框架',
          section_type: 'theory_framework',
          content_md:
            '本文构建“外部封锁—跨部门防务财政筛选—能力分化”分析框架。经由跨部门防务财政筛选的中介传导，“资源挤出”塑造了子领域的结构性“能力分化”，其适用边界限于具备国防工业存量的大国。',
        },
        {
          section_key: 's4_case',
          heading: '四、案例追踪',
          section_type: 'case_tracing',
          content_md:
            '冲突爆发后，相关航天项目因为钱不够花而出现了发展不平衡的局面。现有替代方案并未彻底摆脱上游元器件约束，尚不足以证明其已全面实现自主可控[[E1]]。但最新商业卫星发射标志着该国已彻底摆脱西方抗辐射芯片封锁[[E2]]。这必然导致其深空探测体系全面崩溃。',
        },
        {
          section_key: 's5_conclusion',
          heading: '五、结论',
          section_type: 'conclusion',
          content_md: '本研究系统梳理了航天产业政策演进历程，揭示了大国科技博弈的新动向，未来各方合作与竞争仍将持续深化演进，具有深远启示意义。'.repeat(3),
        },
      ],
      core_concepts: ['能力分化', '资源挤出'],
      argument_spec: {
        competing_explanations: ['技术决定论'],
        mechanism_steps: ['跨部门防务财政筛选'],
        scope_conditions: '适用于具备国防工业存量但高端元器件依赖进口的大国',
      },
      evidence_by_code: new Map([
        [
          'E1',
          {
            code: 'E1',
            kind: 'external_official',
            status: 'unverified_external',
            source_citation: '联邦航天局年度预算公报，2025年。',
            effective_tier: 'tier1_official',
          },
        ],
        [
          'E2',
          {
            code: 'E2',
            kind: 'external_media',
            status: 'unverified_external',
            source_citation: '路透社报道（Reuters），https://www.reuters.com/world/space-chip-2025',
            effective_tier: 'tier3_media',
          },
        ],
      ]),
    });

    const codes = report.advisories.map((a) => a.code);
    // 1. 跨节论证靶点闭合：技术决定论未在实证/结语排他、跨部门防务财政筛选未在实证落地、结语无任何边界限度收束
    expect(codes).toContain('unclosed_competing_target');
    expect(codes).toContain('unlanded_mechanism_step');
    expect(codes).toContain('missing_scope_closure_in_conclusion');

    // 2. 篇幅配比体检：引言+综述占比过高（头重脚轻）、实证过薄
    expect(codes).toContain('top_heavy_setup_proportion');
    expect(codes).toContain('thin_empirical_proportion');

    // 3. 核心概念漂移：“能力分化”“资源挤出”在实证/结语断层失踪，且在 s4_case 退化为“发展不平衡”“钱不够花”
    expect(codes).toContain('concept_dropoff_after_setup');
    expect(codes).toContain('concept_colloquial_drift');
    expect(report.concept_drift.colloquial_drifts.map((d) => d.drifted_to)).toEqual(
      expect.arrayContaining(['发展不平衡', '钱不够花']),
    );

    // 4. 论断强度过载：E2 媒体支撑“彻底摆脱”命中 media_backed_overclaim；无引证“全面崩溃”命中 unsupported_absolute_overclaim；
    //    而带否定限定的“并未彻底摆脱……尚不足以证明其已全面实现……”绝不误报！
    expect(codes).toContain('media_backed_overclaim');
    expect(codes).toContain('unsupported_absolute_overclaim');
    expect(report.epistemic_overclaims).toHaveLength(2);
    expect(report.epistemic_overclaims.some((o) => o.sentence_preview.includes('并未彻底摆脱'))).toBe(false);
  });

  it('lintManuscript 与 diagnoseRelayManuscript 端到端阶段三集成：输出宏观一致性告警但不产生假阳性硬阻断（blocker_count=0）', async () => {
    const db = new MemoryD1().asD1();
    const reecas = (await findJournalByName(db, '俄罗斯东欧中亚研究'))!;
    const created = await createWritingProject(
      db,
      {
        title: '制裁冲击下的航天战略调整与能力分化',
        direction: '俄罗斯太空战略调整与军民能力分化',
        target_journal_ids: [reecas.id],
      },
      USER,
    );
    const pid = created.project.id;

    const arg = await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'argument',
        content_md: '# 论证框架',
        content_json: {
          research_question: '外部技术制裁冲击下俄罗斯太空能力何以呈现非均衡分化？',
          core_argument: '外部制裁经由“国防预算筛选”导致“能力分化”。',
          mechanism: [
            {
              step: '国防预算筛选',
              description: '优先保障军用星座并压缩民用深空预算',
              observable_implications: ['国防航天拨款占比上升而民用深空项目延期'],
            },
          ],
          competing_explanations: [
            { explanation: '线性衰退论', how_ruled_out: '无法解释同一制裁周期内军用天基侦察补网发射逆势回升' },
            { explanation: '商业替代论', how_ruled_out: '俄私营航天体量极小，难以承担主力补网任务' },
          ],
          scope_conditions: ['受制于进口替代工业承载力与战时财政紧约束'],
          case_selection: {
            cases: ['军用侦察通信星座', '民用深空探测工程'],
            logic: '同一国家同一制裁冲击下的子领域比较案例控制外部冲击强度',
          },
          contributions: ['打通外部技术封锁与国内资源筛选的跨层次传导机制'],
        },
        skip_gate_reason: '测试直通论证框架',
      },
      AI,
    );
    await reviewProjectArtifact(db, arg.artifact.id, { decision: 'approve', note: '框架认可' }, USER);

    const outline = await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'outline',
        content_md: '# 结构',
        content_json: {
          target_journal: '俄罗斯东欧中亚研究',
          total_word_budget: 1200,
          sections: [
            { section_key: 's1', heading: '一、问题的提出', section_type: 'introduction', purpose: '立靶', moves: ['提出研究谜题'], word_budget: 400 },
            { section_key: 's2', heading: '二、案例追踪', section_type: 'case_tracing', purpose: '实证', moves: ['过程追踪因果检验'], word_budget: 500 },
            { section_key: 's3', heading: '三、结语', section_type: 'conclusion', purpose: '收束', moves: ['总结理论贡献'], word_budget: 300 },
          ],
        },
      },
      AI,
    );
    await reviewProjectArtifact(db, outline.artifact.id, { decision: 'approve', note: '大纲认可' }, USER);

    await addEvidence(
      db,
      pid,
      {
        code: 'E1',
        kind: 'other',
        claim_or_summary: '媒体关于卫星发射的报道',
        source_citation: '塔斯社报道（TASS），https://tass.com/space/1900001',
      },
      AI,
    );

    await updateWritingProject(
      db,
      pid,
      {
        abstract_zh: '围绕外部技术制裁下的航天战略转型问题，既有线性衰退解释难以涵盖不同子领域的异质性表现。通过剖析国防资源重配过程可以发现，优先保障军事侦察与战术通信星座客观上压缩了民用深空投入，从而塑造了非均衡演化的战略格局，其远期目标仍受制于高端元器件进口替代承载力限度。'.repeat(2),
        keywords_zh: ['太空战略', '能力分化', '技术制裁'],
      },
      USER,
    );

    const s1 = await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'section_draft',
        section_key: 's1',
        content_md: '西方制裁冲击下俄罗斯太空战略呈现显著“能力分化”[[E1]]。既有“线性衰退论”忽视了“国防预算筛选”在“能力分化”形成中的关键作用。',
        content_json: { heading: '一、问题的提出' },
      },
      AI,
    );
    const s2 = await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'section_draft',
        section_key: 's2',
        content_md: '近年发射记录表明不同项目发展不平衡，最新一箭多星发射表明其已彻底摆脱西方电子元器件封锁[[E1]]。',
        content_json: { heading: '二、案例追踪' },
      },
      AI,
    );
    const s3 = await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'section_draft',
        section_key: 's3',
        content_md: '总体来看，航天产业调整取得了积极进展，未来将继续推动太空大国外交与多边合作迈向新阶段。',
        content_json: { heading: '三、结语' },
      },
      AI,
    );
    await reviewProjectArtifact(db, s1.artifact.id, { decision: 'approve', note: '过 s1' }, USER);
    await reviewProjectArtifact(db, s2.artifact.id, { decision: 'approve', note: '过 s2' }, USER);
    await reviewProjectArtifact(db, s3.artifact.id, { decision: 'approve', note: '过 s3' }, USER);

    const lint = await lintManuscript(db, pid);
    // 绝不制造硬阻断（blocker_count === 0），但精准给出跨节靶点未闭合、概念漂移与媒体过载论断警告
    expect(lint.blocker_count).toBe(0);
    expect(lint.passed).toBe(true);
    expect(lint.macro_coherence).toBeDefined();
    const lintCodes = lint.issues.map((i) => i.code);
    expect(lintCodes).toContain('unclosed_competing_target');
    expect(lintCodes).toContain('unlanded_mechanism_step');
    expect(lintCodes).toContain('concept_colloquial_drift');
    expect(lintCodes).toContain('media_backed_overclaim');

    // 半成品接力诊断同样输出 macro_coherence
    const relay = await diagnoseRelayManuscript(db, { project_id: pid });
    expect(relay.macro_coherence.argument_closure.unclosed_competing_targets).toContain('线性衰退论');
    expect(relay.macro_coherence.concept_drift.colloquial_drifts[0]?.drifted_to).toBe('发展不平衡');
  });

  it('Stage ④ consolidateStyleMemory 离线多轮改稿隐式偏好归因：从 v1 → 亲手改稿/认可定稿中自动提炼候选规则草稿，并在入库后自动去重', async () => {
    const db = new MemoryD1().asD1();
    const cir = (await findJournalByName(db, '现代国际关系'))!;
    const created = await createWritingProject(
      db,
      {
        title: '多轮改稿隐式学习测试项目',
        direction: '技术联盟与供应链安全化',
        target_journal_ids: [cir.id],
      },
      USER,
    );
    const pid = created.project.id;
    const outline = await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'outline',
        content_md: '# 结构',
        content_json: {
          target_journal: '现代国际关系',
          total_word_budget: 3000,
          sections: [
            { section_key: 's1', heading: '一、理论框架', section_type: 'theory_framework', purpose: '框架', moves: ['微观因果链条递进'], word_budget: 1000 },
            { section_key: 's2', heading: '二、案例追踪', section_type: 'case_tracing', purpose: '实证', moves: ['过程追踪因果检验'], word_budget: 1200 },
            { section_key: 's3', heading: '三、结语', section_type: 'conclusion', purpose: '结语', moves: ['总结理论贡献'], word_budget: 800 },
          ],
        },
        skip_gate_reason: '测试直通大纲',
      },
      AI,
    );
    await reviewProjectArtifact(db, outline.artifact.id, { decision: 'approve', note: '大纲通过' }, USER);

    // v1 初稿：带有西式被动“被……所塑造”、形式动词“进行了……调整/重塑”与满话“彻底摆脱”
    await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'section_draft',
        section_key: 's1',
        content_md:
          '该国的产业转型方向被外部出口管制清单所塑造，主管部门对研发体系进行了大规模的调整并对采购渠道进行了全面重塑，从而彻底摆脱了上游关键设备依赖。',
        content_json: { heading: '一、理论框架' },
      },
      AI,
    );

    // v2 Jasmine 亲手改写定稿：消除了“被……所……”、消除了“进行了……调整/重塑”、把“彻底摆脱”收敛为“在短期内局部缓解……但受制于……”
    await saveUserSectionRevision(
      db,
      {
        project_id: pid,
        section_key: 's1',
        content_md:
          '受制于外部出口管制清单挤压，主管部门以国防定向拨款重构研发体系并收紧特许采购渠道，虽在短期内局部缓解了军工备件缺口，但受制于基础工艺瓶颈仍未改变上游依赖格局。',
        approve: true,
        user_confirmation: '我亲手改了一版，把机翻被动和满话都收紧了',
        confirmation_source: 'web_session',
      },
      USER,
    );

    const consolidated1 = await consolidateStyleMemory(db);
    const patternIds = consolidated1.implicit_revision_attributions.map((a) => a.pattern_id);
    expect(patternIds).toContain('passive_translationese_pruned');
    expect(patternIds).toContain('light_verb_nominalization_upgraded');
    expect(patternIds).toContain('absolute_assertion_bounded');

    // 验证归因产出的候选规则草稿自带可直接工作的检测器
    const passiveAttr = consolidated1.implicit_revision_attributions.find(
      (a) => a.pattern_id === 'passive_translationese_pruned',
    )!;
    expect(passiveAttr.user_direct_edits).toBeGreaterThanOrEqual(1);
    expect(
      runDetector(passiveAttr.suggested_rule_draft.detector, '该战略选择被同盟等级结构所决定。').hits.length,
    ).toBeGreaterThanOrEqual(1);

    // 当 Jasmine 确认采纳并调用 proposeStyleRule 入库后，再次 consolidateStyleMemory 自动去重不再重复推荐
    await proposeStyleRule(
      db,
      USER,
      {
        statement: passiveAttr.suggested_rule_draft.statement,
        rule_kind: passiveAttr.suggested_rule_draft.rule_kind,
        origin: 'user_edit',
        scope_level: 'global',
        applies_when: passiveAttr.suggested_rule_draft.applies_when,
        exceptions: passiveAttr.suggested_rule_draft.exceptions,
        detector: passiveAttr.suggested_rule_draft.detector,
      },
    );

    const consolidated2 = await consolidateStyleMemory(db);
    expect(
      consolidated2.implicit_revision_attributions.some((a) => a.pattern_id === 'passive_translationese_pruned'),
    ).toBe(false);
  });
});
