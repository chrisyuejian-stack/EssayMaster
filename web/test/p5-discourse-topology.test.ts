import { describe, expect, it } from 'vitest';
import { fetchDiscourseUnitsForWriting, mineDiscourseUnitsFromCorpus } from '../../src/db/discourse-units';
import { addEvidence } from '../../src/db/evidence';
import { findJournalByName } from '../../src/db/journals';
import { createPaper, getPaper, replacePages } from '../../src/db/papers';
import {
  createWritingProject,
  reviewProjectArtifact,
  saveProjectArtifact,
} from '../../src/db/projects';
import { upsertAnalysis } from '../../src/db/reading';
import { getSectionBrief } from '../../src/db/section-brief';
import { saveStyleCardsBatch } from '../../src/db/style';
import { proposeStyleRule, suggestRewrites } from '../../src/db/style-memory';
import { fetchStyleCardsForWriting } from '../../src/db/writing';
import {
  analyzeParagraphDiscourseTopology,
  diagnoseWeakVerbFrames,
} from '../../src/domain/discourse-topology';
import { diffSubstantiveDepth, runDetector } from '../../src/domain/style-detectors';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'antigravity', model: 'gemini-3.1-pro' };

describe('P5.5 底层消冲突协调器、段落句群拓扑、跨刊反单刊垄断均衡抽样与按需强谓语（v0.9.11）', () => {
  it('冲突协调器 1（学术分寸限定豁免水词检测）：严谨证据效力边界与未解除条件句不撞车“禁限定修饰词密集堆叠”，而无实质边界的水词堆叠仍检出', () => {
    const qualifierStackDetector = {
      type: 'regex' as const,
      pattern: '在一定程度上|很大程度上|相对|趋向|阶段性|尚|仍|较为|可能',
      min_in_window: 3,
      window_chars: 140,
    };

    // 严谨学术分寸限定：既指明公开数据效力边界，又限定禁运尚未解除前提下的阶段性回补
    const scholarlyEpistemicRestraint =
      '就目前可观测的交付节奏而言，现有公开预算数据尚不足以印证其远期国产化目标已全面落地；在西方高端元器件禁运尚未解除的条件下，其产能修复仅在军用战术星座层面呈现阶段性回补。';
    const epistemicRes = runDetector(qualifierStackDetector, scholarlyEpistemicRestraint);
    expect(epistemicRes.hits).toHaveLength(0);

    // 无证据/条件边界的空洞修饰词连环堆叠：正常命中报警
    const fillerStack =
      '该项航天产业改革在一定程度上缓解了管理分散问题，但目前仍处于较为初级的磨合区间，未来很大程度上可能趋向调整。';
    const fillerRes = runDetector(qualifierStackDetector, fillerStack);
    expect(fillerRes.hits.length).toBeGreaterThanOrEqual(3);
  });

  it('冲突协调器 2（长短句错落兼容“一句一核”）：凝练短立论句与厚重条件因果复句错落搭配不误判为复句碎化，连续 ≥3 句无从句短碎句仍精准拦截', () => {
    const pool = ['战略自主', '抗辐射元器件', '军用侦察星座', '深空探测'];
    const before =
      '受制于西方宇航级抗辐射元器件禁运持续收紧与国内替代产线迟滞的双重挤压，俄罗斯航天部门唯有通过国防订单优先机制向军用侦察星座集中调配稀缺预算方能维持战时态势感知，进而引致民用深空探测与商业发射能力持续遭到挤出并呈现战略自主下的能力分化。';

    // 符合“一句围绕一个核心判断”的 C 刊长短错落句群：短立论句(15字) + 长条件因果句(50字) + 短转折判断句(14字) + 中长边界收束句(36字)
    const longShortCadence =
      '战略自主诉求由此遭遇能力瓶颈。受制于抗辐射元器件禁运与替代迟滞，主管部门唯有向军用侦察星座倾斜稀缺预算方能维系战时保障。民用深空探测首当其冲。倘若财政挤出格局难以扭转，商业发射能力便无法摆脱结构性萎缩。';
    const cadenceDiff = diffSubstantiveDepth(before, longShortCadence, pool);
    expect(cadenceDiff.syntactic_atomization).toBe(false);
    expect(cadenceDiff.causal_flattened).toBe(false);
    expect(cadenceDiff.preserved).toBe(true);

    // 连续 5 句平铺口水短句（max_consecutive_flat_shorts >= 3）：精准触发 syntactic_atomization
    const flatChopped =
      '俄罗斯追求战略自主。抗辐射元器件目前很紧缺。军用侦察星座拿走了预算。深空探测项目被迫推迟。商业航天发展也很困难。';
    const flatDiff = diffSubstantiveDepth(before, flatChopped, pool);
    expect(flatDiff.syntactic_atomization).toBe(true);
    expect(flatDiff.preserved).toBe(false);
  });

  it('段落句群拓扑解构与机翻弱动词按需升级词典：无弱动词时零污染，有机翻/公文弱动词时精准给出 C 刊强谓语', () => {
    const para =
      '大国技术联盟的制度锁定并非由霸权国物质施压单向决定。受制于国内半导体中游制造利基与安全依赖的不对称配置，核心盟友在2023年通过标准豁免谈判与宽限期切割重塑了管制执行边界。例如，《芯片出口管制协调协议》虽确立了名义禁运清单，但关键光刻维护条款仍保留了国别裁量窗口。然而，一旦替代市场转换成本越过安全收益阈值，上述豁免空间便会迅速收窄。';
    const topo = analyzeParagraphDiscourseTopology(para);
    expect(topo).not.toBeNull();
    expect(topo!.sentence_count).toBe(4);
    expect(topo!.role_sequence[0]).toBe('既有盲区/排他辨析句');
    expect(topo!.role_sequence[1]).toBe('条件与中介传导句');
    expect(topo!.role_sequence[3]).toBe('限度折现与边界收束句');
    expect(topo!.paragraph_skeleton).not.toContain('2023年');
    expect(topo!.paragraph_skeleton).not.toContain('《芯片出口管制协调协议》');
    expect(topo!.paragraph_skeleton).toContain('[');

    // 干净地道学术表达：diagnoseWeakVerbFrames 返回空数组（零上下文污染）
    expect(diagnoseWeakVerbFrames(para)).toEqual([]);

    // 西式机翻弱动词 + 研报口号：精准触发按需替换方案
    const translationese =
      '俄罗斯的航天改革方向被西方技术制裁所塑造，当局对产业结构进行了大规模的调整并试图打好组合拳，但还是对深空探测造成了严重的负面影响。';
    const upgrades = diagnoseWeakVerbFrames(translationese);
    expect(upgrades.length).toBeGreaterThanOrEqual(3);
    expect(upgrades.map((u) => u.category)).toContain('西式被动翻译腔');
    expect(upgrades.map((u) => u.category)).toContain('弱动词+名词化宾语');
    expect(upgrades.map((u) => u.category)).toContain('研报/公文口号腔');
  });

  it('语料库段落拓扑自动挖掘、跨刊反单刊垄断均衡抽样与分节简报/局部改写四态减负集成', async () => {
    const db = new MemoryD1().asD1();
    const cir = (await findJournalByName(db, '现代国际关系'))!;
    const jss = (await findJournalByName(db, '国际安全研究'))!;
    const io = (await findJournalByName(db, '国际观察'))!;
    const wep = (await findJournalByName(db, '世界经济与政治'))!;
    const reecas = (await findJournalByName(db, '俄罗斯东欧中亚研究'))!;

    async function seedDeepReadPaper(opts: {
      sha: string;
      journalId: string;
      title: string;
      cardExcerpt: string;
      cardSkeleton: string;
      fullParagraph: string;
    }) {
      const pid = await createPaper(
        db,
        {
          sha256: opts.sha.repeat(64),
          title: opts.title,
          authors: [{ name: '王研', affiliation: '国关院' }],
          journal_id: opts.journalId,
          pub_year: 2025,
          issue: '4',
          page_start: '10',
          page_end: '32',
          printed_page_offset: 9,
          file_size: 4096,
          page_count: 2,
          keywords: ['技术封锁'],
          language: 'zh',
        },
        USER,
      );
      await replacePages(
        db,
        pid,
        [
          { pdf_page: 1, printed_page: '10', body_text: '一、问题的提出\n既有文献对技术封锁下的产业调整进行了初步梳理。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
          { pdf_page: 2, printed_page: '15', body_text: `二、理论分析框架\n\n${opts.fullParagraph}`, footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
        ],
        9,
        USER,
      );
      await upsertAnalysis(
        db,
        pid,
        {
          research_question: '外部封锁下能力如何分化？',
          core_thesis: '资源筛选塑造能力分化。',
          methodology_notes: '比较案例',
          contribution_summary: '机制拆解',
          limitations: '时段受限',
          section_outline: [
            { heading: '一、问题的提出', section_type: 'introduction', summary: '引言', pdf_page_start: 1, pdf_page_end: 1 },
            { heading: '二、理论分析框架', section_type: 'theory_framework', summary: '框架', pdf_page_start: 2, pdf_page_end: 2 },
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
            rhetorical_move: '微观因果链条递进',
            original_excerpt: opts.cardExcerpt,
            excerpt_pdf_page: 2,
            abstract_skeleton: opts.cardSkeleton,
            connectors: ['受制于……，……唯有通过……方能……'],
            usage_notes: '测试段落拓扑与跨刊均衡',
          },
        ],
        USER,
      );
      await db.prepare("UPDATE style_cards SET review_status = 'approved' WHERE paper_id = ?").bind(pid).run();
      await db.prepare("UPDATE papers SET status = 'reviewed' WHERE id = ?").bind(pid).run();
      return pid;
    }

    // 模拟单一大刊样本垄断场景：《现代国际关系》连塞 4 篇，《国际安全研究》1 篇，《国际观察》1 篇，《世界经济与政治》1 篇
    for (let k = 1; k <= 4; k++) {
      const ex = `受制于关键元器件封锁与跨部门协调壁垒，主管部门唯有通过定向采购机制方能维持核心防线第${k}型稳定。`;
      await seedDeepReadPaper({
        sha: String(k),
        journalId: cir.id,
        title: `现代国际关系样本第${k}篇`,
        cardExcerpt: ex,
        cardSkeleton: `受制于 [关键要素封锁] 与 [协调壁垒]，[主管部门] 唯有通过 [定向机制] 方能维持 [核心防线] 稳定。`,
        fullParagraph: `外部技术封锁并非线性削弱目标国全部工业能力。${ex}在此进程中，国防预算优先配置客观上压缩了民用科研项目的资金空间。然而，一旦上游替代产线长期滞后，上述应急维持策略仍将面临边际效益递减的限度。`,
      });
    }

    const jssEx = '受制于天基预警体系的频轨排他约束，防务机构唯有依托军民协同补网机制方能维系战时态势感知连续性。';
    const jssPid = await seedDeepReadPaper({
      sha: 'a',
      journalId: jss.id,
      title: '国际安全研究样本篇',
      cardExcerpt: jssEx,
      cardSkeleton: '受制于 [战略体系] 的排他约束，[防务机构] 唯有依托 [协同机制] 方能维系 [核心能力] 连续性。',
      fullParagraph: `新兴安全场域的威慑稳定不能仅由单一武器数量加以衡量。${jssEx}与此同时，多边军控议程的停滞进一步强化了各国对自主低轨星座的投入倾斜。但受限于高端制造产能瓶颈，短期扩编仍难以消除系统性脆弱。`,
    });

    const ioEx = '面对多边供应链规则的排他性重构，次级大国并非被动退守国内市场，而是借助区域标准互认重塑中游议价空间。';
    await seedDeepReadPaper({
      sha: 'b',
      journalId: io.id,
      title: '国际观察样本篇',
      cardExcerpt: ioEx,
      cardSkeleton: '面对 [多边规则] 的排他重构，[国家行为体] 并非被动退守 [单一市场]，而是借助 [标准互认] 重塑 [议价空间]。',
      fullParagraph: `供应链安全化浪潮正在改变传统国际分工收益分配。${ioEx}这一制度对冲策略在关键矿产与数字基础设施领域尤为显著。不过，国内配套加工能力不足仍制约着相关多边协议的实际转化效率。`,
    });

    const wepEx = '在二阶共有规范演化的结构张力下，施动者唯有通过本体安全话语的符号再生产方能重构关系性权威边界。';
    await seedDeepReadPaper({
      sha: 'c',
      journalId: wep.id,
      title: '世界经济与政治高抽象样本篇',
      cardExcerpt: wepEx,
      cardSkeleton: '在 [二阶观念结构] 的张力下，[施动者] 唯有通过 [符号机制] 方能重构 [权威边界]。',
      fullParagraph: `体系文化变迁的微观基础长期处于黑箱状态。${wepEx}由此观之，规范扩散并非单向同化过程。然而，脱离物质权力支撑的符号动员终究受制于结构性边界。`,
    });

    const mined = await mineDiscourseUnitsFromCorpus(db);
    expect(mined.papers_scanned).toBe(7);
    expect(mined.units_upserted).toBeGreaterThanOrEqual(7);

    // 1) 主投《俄罗斯东欧中亚研究》拉取 3 个段落句群拓扑：必须跨《现代国际关系》《国际安全研究》《国际观察》三本主流非WEP核心C刊各取 1 个，绝不被 4 篇《现代国际关系》垄断，且不混入《世界经济与政治》！
    const duRes = await fetchDiscourseUnitsForWriting(db, {
      journal: '俄罗斯东欧中亚研究',
      section_type: 'theory_framework',
      limit: 3,
    });
    expect(duRes.count).toBe(3);
    expect(new Set(duRes.journals_represented)).toEqual(new Set(['现代国际关系', '国际安全研究', '国际观察']));
    expect(duRes.units[0]?.paragraph_skeleton).toContain('[');

    // 2) fetchStyleCardsForWriting 跨刊补卡（limit=4）：《现代国际关系》最多占 2 席，《国际安全研究》与《国际观察》各占 1 席，打破单刊垄断
    const balancedCards = await fetchStyleCardsForWriting(db, {
      journal: '俄罗斯东欧中亚研究',
      section_type: 'theory_framework',
      limit: 4,
    });
    const cardJournals = balancedCards.cards.map((c) => c.journal);
    expect(cardJournals.filter((j) => j === '现代国际关系').length).toBeLessThanOrEqual(2);
    expect(cardJournals).toContain('国际安全研究');
    expect(cardJournals).toContain('国际观察');
    expect(cardJournals).not.toContain('世界经济与政治');

    // 3) getSectionBrief：包含 discourse_topologies、每条证据自动带 epistemic_bound，且 style_memory.focused_attention 控制写前焦点规则 ≤6 条
    for (let i = 1; i <= 8; i++) {
      await proposeStyleRule(db, USER, {
        scope_level: 'language',
        language: 'zh',
        rule_kind: 'avoid',
        origin: 'user_correction',
        statement: `测试写前焦点收敛规则第 ${i} 条：避免机械模板套语_${i}`,
        detector: null,
        activate: true,
      });
    }
    const { project, brief } = await createWritingProject(
      db,
      { title: '俄太空能力分化研究', direction: '制裁下的俄罗斯太空战略调整', target_journal_ids: [reecas.id] },
      AI,
    );
    await reviewProjectArtifact(db, brief.id, { decision: 'approve', note: '通过' }, USER);
    const outArt = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'outline',
        skip_gate_reason: '测试分节简报减负',
        content_md: '# 大纲',
        content_json: {
          target_journal: '俄罗斯东欧中亚研究',
          total_word_budget: 10000,
          sections: [
            {
              section_key: 's1_intro',
              heading: '一、引言',
              section_type: 'introduction',
              purpose: '引出问题',
              moves: ['现实困惑引出研究问题'],
              word_budget: 2000,
              evidence_slots: ['战略转向'],
              citation_slots: ['官方文件'],
            },
            {
              section_key: 's2_theory',
              heading: '二、分析框架',
              section_type: 'theory_framework',
              purpose: '构建资源筛选机制',
              moves: ['微观因果链条递进'],
              word_budget: 4000,
              evidence_slots: ['机制构建'],
              citation_slots: ['安全文献'],
            },
            {
              section_key: 's3_end',
              heading: '三、结语',
              section_type: 'conclusion',
              purpose: '总结限度',
              moves: ['研究发现总结'],
              word_budget: 4000,
              evidence_slots: ['战略限度'],
              citation_slots: ['展望'],
            },
          ],
        },
      },
      AI,
    );
    await reviewProjectArtifact(db, outArt.artifact.id, { decision: 'approve', note: '通过' }, USER);
    await addEvidence(
      db,
      project.id,
      {
        section_key: 's2_theory',
        kind: 'library_paraphrase',
        paper_id: jssPid,
        pdf_page: 2,
        claim_or_summary: '频轨排他约束下的补网机制',
      },
      AI,
    );

    const secBrief = await getSectionBrief(db, project.id, 's2_theory');
    expect(secBrief.discourse_topologies.count).toBe(3);
    expect(secBrief.style_skeletons.matched_count).toBeLessThanOrEqual(4);
    expect(secBrief.style_memory.rules.length).toBeGreaterThan(8);
    expect(secBrief.style_memory.focused_attention.priority_rules.length).toBeLessThanOrEqual(6);
    expect(secBrief.style_memory.focused_attention.silent_backstop_count).toBeGreaterThan(2);
    expect(secBrief.evidence.usable_items[0]?.epistemic_bound.tier_code).toBe('scholarly_mechanism');

    // 4) suggestRewrites：干净文本不注入 verb_frame_upgrades；含机翻弱动词时按需注入 verb_frame_upgrades 且返回 discourse_topologies 与 focused_diagnosis
    const cleanRw = await suggestRewrites(db, {
      text: '受制于上游元器件封锁，主管部门向军用侦察星座倾斜预算，压缩了民用深空探测空间。',
      journal: '俄罗斯东欧中亚研究',
      section_type: 'theory_framework',
    });
    expect('verb_frame_upgrades' in cleanRw).toBe(false);
    expect(cleanRw.discourse_topologies.length).toBe(2);
    expect(cleanRw.focused_diagnosis.triggered_rules_to_fix).toEqual([]);

    const weakVerbRw = await suggestRewrites(db, {
      text: '该国航天战略转型被西方制裁所塑造，当局对预算架构进行了大幅度的调整，对民用深空探测造成了严重的负面影响。',
      journal: '俄罗斯东欧中亚研究',
      section_type: 'theory_framework',
    });
    expect(weakVerbRw.verb_frame_upgrades?.length).toBeGreaterThanOrEqual(2);
  });
});
