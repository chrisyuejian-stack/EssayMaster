import { describe, expect, it } from 'vitest';
import { addEvidence } from '../../src/db/evidence';
import { findJournalByName } from '../../src/db/journals';
import { createPaper, getPaper, replacePages } from '../../src/db/papers';
import {
  createWritingProject,
  reviewProjectArtifact,
  saveProjectArtifact,
} from '../../src/db/projects';
import { upsertAnalysis } from '../../src/db/reading';
import { diagnoseRelayManuscript } from '../../src/db/relay-diagnosis';
import { buildSectionArchitectureBlueprint } from '../../src/db/section-architecture';
import { getSectionBrief } from '../../src/db/section-brief';
import { saveStyleCardsBatch } from '../../src/db/style';
import {
  computeJournalStyleMetrics,
  proposeStyleRule,
  recordCardSignals,
  resolveStylePack,
  styleMemoryDigest,
  suggestRewrites,
} from '../../src/db/style-memory';
import { fetchStyleCardsForWriting } from '../../src/db/writing';
import { diffSubstantiveDepth } from '../../src/domain/style-detectors';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'antigravity', model: 'gemini-3.1-pro' };

describe('P5.3–P5.4 章节段落论证弧线、跨刊语域隔离与 C 刊主基准优先级（v0.9.8）', () => {
  it('diffSubstantiveDepth：即使全部专业名词保留，将多层因果学术复句切碎成平铺口水短句也会静默触发 syntactic_atomization 与 causal_flattened', () => {
    const pool = ['战略自主', '元器件进口替代', '军用侦察星座', '深空探测项目', '预算优先配置'];
    const richBefore =
      '在西方高端宇航电子禁运持续收紧的结构约束下，俄罗斯航天工业受制于抗辐射元器件进口替代滞后，唯有通过预算优先配置向军用侦察星座倾斜方能维持战时态势感知，从而导致深空探测项目与商业发射能力进一步承压并呈现明显的战略自主内部能力分化。' +
      '尽管官方规划试图依托公私协同缓解财政挤出，但倘若资本动员渠道受限于宏观军费优先格局，民营航天企业便难以填补长周期基础科研缺口。';

    // 保留全部 5 个核心专业名词，但把复句彻底切碎成 7 句平铺直叙的短碎句
    const atomizedAfter =
      '俄罗斯追求战略自主。元器件进口替代目前遇到困难。预算优先配置给了军用侦察星座。深空探测项目受到了影响。商业发射能力出现下滑。政府讨论了公私协同。民营企业还是很难赚钱。';

    const diff = diffSubstantiveDepth(richBefore, atomizedAfter, pool);
    expect(diff.dropped_concepts).toEqual([]);
    expect(diff.syntactic_atomization).toBe(true);
    expect(diff.causal_flattened).toBe(true);
    expect(diff.preserved).toBe(false);
    expect(diff.silent_advisories.some((a) => a.includes('复句碎化坍缩'))).toBe(true);
    expect(diff.silent_advisories.some((a) => a.includes('因果传导衔接被压扁'))).toBe(true);

    // 同样去除了冗余词、总字数更精炼（减少约 22%），但保持带条件/受制于/通过……实现的厚重学术复句：完全通过！
    const denseRewrite =
      '受制于宇航级抗辐射元器件进口替代迟滞，俄罗斯唯有通过预算优先配置优先保障军用侦察星座方能维系战时保障，由此致使深空探测项目与商业航天遭到挤出并固化战略自主下的能力分化；尽管当局力推公私协同，但在军费挤压约束下，民营资本仍难弥补长周期研发缺口。';
    const goodDiff = diffSubstantiveDepth(richBefore, denseRewrite, pool);
    expect(goodDiff.syntactic_atomization).toBe(false);
    expect(goodDiff.causal_flattened).toBe(false);
    expect(goodDiff.preserved).toBe(true);
  });

  it('getSectionBrief 与 suggestRewrites 自动注入 section_architecture / paragraph_arc，且 v1 首稿静默校验论证框架机制落地（framework_landing）', async () => {
    const db = new MemoryD1().asD1();
    const wep = (await findJournalByName(db, '世界经济与政治'))!;
    const pid = await createPaper(
      db,
      {
        sha256: 'e'.repeat(64),
        title: '大国技术竞争中的联盟制度化路径',
        authors: [{ name: '李明', affiliation: '某院' }],
        journal_id: wep.id,
        pub_year: 2025,
        issue: '5',
        page_start: '40',
        page_end: '65',
        printed_page_offset: 39,
        file_size: 4096,
        page_count: 2,
        keywords: ['制度化路径'],
        language: 'zh',
      },
      USER,
    );
    const introBody =
      '围绕高科技联盟的分化态势，既有霸权稳定论虽强调主导国物资激励，却难以解释盟友在技术管制边界上的策略性对冲，其传导机制受制于国内产业脆弱性与安全依赖的不对称组合。';
    const theoryBody =
      '在复合安全与产业链双重约束下，盟友并非被动接受主导国出口管制清单，而是通过议程切割与标准豁免谈判重塑制度执行边界，唯有当替代市场转换成本低于安全保护收益时，排他性技术联盟方能完成制度锁定。';
    await replacePages(
      db,
      pid,
      [
        { pdf_page: 1, printed_page: '40', body_text: introBody, footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
        { pdf_page: 2, printed_page: '48', body_text: theoryBody, footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
      ],
      39,
      USER,
    );
    await upsertAnalysis(
      db,
      pid,
      {
        research_question: '高科技联盟在何种条件下实现排他性制度锁定？',
        core_thesis: '国内产业脆弱性与安全依赖组合通过议程切割塑造联盟制度边界。',
        methodology_notes: '比较案例追踪',
        contribution_summary: '提出议程切割中介机制',
        limitations: '局限于半导体案例',
        section_outline: [
          { heading: '一、问题的提出', section_type: 'introduction', summary: '引出经验困惑', pdf_page_start: 1, pdf_page_end: 1 },
          { heading: '二、议程切割与制度锁定框架', section_type: 'theory_framework', summary: '建立中介传导模型', pdf_page_start: 2, pdf_page_end: 2 },
        ],
      },
      USER,
    );
    const paper = (await getPaper(db, pid))!;
    await saveStyleCardsBatch(
      db,
      paper,
      [
        {
          section_type: 'theory_framework',
          rhetorical_move: '肯定前人并指明机制黑箱',
          original_excerpt: theoryBody,
          excerpt_pdf_page: 2,
          abstract_skeleton: '在 [复合约束] 双重约束下，[行为体] 通过 [议程机制] 重塑 [制度边界]，唯有当 [转换成本] 低于 [安全收益] 时，[排他机制] 方能完成 [制度结果]。',
          connectors: ['在……约束下，……通过……，唯有当……时，……方能……'],
          usage_notes: '理论框架阐明中介机制与生效阈值条件',
        },
      ],
      USER,
    );
    await db.prepare("UPDATE papers SET status = 'style_done' WHERE id = ?").bind(pid).run();
    await computeJournalStyleMetrics(db);

    const { project, brief } = await createWritingProject(
      db,
      { title: '技术管制与盟友对冲', direction: '高科技出口管制下的盟友制度对冲机制', target_journal_ids: [wep.id] },
      AI,
    );
    await reviewProjectArtifact(db, brief.id, { decision: 'approve', note: '通过' }, AI);
    const argArt = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'argument',
        skip_gate_reason: '测试直达论证框架',
        content_md: '# 论证框架',
        content_json: {
          research_question: '盟友如何应对主导国技术管制？',
          core_argument: '产业转换成本与安全依赖不对称通过标准豁免博弈塑造差异化配合。',
          mechanism: [
            { step: '标准豁免博弈', description: '围绕参数阈值与宽限期开展跨部门制度讨价还价', observable_implications: ['豁免条款分层'] },
          ],
          competing_explanations: [
            { explanation: '同盟威慑服从论', how_ruled_out: '无法解释高安全依赖盟友在关键设备清单上的延期执行' },
            { explanation: '国内企业游说决定论', how_ruled_out: '跨届政府在核心安全边界上维持底线共识' },
          ],
          scope_conditions: ['【作者明示边界】适用于拥有中上游制造利基的盟友；【识别与证据边界】秘密双边谅解备忘录存在观测时滞。'],
          case_selection: { cases: ['荷兰与日本出口管制协调案'], logic: '高安全依赖与关键产业利基并存的典型比较案例' },
          contributions: ['提出标准豁免博弈的中介筛选机制'],
        },
      },
      AI,
    );
    await reviewProjectArtifact(db, argArt.artifact.id, { decision: 'approve', note: '论证通过' }, USER);
    const outArt = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'outline',
        skip_gate_reason: '测试直达大纲',
        content_md: '# 结构',
        content_json: {
          target_journal: '世界经济与政治',
          total_word_budget: 9000,
          sections: [
            {
              section_key: 's1_intro',
              heading: '一、问题的提出',
              section_type: 'introduction',
              purpose: '提出经验反差与核心研究问题',
              moves: ['肯定前人并指明机制黑箱'],
              word_budget: 2000,
              evidence_slots: ['经验反差'],
              citation_slots: ['霸权稳定论经典文献'],
            },
            {
              section_key: 's2_theory',
              heading: '二、分析框架',
              section_type: 'theory_framework',
              purpose: '阐明标准豁免博弈机制与边界',
              moves: ['肯定前人并指明机制黑箱'],
              word_budget: 3000,
              evidence_slots: ['机制界定'],
              citation_slots: ['联盟制度锁定文献'],
            },
            {
              section_key: 's3_conclusion',
              heading: '三、结论',
              section_type: 'conclusion',
              purpose: '总结理论贡献与政策边界',
              moves: ['肯定前人并指明机制黑箱'],
              word_budget: 4000,
              evidence_slots: ['结论回扣'],
              citation_slots: ['技术治理展望文献'],
            },
          ],
        },
      },
      AI,
    );
    await reviewProjectArtifact(db, outArt.artifact.id, { decision: 'approve', note: '大纲通过' }, USER);
    await addEvidence(
      db,
      project.id,
      {
        section_key: 's2_theory',
        kind: 'library_paraphrase',
        paper_id: pid,
        pdf_page: 2,
        claim_or_summary: '复合约束下的制度边界重塑逻辑',
      },
      AI,
    );

    const secBrief = await getSectionBrief(db, project.id, 's2_theory');
    expect(secBrief.section_architecture.target_journal).toBe('世界经济与政治');
    expect(secBrief.section_architecture.outline_blueprints.length).toBeGreaterThanOrEqual(1);
    expect(secBrief.section_architecture.outline_blueprints[0]?.source_tag).toBe('本刊实测');
    expect(secBrief.section_architecture.paragraph_arc.four_step_progression).toHaveLength(4);
    expect(secBrief.section_architecture.paragraph_arc.substantive_openers.length).toBeGreaterThanOrEqual(1);
    expect(secBrief.drafting_rules.some((r) => r.includes('section_architecture.paragraph_arc'))).toBe(true);
    // 已移除旧的硬编码套话死禁令，统一交由 style_memory.rules 动态管理
    expect(secBrief.drafting_rules.some((r) => r.includes('禁用“首先/其次/最后”'))).toBe(false);

    // 提交一版完全漏掉“标准豁免博弈”、无排他对话、无边界条件且全为平铺短句的浅白 v1 首稿
    const thinV1 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's2_theory',
        skip_gate_reason: '测试首稿框架落地核查',
        content_md: '同盟关系在技术领域面临很多新情况 [[E1]]。各国都有自己的经济利益考虑。美国推出了很多出口限制措施。盟友的态度并不完全一样。',
        content_json: { heading: '二、分析框架', evidence_codes_used: ['E1'] },
      },
      AI,
    );
    expect(thinV1.depth_retention).toBeNull();
    expect(thinV1.framework_landing).not.toBeNull();
    expect(thinV1.framework_landing?.landed).toBe(false);
    expect(thinV1.framework_landing?.silent_advisories.length).toBeGreaterThanOrEqual(3);

    // 原地补强机制概念、竞争解释排他辨析与条件边界后，framework_landing 立即转为 landed = true
    const richV1 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's2_theory',
        artifact_id: thinV1.artifact.id,
        content_md:
          '盟友对出口管制的差异化配合不能仅由同盟威慑服从论加以解释 [[E1]]。在产业转换成本与安全依赖不对称约束下，拥有中上游制造利基的国家通过标准豁免博弈重塑管制执行边界，其制度锁定程度取决于替代市场转换成本与安全收益的相对权衡。',
        content_json: { heading: '二、分析框架', evidence_codes_used: ['E1'] },
      },
      AI,
    );
    expect(richV1.framework_landing?.landed).toBe(true);
    expect(richV1.framework_landing?.silent_advisories).toEqual([]);

    const rw = await suggestRewrites(db, {
      text: richV1.artifact.content_md,
      project_id: project.id,
      section_key: 's2_theory',
    });
    expect(rw.paragraph_arc?.four_step_progression).toHaveLength(4);
  });

  it('diagnoseRelayManuscript：一次性识别外部半成品论文的实质学术锚点、跨章节论述重复、段间跳脱断层与未完收尾', async () => {
    const db = new MemoryD1().asD1();
    const rawHalfDraft = `# 引言
俄乌冲突爆发以来，西方制裁全面切断了俄罗斯商业航天发射与西方抗辐射宇航电子元器件供应链。在抗辐射宇航电子元器件进口替代受阻与军费预算优先向军用侦察通信倾斜的双重挤压下，俄罗斯民用深空探测与商业发射服务遭到严重挤出，战略自主目标与实际工业能力之间呈现出显著的能力分化。

# 二、制裁冲击与工业结构分化
西方制裁生效后，俄罗斯商业航天发射与西方抗辐射宇航电子元器件供应链遭到全面切断。受抗辐射宇航电子元器件进口替代受阻以及军费预算优先向军用侦察通信倾斜的双重挤压，俄罗斯民用深空探测与商业发射服务受到严重挤出，战略自主诉求与工业承载能力之间出现了明显的能力分化。

非洲农业灌溉合作近年来在温室育种领域取得零星进展，地方农学院调整了夏季选修课程学分设置。

# 三、结语
总体来看，俄罗斯太空战略未来仍面临诸多不确定性……`;

    const report = await diagnoseRelayManuscript(db, {
      raw_markdown: rawHalfDraft,
      journal: '俄罗斯东欧中亚研究',
    });

    expect(report.overview.target_journal).toBe('俄罗斯东欧中亚研究');
    expect(report.overview.section_count).toBe(3);
    expect(report.overview.has_unfinished_tail).toBe(true);
    expect(report.cross_section_redundancies.length).toBeGreaterThanOrEqual(1);
    expect(report.cross_section_redundancies[0]?.section_a).toBe('s1');
    expect(report.cross_section_redundancies[0]?.section_b).toBe('s2');
    expect(report.coherence_and_transition_gaps.some((g) => g.kind === 'topic_jump' && g.section_key === 's2')).toBe(true);
    expect(report.coherence_and_transition_gaps.some((g) => g.kind === 'unfinished_tail' && g.section_key === 's3')).toBe(true);
    expect(report.global_concept_pool.length).toBeGreaterThan(3);
  });

  it('v0.9.8：《世界经济与政治》仅投该刊时作首要基准，投其他期刊时优先召回主流非WEP核心C刊重要文章，且C刊文法主基准优先于个人偏好微调', async () => {
    const db = new MemoryD1().asD1();
    const wep = (await findJournalByName(db, '世界经济与政治'))!;
    const jss = (await findJournalByName(db, '国际安全研究'))!;
    const cir = (await findJournalByName(db, '现代国际关系'))!;
    const reecas = (await findJournalByName(db, '俄罗斯东欧中亚研究'))!;

    async function seedJournalPaperAndCard(opts: {
      shaChar: string;
      journalId: string;
      title: string;
      excerpt: string;
      skeleton: string;
      move: string;
    }): Promise<string> {
      const pid = await createPaper(
        db,
        {
          sha256: opts.shaChar.repeat(64),
          title: opts.title,
          authors: [{ name: '测试学者', affiliation: '某院' }],
          journal_id: opts.journalId,
          pub_year: 2025,
          issue: '3',
          page_start: '1',
          page_end: '25',
          printed_page_offset: 0,
          file_size: 4096,
          page_count: 1,
          keywords: ['战略安全'],
          language: 'zh',
        },
        USER,
      );
      const longSectionBody = `${opts.excerpt}${opts.excerpt}${opts.excerpt}${opts.excerpt}`;
      await replacePages(
        db,
        pid,
        [
          { pdf_page: 1, printed_page: '11', body_text: '一、问题的提出\n既有研究围绕外部制裁效应展开了初步探讨。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
          { pdf_page: 2, printed_page: '12', body_text: `二、理论分析框架\n${longSectionBody}`, footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
        ],
        0,
        USER,
      );
      await upsertAnalysis(
        db,
        pid,
        {
          research_question: '外部制裁下战略能力如何分化？',
          core_thesis: '资源约束与制度筛选共同塑造能力分化。',
          methodology_notes: '过程追踪',
          contribution_summary: '机制拆解',
          limitations: '单国研究',
          section_outline: [
            { heading: '一、问题的提出', section_type: 'introduction', summary: '引出问题', pdf_page_start: 1, pdf_page_end: 1 },
            { heading: '二、理论分析框架', section_type: 'theory_framework', summary: '建立中介框架', pdf_page_start: 2, pdf_page_end: 2 },
          ],
        },
        USER,
      );
      const paper = (await getPaper(db, pid))!;
      await saveStyleCardsBatch(
        db,
        paper,
        [
          {
            section_type: 'theory_framework',
            rhetorical_move: opts.move,
            original_excerpt: opts.excerpt,
            excerpt_pdf_page: 2,
            abstract_skeleton: opts.skeleton,
            connectors: ['在……约束下，……通过……，从而……'],
            usage_notes: '测试跨刊语域优先级',
          },
        ],
        USER,
      );
      const cid = (await db.prepare('SELECT id FROM style_cards WHERE paper_id = ?').bind(pid).first<{ id: string }>())!.id;
      await db.prepare("UPDATE style_cards SET review_status = 'approved' WHERE id = ?").bind(cid).run();
      await db.prepare("UPDATE paper_analysis SET review_status = 'approved' WHERE paper_id = ?").bind(pid).run();
      await db.prepare("UPDATE papers SET status = 'reviewed' WHERE id = ?").bind(pid).run();
      return cid;
    }

    const wepCardId = await seedJournalPaperAndCard({
      shaChar: '1',
      journalId: wep.id,
      title: '体系层次观念互动的形式化推演',
      excerpt: '在二阶共有知识演化的结构张力下，施动者通过本体安全话语的符号再生产重构关系性权威边界，并由此形塑系统规范变迁的均衡轨迹。',
      skeleton: '在 [二阶观念结构] 的约束下，[施动者] 通过 [符号机制] 重构 [权威边界]，并由此形塑 [均衡轨迹]。',
      move: '概念界定与操作化',
    });
    const jssCardId = await seedJournalPaperAndCard({
      shaChar: '2',
      journalId: jss.id,
      title: '复合安全困境下的战略预警调整',
      excerpt: '受制于关键军工供应链封锁与跨部门协调壁垒，防务主管部门唯有通过预算优先向战略侦察体系倾斜方能维持不对称威慑底线，进而引发常规科研项目的阶段性收缩。',
      skeleton: '受制于 [供应链封锁] 与 [协调壁垒]，[主管部门] 唯有通过 [预算倾斜机制] 方能维持 [威慑底线]，进而引发 [次优收缩]。',
      move: '微观因果链条递进',
    });
    const cirCardId = await seedJournalPaperAndCard({
      shaChar: '3',
      journalId: cir.id,
      title: '大国关键矿产供应链竞争的政策工具演进',
      excerpt: '面对外部技术禁运压力的持续升级，相关国家并非单纯依赖双边关税反制，而是依托公私协同采购与同盟标准互认重塑上游议价筹码，其政策效度仍取决于国内加工产能配套水平。',
      skeleton: '面对 [外部禁运压力] 升级，[国家行为体] 并非单纯依赖 [单一工具]，而是依托 [复合工具] 重塑 [议价筹码]，其效度取决于 [国内配套条件]。',
      move: '肯定前人并指明机制黑箱',
    });

    // 给《世界经济与政治》卡片人为注入高个人偏好信号（+4 分），检验非投《世经政》时个人偏好不会越级压倒主流非WEP核心C刊
    await recordCardSignals(db, [wepCardId], 'user_endorsed', {});
    await computeJournalStyleMetrics(db);

    // 1) 主投《外交评论》（同属 theory 组，无本刊卡，limit=2）：应优先召回《国际安全研究》+《现代国际关系》，不拉取《世界经济与政治》
    const faCards = await fetchStyleCardsForWriting(db, {
      journal: '外交评论',
      section_type: 'theory_framework',
      limit: 2,
    });
    expect(faCards.cards.map((c) => c.id)).toEqual([jssCardId, cirCardId]);
    expect(faCards.cards.every((c) => !('register_caution' in c))).toBe(true);

    // 2) 主投《俄罗斯东欧中亚研究》（limit=5）：前两位为主流非WEP核心C刊，《世界经济与政治》仅排末位兜底且附带 register_caution
    const areaCards = await fetchStyleCardsForWriting(db, {
      journal: '俄罗斯东欧中亚研究',
      section_type: 'theory_framework',
      limit: 5,
    });
    expect(new Set(areaCards.cards.slice(0, 2).map((c) => c.id))).toEqual(new Set([jssCardId, cirCardId]));
    expect(areaCards.cards[2]?.id).toBe(wepCardId);
    expect(areaCards.cards[2]?.register_caution).toContain('《世界经济与政治》');

    // 3) 主投《世界经济与政治》时：《世界经济与政治》排第 1 位且为 target_journal，无 register_caution
    const wepTargetCards = await fetchStyleCardsForWriting(db, {
      journal: '世界经济与政治',
      section_type: 'theory_framework',
      limit: 3,
    });
    expect(wepTargetCards.cards[0]?.id).toBe(wepCardId);
    expect(wepTargetCards.cards[0]?.match_tier).toBe('target_journal');
    expect('register_caution' in (wepTargetCards.cards[0] ?? {})).toBe(false);

    // 4) buildSectionArchitectureBlueprint：主投《俄罗斯东欧中亚研究》时，大纲蓝图与句长基线均隔离《世界经济与政治》
    const areaArch = await buildSectionArchitectureBlueprint(db, {
      journal_id: reecas.id,
      journal_name: reecas.name_zh,
      section_type: 'theory_framework',
    });
    expect(new Set(areaArch.outline_blueprints.slice(0, 2).map((o) => o.journal))).toEqual(
      new Set(['国际安全研究', '现代国际关系']),
    );
    expect(areaArch.paragraph_arc.rhythm_baseline.basis).toContain('库内 2 本主流核心期刊');
    expect(new Set(areaArch.paragraph_arc.substantive_openers.slice(0, 2).map((o) => o.journal))).toEqual(
      new Set(['国际安全研究', '现代国际关系']),
    );

    // 5) suggestRewrites：主投《外交评论》时，主流C刊示范排在《世界经济与政治》次要参考之前，且显式声明 C 刊主基准 > 个人偏好次要护栏
    const nonWepRw = await suggestRewrites(db, {
      text: '在外部封锁条件下，该国在军用侦察与民用航天之间出现了明显的能力分化，这一现象不能仅由短期财政波动解释。',
      journal: '外交评论',
      section_type: 'theory_framework',
    });
    expect(new Set(nonWepRw.journal_paths.slice(0, 2).map((p) => p.card_id))).toEqual(new Set([jssCardId, cirCardId]));
    expect(nonWepRw.journal_paths.slice(0, 2).every((p) => p.match_role === '库内主流C刊重要文章示范')).toBe(true);
    const wepPathInNonWep = nonWepRw.journal_paths.find((p) => p.card_id === wepCardId);
    expect(wepPathInNonWep?.match_role).toBe('《世界经济与政治》次要参考');
    expect(nonWepRw.style_priority_policy.primary_benchmark).toContain('《世界经济与政治》风格独特');
    expect(nonWepRw.style_priority_policy.dialogue_and_memory_mandate).toContain('当场下达的修改指令必须严格执行');
    expect(nonWepRw.style_priority_policy.secondary_guardrails).toContain('已固化的行文规则与当场指令必须严格落实');

    // 主投《世界经济与政治》时，suggestRewrites 首条即为《世界经济与政治》目标期刊示范
    const wepRw = await suggestRewrites(db, {
      text: '在二阶观念互动约束下，行为体通过规范话语重塑权威边界，不能仅由物质权力转移加以解释。',
      journal: '世界经济与政治',
      section_type: 'theory_framework',
    });
    expect(wepRw.journal_paths[0]?.card_id).toBe(wepCardId);
    expect(wepRw.journal_paths[0]?.match_role).toBe('目标期刊示范');

    // 6) v0.9.9：对话协同固化要求零截断——当 Jasmine 累计固化 12 条个人行文要求时，styleMemoryDigest 与 resolveStylePack 完整记住全部 12 条（绝不截断为 8 条）
    for (let idx = 1; idx <= 12; idx++) {
      await proposeStyleRule(db, USER, {
        scope_level: 'language',
        language: 'zh',
        rule_kind: 'avoid',
        origin: 'user_correction',
        statement: `固化习惯要求第 ${idx} 条：围绕单一核心因果判断组织复句，不作空洞宣示_${idx}`,
        detector: null,
        activate: true,
      });
    }
    const digest = await styleMemoryDigest(db);
    expect(digest.active_total).toBeGreaterThanOrEqual(12);
    expect(digest.active_rules.length).toBe(digest.active_total);
    expect(digest.instruction).toContain('Jasmine 当场下达的指令必须严格执行');

    const pack = await resolveStylePack(db, { journal_id: reecas.id, section_type: 'theory_framework', language: 'zh' });
    expect(pack.arbitration_order[2]).toContain('对话协同指令执行与已固化行文要求');
    expect(pack.arbitration_order[3]).toContain('个人随手文笔风格与历史范例让位于库内主流 C 刊学术句法');
    expect(pack.rules.filter((r) => r.statement.startsWith('固化习惯要求第')).length).toBe(12);
  });
});

