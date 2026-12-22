import { describe, expect, it } from 'vitest';
import {
  createJournalProfileVersion,
  findJournalByName,
  getJournalProfileBundle,
  reviewJournalProfile,
} from '../../src/db/journals';
import { createPaper, getPaper, replacePages } from '../../src/db/papers';
import { upsertAnalysis } from '../../src/db/reading';
import { saveStyleCardsBatch } from '../../src/db/style';
import { addPaperTags, findTerm } from '../../src/db/taxonomy';
import { saveTheoryModel } from '../../src/db/theory';
import {
  compareJournals,
  fetchStyleCardsForWriting,
  queryTheoryMatrix,
  verifyCitation,
} from '../../src/db/writing';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'codex', model: 'gpt-6.3-astra' };

describe('P3 期刊风格档案版本治理与协同写作引擎', () => {
  it('保护已认可的期刊风格档案不被 AI 新草稿覆盖，并在批准新版本后自动切换 is_current', async () => {
    const mem = new MemoryD1();
    const db = mem.asD1();
    const wep = (await findJournalByName(db, '世界经济与政治'))!;

    // v1：AI 起草，因尚无 approved 版本，暂设为 current (draft)
    const v1 = await createJournalProfileVersion(
      db,
      wep.id,
      {
        based_on_paper_ids: [],
        summary: '偏重微观因果机制推演与严谨学术史对话',
        structure_patterns: '五至六节结构：问题提出 → 文献批判 → 理论框架 → 比较案例 → 结论',
        taboos: '忌空泛对策口号与教材式文献罗列',
        citation_format: '每页重新编号页下注：① 作者：《篇名》，载《刊名》XXXX年第X期，第X页。',
      },
      AI,
    );
    expect(v1.version).toBe(1);
    expect(v1.is_current).toBe(true);
    expect(v1.review_status).toBe('draft');

    // 用户批准 v1
    const approvedV1 = (await reviewJournalProfile(db, v1.id, 'approved', USER))!;
    expect(approvedV1.review_status).toBe('approved');
    expect(approvedV1.is_current).toBe(true);

    // v2：AI 提交新版本草稿 —— 此时 v1 已 approved，v2 不得抢占 is_current
    const v2 = await createJournalProfileVersion(
      db,
      wep.id,
      {
        based_on_paper_ids: [],
        summary: 'v2 补充定量与过程追踪混合设计的偏好说明',
      },
      AI,
    );
    expect(v2.version).toBe(2);
    expect(v2.review_status).toBe('draft');
    expect(v2.is_current).toBe(false);

    const bundleBefore = (await getJournalProfileBundle(db, wep.id))!;
    expect(bundleBefore.current_profile?.version).toBe(1);
    expect(bundleBefore.pending_draft?.version).toBe(2);

    // 用户批准 v2 后，v2 晋升为 is_current，v1 自动退居历史版本
    await reviewJournalProfile(db, v2.id, 'approved', USER);
    const bundleAfter = (await getJournalProfileBundle(db, wep.id))!;
    expect(bundleAfter.current_profile?.version).toBe(2);
    expect(bundleAfter.versions.find((x) => x.version === 1)?.is_current).toBe(false);
  });

  it('跨文献理论矩阵、同组期刊句法卡降级补齐、跨刊对比与逐字引文核查协同闭环', async () => {
    const mem = new MemoryD1();
    const db = mem.asD1();
    const wep = (await findJournalByName(db, '世界经济与政治'))!;
    const fa = (await findJournalByName(db, '外交评论'))!;
    const ncr = (await findTerm(db, 'paradigm', '新古典现实主义'))!;

    const p1Id = await createPaper(
      db,
      {
        sha256: 'a'.repeat(64),
        title: '结构压力与认知框架',
        subtitle: '中等强国的对冲演化',
        authors: [{ name: '李明', affiliation: '北京大学' }],
        journal_id: wep.id,
        pub_year: 2025,
        issue: '4',
        page_start: '45',
        page_end: '72',
        printed_page_offset: 44,
        file_size: 1000,
        page_count: 2,
        keywords: ['战略对冲', '威胁认知'],
        language: 'zh',
      },
      USER,
    );
    await replacePages(
      db,
      p1Id,
      [
        {
          pdf_page: 1,
          body_text: '既有解释虽触及体系结构压力与国内政治因素，却未能廓清单元层次认知变量如何经由具体的传导机制塑造国家的战略选择。',
          footnote_text: '① 需要指出的是，本文并非否认制度约束的独立效用，而是强调其作用受制于安全认知边界。',
          text_source: 'pdfjs',
          quality: 'ok',
        },
        {
          pdf_page: 2,
          body_text: '这一因果链条的闭合依赖于国内战略精英的动员共识与资源调配能力。',
          footnote_text: '',
          text_source: 'pdfjs',
          quality: 'ok',
        },
      ],
      44,
      USER,
    );
    await upsertAnalysis(
      db,
      p1Id,
      { core_question: '为何面临相似体系压力的中等强国采取差异化的战略对冲？' },
      USER,
    );
    await addPaperTags(db, p1Id, [ncr.id], USER);

    const p1 = (await getPaper(db, p1Id))!;
    await saveTheoryModel(
      db,
      p1,
      {
        label: '结构压力—威胁认知—动员能力双层模型',
        paradigm: '新古典现实主义',
        literature_critique: '批判既有结构决定论忽视国内认知与动员黑箱',
        independent_vars: [{ name: '体系权力转移压力', description: '大国竞争烈度上升' }],
        mechanism_chain: [{ step: 'M1：精英威胁认知过滤', description: '领导核心解码外部风险', evidence_pages: [1, 2] }],
        dependent_var: '战略对冲强度分化',
        scope_conditions: '非全面军事冲突时期的中等强国',
        competing_explanations: [{ explanation: '经济相互依赖抑制论', how_ruled_out: '经贸深化期安全排他仍上升', evidence_pages: [2] }],
        empirical_cases: [{ case: '东南亚中等强国比较', period: '2015—2025 年', role: '比较案例' }],
      },
      USER,
    );
    await saveStyleCardsBatch(
      db,
      p1,
      [
        {
          section_type: 'literature_review',
          rhetorical_move: '肯定前人并指明机制黑箱',
          abstract_skeleton:
            '既有解释虽触及[宏观结构变量]与[国内因素]，却未能廓清[单元层认知变量]如何经由[微观传导机制]塑造[战略结果]。',
          original_excerpt:
            '既有解释虽触及体系结构压力与国内政治因素，却未能廓清单元层次认知变量如何经由具体的传导机制塑造国家的战略选择。',
          excerpt_pdf_page: 1,
          connectors: ['既有解释虽触及……却未能廓清……'],
          usage_notes: '文献综述破题转折',
        },
      ],
      USER,
    );

    // 1. queryTheoryMatrix：按关键词“战略对冲”（仅出现在论文关键词与研究问题中）联合召回
    const matrix = await queryTheoryMatrix(db, { topic: '战略对冲 认知', paradigm: '新古典现实主义' });
    expect(matrix.count).toBe(1);
    expect(matrix.items[0]?.causal_chain_summary).toContain('体系权力转移压力');
    expect(matrix.items[0]?.mechanism_chain[0]?.page_anchors[0]).toContain('印 p.45');

    // 2. fetchStyleCardsForWriting：目标期刊为《外交评论》（当前 0 张卡），自动从同组（theory）《世界经济与政治》降级补齐
    const cardsRes = await fetchStyleCardsForWriting(db, {
      journal: '外交评论',
      section_type: 'literature_review',
      limit: 5,
    });
    expect(cardsRes.target.exact_journal_matches).toBe(0);
    expect(cardsRes.target.fallback_group_matches).toBe(1);
    expect(cardsRes.cards[0]?.match_tier).toBe('same_journal_group');
    expect(cardsRes.writing_constraints.length).toBeGreaterThanOrEqual(3);

    // 3. compareJournals：对比《世界经济与政治》与《外交评论》
    const cmp = await compareJournals(db, {
      journals: ['《世界经济与政治》', '外交评论'],
      section_type: 'literature_review',
    });
    expect(cmp.journals.length).toBe(2);
    expect(cmp.journals[0]?.corpus_metrics.style_card_count).toBe(1);

    // 4. verifyCitation：原句逐字核查 + CSSCI 页下注格式生成
    const exactCite = await verifyCitation(db, {
      claim_or_query: '需要指出的是，本文并非否认制度约束的独立效用，而是强调其作用受制于安全认知边界。',
      author: '李明',
    });
    expect(exactCite.hit_count).toBe(1);
    expect(exactCite.hits[0]?.matched_in).toBe('footnote');
    expect(exactCite.hits[0]?.exact_quote_verified).toBe(true);
    expect(exactCite.hits[0]?.printed_page).toBe('45');
    expect(exactCite.hits[0]?.formatted_citations.cssci_footnote).toBe(
      '李明：《结构压力与认知框架——中等强国的对冲演化》，载《世界经济与政治》2025年第4期，第45页。',
    );
  });
});
