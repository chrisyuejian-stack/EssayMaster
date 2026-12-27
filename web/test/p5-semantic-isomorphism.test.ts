import { describe, expect, it } from 'vitest';
import { mineDiscourseUnitsFromCorpus } from '../../src/db/discourse-units';
import { findJournalByName } from '../../src/db/journals';
import { createPaper, getPaper, replacePages } from '../../src/db/papers';
import { upsertAnalysis } from '../../src/db/reading';
import { reviewStyleCard, saveStyleCardsBatch } from '../../src/db/style';
import { suggestRewrites } from '../../src/db/style-memory';
import { findTerm } from '../../src/db/taxonomy';
import { reviewTheoryModel, saveTheoryModel } from '../../src/db/theory';
import { fetchStyleCardsForWriting, queryTheoryMatrix } from '../../src/db/writing';
import {
  cosineSimilarityInt8,
  defactualizeForIsomorphism,
  encodeIsomorphismVector,
} from '../../src/domain/semantic-isomorphism';
import { d1LikePattern, splitQueryTokens } from '../../src/lib/util';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };

describe('P5.6 去国别化因果机制与修辞逻辑骨型语义同构向量检索（v0.9.12）', () => {
  it('Cloudflare D1 50 字节 LIKE 安全边界：超长中文分句自动按标点切词并严格截断在 44 UTF-8 字节以内', () => {
    const longClause = '多边芯片晶圆出口管制断供、国防财政预算挤出与子领域产能非均衡分化连续长串测试';
    const pat = d1LikePattern(longClause);
    expect(new TextEncoder().encode(pat).byteLength).toBeLessThanOrEqual(46);
    expect(pat.startsWith('%') && pat.endsWith('%')).toBe(true);
    const toks = splitQueryTokens('多边芯片晶圆出口管制断供、国防财政预算挤出与子领域产能非均衡分化');
    expect(toks).toEqual(['多边芯片晶圆出口管制断供', '国防财政预算挤出与子领域产能非均衡分化']);
  });

  it('去国别化编码器：剥离主权国名/领导人/年份表层词汇，精准对齐跨议题因果机制链与修辞骨型', () => {
    const spaceText =
      '在2024年美国与欧盟技术制裁及抗辐射元器件禁运的双重挤压下，俄罗斯联邦航天能力分化不能仅由外部封锁单向解释，而是经由普京政府国防预算优先配置与资源挤出中介筛选，虽维系了军用战术星座回补，但受制于进口替代瓶颈而压缩了民用深空投入。';
    const semiText =
      '在多边芯片出口管制清单与关键半导体设备断供的复合约束下，目标国晶圆制造能力分化并非由外部脱钩单一决定，而是经由跨部门防务财政倾斜与资金挤出机制传导，虽保障了特种军工芯片局部回补，但受限于上游供应链卡脖子而推迟了商用产线升级。';
    const protocolText =
      '2024年俄罗斯与美国外交礼宾仪式互动通过战略叙事传播与公开话语建构重塑了国际舆论场的合法性认知。';

    const defact = defactualizeForIsomorphism(spaceText);
    expect(defact).not.toContain('俄罗斯');
    expect(defact).not.toContain('美国');
    expect(defact).not.toContain('普京');
    expect(defact).not.toContain('2024');

    const vSpace = encodeIsomorphismVector(spaceText);
    const vSemi = encodeIsomorphismVector(semiText);
    const vProto = encodeIsomorphismVector(protocolText);

    const simCrossTopicIso = cosineSimilarityInt8(vSpace.vec_int8, vSemi.vec_int8);
    const simSameCountryUnrelated = cosineSimilarityInt8(vSpace.vec_int8, vProto.vec_int8);

    expect(simCrossTopicIso).toBeGreaterThan(0.4);
    expect(simSameCountryUnrelated).toBeLessThan(0.12);
    expect(vSpace.active_axes).toContain('外部技术封锁与制裁管制');
    expect(vSpace.active_axes).toContain('供应链脆弱性与进口替代瓶颈');
    expect(vSpace.active_axes).toContain('财政预算优先配置与资源挤出');
    expect(vSpace.active_axes).toContain('子领域能力非均衡分化');
  });

  it('query_theory_matrix 跨议题因果同构召回：零字面国别/领域交集下精准召回“半导体出口管制”同构模型，并严格遵守过滤条件与驳回清理', async () => {
    const db = new MemoryD1().asD1();
    const cir = (await findJournalByName(db, '现代国际关系'))!;
    const fa = (await findJournalByName(db, '外交评论'))!;
    const realism = (await findTerm(db, 'paradigm', '新古典现实主义'))!;
    const constructivism = (await findTerm(db, 'paradigm', '建构主义'))!;

    // 论文 A：高端半导体出口管制与中游产能分化（全文零“俄罗斯”“太空”“卫星”“航天”字眼）
    const semiPid = await createPaper(
      db,
      {
        sha256: '1'.repeat(64),
        title: '多边技术联盟出口管制、财政筛选与中游晶圆产能分化',
        authors: [{ name: '李芯', affiliation: '国关院' }],
        journal_id: cir.id,
        pub_year: 2025,
        issue: '3',
        page_start: '20',
        page_end: '42',
        printed_page_offset: 19,
        file_size: 4096,
        page_count: 3,
        keywords: ['出口管制', '晶圆供应链'],
        language: 'zh',
      },
      USER,
    );
    await replacePages(
      db,
      semiPid,
      [
        { pdf_page: 1, printed_page: '20', body_text: '引言：关键半导体设备断供引发产能结构重组。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
        { pdf_page: 2, printed_page: '25', body_text: '理论框架：外部技术封锁经由国家财政预算优先配置与资源挤出塑造子领域能力分化。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
        { pdf_page: 3, printed_page: '30', body_text: '案例追踪：特种防务芯片局部回补与商用制程延宕。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
      ],
      19,
      USER,
    );
    const semiPaper = (await getPaper(db, semiPid))!;
    const savedSemiModel = await saveTheoryModel(
      db,
      semiPaper,
      {
        label: '外部技术封锁—财政优先挤出—子领域产能非均衡分化模型',
        paradigm_term_id: realism.id,
        literature_critique: '既有经济制裁研究将受制裁国工业体系视为同质性整体，未能廓清国内财政优先配置对不同子领域产能的差异化筛选黑箱。',
        independent_vars: [
          { name: '多边关键设备出口管制与元器件断供强度', description: '联盟清单管制与上游卡脖子程度', evidence_pages: [1] },
          { name: '国内进口替代工业基础存量约束', description: '本土精密制造配套瓶颈', evidence_pages: [2] },
        ],
        mechanism_chain: [
          { step: '跨部门安全筛选与防务预算优先倾斜', description: '国家将稀缺财政拨款与高可靠元器件库存集中投向防务刚需部门，挤出商业研发投入', evidence_pages: [2] },
        ],
        dependent_var: '军工特种芯片局部回补而民用商业产线滞后的非均衡能力分化',
        scope_conditions: '【作者明示边界】适用于兼具国防工业存量但高端元器件高度依赖进口的大国；【识别与证据边界】受限于企业保密数据观测时滞。',
        competing_explanations: [
          { explanation: '纯外部封锁线性衰退论', how_ruled_out: '无法解释同一制裁周期内防务特种产线交付逆势回升', evidence_pages: [3] },
        ],
        empirical_cases: [{ name: '特种晶圆与民用制程对比', role: '比较过程追踪', pages: [3] }],
      },
      USER,
    );

    // 论文 B：即使包含“俄罗斯”字面词，但属于外交礼宾话语叙事（因果机制完全不同构）
    const protoPid = await createPaper(
      db,
      {
        sha256: '2'.repeat(64),
        title: '峰会礼宾象征互动、公共外交叙事与双边声誉修复',
        authors: [{ name: '赵礼', affiliation: '外交系' }],
        journal_id: fa.id,
        pub_year: 2025,
        issue: '2',
        page_start: '50',
        page_end: '68',
        printed_page_offset: 49,
        file_size: 4096,
        page_count: 2,
        keywords: ['礼宾外交', '战略叙事'],
        language: 'zh',
      },
      USER,
    );
    await replacePages(
      db,
      protoPid,
      [
        { pdf_page: 1, printed_page: '50', body_text: '礼宾仪式与话语合法性传播。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
        { pdf_page: 2, printed_page: '55', body_text: '象征符号互动重塑舆论认同。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
      ],
      49,
      USER,
    );
    const protoPaper = (await getPaper(db, protoPid))!;
    await saveTheoryModel(
      db,
      protoPaper,
      {
        label: '外交礼宾仪式—情感话语共鸣—声誉合法性修复模型',
        paradigm_term_id: constructivism.id,
        literature_critique: '传统外交史忽视非正式礼宾符号的情感动员效应。',
        independent_vars: [{ name: '主场峰会礼宾规格设计', description: '象征仪式安排', evidence_pages: [1] }],
        mechanism_chain: [{ step: '媒体话语框定与公众情感共鸣', description: '舆论合法性扩散', evidence_pages: [2] }],
        dependent_var: '双边公众好感度与外交声誉阶段性回升',
        scope_conditions: '【作者明示边界】和平时期首脑互访；【识别与证据边界】民调抽样误差。',
        competing_explanations: [],
        empirical_cases: [],
      },
      USER,
    );

    // 跨议题查询：俄罗斯太空卫星元器件进口替代与军费挤出下的军民能力分化（与论文 A 零国别/太空字面交集）
    const matrix = await queryTheoryMatrix(db, {
      topic: '西方制裁下俄罗斯太空卫星元器件进口替代瓶颈、军费预算挤出与军民能力分化',
      limit: 5,
    });

    expect(matrix.count).toBe(1);
    expect(matrix.items[0]!.model_id).toBe(savedSemiModel.id);
    expect(matrix.items[0]!.match_mode).toBe('causal_isomorphism');
    expect(matrix.items[0]!.isomorphism_score).toBeGreaterThan(0.3);
    expect(matrix.items[0]!.shared_causal_axes).toEqual(
      expect.arrayContaining([
        '外部技术封锁与制裁管制',
        '供应链脆弱性与进口替代瓶颈',
        '财政预算优先配置与资源挤出',
        '子领域能力非均衡分化',
      ]),
    );

    // 期刊过滤条件必须严格生效，语义兜底绝不越权泄漏非指定期刊模型
    const filteredOut = await queryTheoryMatrix(db, {
      topic: '西方制裁下俄罗斯太空卫星元器件进口替代瓶颈、军费预算挤出与军民能力分化',
      journal: '俄罗斯东欧中亚研究',
      limit: 5,
    });
    expect(filteredOut.count).toBe(0);

    // 驳回模型后增量清理向量，不再被召回
    await reviewTheoryModel(db, savedSemiModel.id, 'rejected', USER);
    const afterReject = await queryTheoryMatrix(db, {
      topic: '西方制裁下俄罗斯太空卫星元器件进口替代瓶颈、军费预算挤出与军民能力分化',
      limit: 5,
    });
    expect(afterReject.count).toBe(0);
  });

  it('suggest_rewrites 与 fetch_style_cards 逻辑骨型同构重排：同章节同层级内优先置顶因果/句法最同构的 C 刊段落与卡片，并严守《世经政》跨刊隔离', async () => {
    const db = new MemoryD1().asD1();
    const fa = (await findJournalByName(db, '外交评论'))!;
    const jss = (await findJournalByName(db, '国际安全研究'))!;
    const wep = (await findJournalByName(db, '世界经济与政治'))!;

    async function seedPaperWithCardAndParagraph(opts: {
      sha: string;
      journalId: string;
      title: string;
      excerpt: string;
      skeleton: string;
      connectors: string[];
      paragraph: string;
    }) {
      const pid = await createPaper(
        db,
        {
          sha256: opts.sha.repeat(64),
          title: opts.title,
          authors: [{ name: '周文', affiliation: '国政系' }],
          journal_id: opts.journalId,
          pub_year: 2025,
          issue: '5',
          page_start: '1',
          page_end: '22',
          printed_page_offset: 0,
          file_size: 4096,
          page_count: 2,
          keywords: ['国际安全'],
          language: 'zh',
        },
        USER,
      );
      await replacePages(
        db,
        pid,
        [
          { pdf_page: 1, printed_page: '1', body_text: '一、引言\n研究问题提出与文献梳理。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
          { pdf_page: 2, printed_page: '8', body_text: `二、理论框架\n\n${opts.paragraph}`, footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
        ],
        0,
        USER,
      );
      await upsertAnalysis(
        db,
        pid,
        {
          research_question: '机制如何运行？',
          core_thesis: '结构与国内筛选共同作用。',
          methodology_notes: '案例分析',
          contribution_summary: '理论推进',
          limitations: '样本有限',
          section_outline: [
            { heading: '一、引言', section_type: 'introduction', summary: '导论', pdf_page_start: 1, pdf_page_end: 1 },
            { heading: '二、理论框架', section_type: 'theory_framework', summary: '理论', pdf_page_start: 2, pdf_page_end: 2 },
          ],
        },
        USER,
      );
      const paper = (await getPaper(db, pid))!;
      const saved = await saveStyleCardsBatch(
        db,
        paper,
        [
          {
            section_type: 'theory_framework',
            rhetorical_move: '微观因果链条递进',
            original_excerpt: opts.excerpt,
            excerpt_pdf_page: 2,
            abstract_skeleton: opts.skeleton,
            connectors: opts.connectors,
            usage_notes: '机制递进句式',
          },
        ],
        USER,
      );
      await db.prepare("UPDATE papers SET status = 'reviewed' WHERE id = ?").bind(pid).run();
      return { pid, cardId: saved.results[0]!.id! };
    }

    // 样本 1（《外交评论》，规范扩散与话语合法性骨型——与制裁/预算挤出逻辑不同构）
    const normEx = '国际规范的本土化调适并非单向度观念移植，而是行为体借助话语再阐释重塑议程合法性共识的渐进过程。';
    await seedPaperWithCardAndParagraph({
      sha: 'a',
      journalId: fa.id,
      title: '区域多边规范扩散与话语调适机制',
      excerpt: normEx,
      skeleton: '[国际规范] 的本土化调适并非单向度 [观念移植]，而是 [行为体] 借助 [话语再阐释] 重塑 [合法性共识] 的渐进过程。',
      connectors: ['……并非单向度……，而是……借助……重塑……'],
      paragraph: `${normEx}在多边论坛议程设置中，倡议国往往通过概念嫁接降低东道国的规范排异反应。例如，非正式磋商文本通过吸纳本土治理传统实现了话语折中。由此观之，规范生命力取决于程序共识与地方语境的契合程度。`,
    });

    // 样本 2（《国际安全研究》，制裁封锁 + 排他辨析 + 财政优先挤出 + 能力非均衡分化骨型——与待改稿高度同构）
    const isoEx =
      '在外部技术封锁与上游供应链断供的双重挤压下，目标国工业能力分化不能仅由制裁强度单向解释，而是经由国防预算优先倾斜与资源挤出筛选，虽维系了军工核心产能回补，但受制于进口替代瓶颈而压缩了民用研发空间。';
    const isoSeeded = await seedPaperWithCardAndParagraph({
      sha: 'b',
      journalId: jss.id,
      title: '技术封锁下的国防资源筛选与产业能力非均衡演化',
      excerpt: isoEx,
      skeleton:
        '在 [外部封锁] 与 [供应链断供] 的双重挤压下，[目标国能力分化] 不能仅由 [单一外因] 单向解释，而是经由 [预算优先倾斜] 与 [资源挤出] 筛选，虽维系了 [核心产能回补]，但受制于 [替代瓶颈] 而压缩了 [民用空间]。',
      connectors: ['在……与……的双重挤压下，……不能仅由……单向解释，而是经由……，虽……，但受制于……'],
      paragraph: `${isoEx}这一资源重配逻辑在高端精密制造领域表现得尤为突出。以特种电子元器件特许采购为例，跨部门纵向统筹在短期内保障了战术装备交付连续性。然而，一旦关键基础产线长期缺乏商业造血支撑，上述战略自主努力仍将面临结构性承载力限度。`,
    });

    // 样本 3（《世界经济与政治》，即使带有制裁词汇，主投《俄罗斯东欧中亚研究》时仍须保持跨刊隔离不抢第 1）
    const wepEx =
      '在不对称相互依赖网络的结构性制裁压力下，中心节点权力经由制度锁定重塑了次级行为体的战略自主边界。';
    await seedPaperWithCardAndParagraph({
      sha: 'c',
      journalId: wep.id,
      title: '武器化相互依赖与关系性网络权力演化',
      excerpt: wepEx,
      skeleton: '在 [不对称网络] 的结构性压力下，[中心权力] 经由 [制度锁定] 重塑了 [行为体] 的战略自主边界。',
      connectors: ['在……压力下，……经由……重塑了……'],
      paragraph: `${wepEx}二阶关系权力的再生产并非单纯取决于物质份额对比，更有赖于枢纽规则的排他性演进。因此，体系结构张力在长期内将持续制约边缘节点的去风险选择。`,
    });

    await mineDiscourseUnitsFromCorpus(db);

    // 主投《俄罗斯东欧中亚研究》（库内暂无该刊同节卡片时，从主流非 WEP C 刊中按逻辑骨型同构选优）
    const draftToRewrite =
      '在西方高端抗辐射元器件禁运与战时军费紧约束的叠加压力下，俄罗斯太空能力分化不能仅由外部技术制裁单向解释。俄当局通过国防订单优先配置维持了军用侦察通信卫星补网，但这客观上挤出了民用深空探测与商业航天预算，受制于本土芯片进口替代瓶颈，其远期战略自主目标仍面临工业承载力限度。';

    const suggestion = await suggestRewrites(db, {
      text: draftToRewrite,
      journal: '俄罗斯东欧中亚研究',
      section_type: 'theory_framework',
    });

    expect(suggestion.journal_paths.length).toBeGreaterThanOrEqual(2);
    // 第 1 顺位必须命中逻辑骨型高度同构的《国际安全研究》示范卡，而非规范扩散卡或被隔离的《世界经济与政治》卡
    expect(suggestion.journal_paths[0]!.card_id).toBe(isoSeeded.cardId);
    expect(suggestion.journal_paths[0]!.match_role).toBe('库内主流C刊重要文章示范');
    expect(suggestion.journal_paths[0]!.shared_logic_axes?.length).toBeGreaterThanOrEqual(3);

    // 段落级句群拓扑同样优先置顶逻辑同构的《国际安全研究》自然段
    expect(suggestion.discourse_topologies.length).toBeGreaterThanOrEqual(1);
    expect(suggestion.discourse_topologies[0]!.journal).toBe('国际安全研究');
    expect(suggestion.discourse_topologies[0]!.shared_logic_axes?.length).toBeGreaterThanOrEqual(3);

    // fetch_style_cards 语义兜底：用卡片中从未出现的跨领域词“俄罗斯航天禁运与深空预算挤出”查询，字面 FTS5 为 0 时自动经语义同构向量召回
    const cardRes = await fetchStyleCardsForWriting(db, {
      journal: '俄罗斯东欧中亚研究',
      section_type: 'theory_framework',
      q: '俄罗斯航天卫星元器件禁运与深空探测军费挤出分化',
      limit: 2,
    });
    expect(cardRes.cards.length).toBeGreaterThanOrEqual(1);
    expect(cardRes.cards[0]!.id).toBe(isoSeeded.cardId);
    expect(cardRes.cards[0]!.isomorphism_score).toBeGreaterThan(0.25);

    // 驳回该卡后，其向量立即从索引剔除
    await reviewStyleCard(db, isoSeeded.cardId, 'rejected', USER);
    const afterCardReject = await fetchStyleCardsForWriting(db, {
      journal: '俄罗斯东欧中亚研究',
      section_type: 'theory_framework',
      q: '俄罗斯航天卫星元器件禁运与深空探测军费挤出分化',
      limit: 2,
    });
    expect(afterCardReject.cards.some((c) => c.id === isoSeeded.cardId)).toBe(false);
  });
});
