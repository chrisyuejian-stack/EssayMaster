import { describe, expect, it } from 'vitest';
import { validateSkeleton, verifyExcerptOnPages } from '../../src/domain/excerpt';

const samplePages = [
  {
    pdf_page: 1,
    body_text:
      '既有解释虽触及体系结构压力与国内政治因素，却未能廓清单元层次认知变量如何经由具体的传导机制塑造国家的战略选择。①本文认为，决策者对结构压力的认知框架决定了威胁评估的方向',
    footnote_text: '① 参见某学者关于新古典现实主义因果机制的商榷，尽管该框架富有启发性，但在操作化层面仍存张力。',
  },
  {
    pdf_page: 2,
    body_text: '，而国内动员能力则决定了战略调整的幅度，这一因果链条的闭合依赖于两者的互动。',
    footnote_text: '',
  },
];

describe('原文示范句逐字核验 verifyExcerptOnPages', () => {
  it('匹配正文连续原句（兼容忽略行内上标注号与标点差异）', () => {
    const r = verifyExcerptOnPages(
      '既有解释虽触及体系结构压力与国内政治因素，却未能廓清单元层次认知变量如何经由具体的传导机制塑造国家的战略选择。本文认为',
      1,
      samplePages,
      2,
    );
    expect(r).toEqual({ ok: true, matched_pdf_page: 1, matched_in: 'body' });
  });

  it('匹配页下注中的学术商榷句，并容忍 ±1 页偏差', () => {
    const r = verifyExcerptOnPages('尽管该框架富有启发性，但在操作化层面仍存张力。', 2, samplePages, 2);
    expect(r).toEqual({ ok: true, matched_pdf_page: 1, matched_in: 'footnote', adjusted_from: 2 });
  });

  it('匹配跨页连续原句', () => {
    const r = verifyExcerptOnPages(
      '决策者对结构压力的认知框架决定了威胁评估的方向，而国内动员能力则决定了战略调整的幅度',
      1,
      samplePages,
      2,
    );
    expect(r).toEqual({ ok: true, matched_pdf_page: 1, matched_in: 'cross_page' });
  });

  it('拒绝编造改写句与使用省略号删节中间词句的摘录', () => {
    const fake = verifyExcerptOnPages('既有学者虽然讨论了国际体系压力，但忽视了领导人心理认知的作用。', 1, samplePages, 2);
    expect(fake.ok).toBe(false);
    if (!fake.ok) {
      expect(fake.code).toBe('excerpt_not_found');
      expect(fake.nearest_snippet).toBeTruthy();
    }

    const elided = verifyExcerptOnPages('既有解释虽触及……却未能廓清单元层次认知变量如何塑造国家的战略选择。', 1, samplePages, 2);
    expect(elided.ok).toBe(false);
    if (!elided.ok) expect(elided.code).toBe('ellipsis_elision');
  });

  it('拒绝越界页码与过短摘录', () => {
    const oob = verifyExcerptOnPages('既有解释虽触及体系结构压力与国内政治因素', 5, samplePages, 2);
    expect(oob.ok).toBe(false);
    if (!oob.ok) expect(oob.code).toBe('page_out_of_range');

    const short = verifyExcerptOnPages('既有解释', 1, samplePages, 2);
    expect(short.ok).toBe(false);
    if (!short.ok) expect(short.code).toBe('excerpt_too_short');
  });

  it('摘录出现在 ±1 窗口之外时报告实际页码与来源，否则返回目标页近似片段', () => {
    const pages = [
      ...samplePages,
      {
        pdf_page: 4,
        body_text: '联盟重组改变了地区均势结构，中等强国因此更加重视对冲空间的制度保障。',
        footnote_text: '参见作者对威慑信号成本的进一步讨论，这一注释提供了可核对的页下注原句。',
      },
    ];
    const elsewhere = verifyExcerptOnPages('联盟重组改变了地区均势结构，中等强国因此更加重视对冲空间的制度保障。', 1, pages, 4);
    expect(elsewhere.ok).toBe(false);
    if (!elsewhere.ok) {
      expect(elsewhere.code).toBe('excerpt_not_found');
      expect(elsewhere.found_pdf_page).toBe(4);
      expect(elsewhere.found_in).toBe('body');
    }

    const footnoteHit = verifyExcerptOnPages('参见作者对威慑信号成本的进一步讨论，这一注释提供了可核对的页下注原句。', 1, pages, 4);
    expect(footnoteHit.ok).toBe(false);
    if (!footnoteHit.ok) {
      expect(footnoteHit.found_pdf_page).toBe(4);
      expect(footnoteHit.found_in).toBe('footnote');
    }
  });
});

describe('去事实化句法骨架校验 validateSkeleton', () => {
  it('规范化中文方括号并通过干净的去事实化骨架', () => {
    const r = validateSkeleton(
      '既有解释虽触及【宏观结构性诱因】与【单元属性】，却未能廓清[中介认知变量]如何经由[微观传导机制]塑造[结果行为分化]。',
      ['冷战后越南与菲律宾对华对冲战略'],
    );
    expect(r.ok).toBe(true);
    expect(r.normalized_skeleton).toContain('[宏观结构性诱因]');
    expect(r.placeholders.length).toBe(5);
    expect(r.warnings).toEqual([]);
  });

  it('拒绝无占位符或无句法结构的残缺骨架', () => {
    const noPh = validateSkeleton('既有解释虽触及体系结构压力，却未能廓清单元认知机制。');
    expect(noPh.ok).toBe(false);
    expect(noPh.code).toBe('missing_placeholder');

    const bare = validateSkeleton('[自变量] -> [中介变量] -> [因变量]');
    expect(bare.ok).toBe(false);
    expect(bare.code).toBe('skeleton_too_bare');
  });

  it('对残留案例专有名词、国名或年份的骨架发出待审警告', () => {
    const r = validateSkeleton(
      '自 2016 年以来，面对[大国竞争压力]，菲律宾与越南并未简单倒向美国，而是通过[制度缓冲机制]维持战略回旋空间。',
      ['2016年以来菲律宾与越南对冲战略比较'],
    );
    expect(r.ok).toBe(true);
    expect(r.warnings.length).toBeGreaterThanOrEqual(2);
  });
});
