import { describe, expect, it } from 'vitest';
import { addEvidence } from '../../src/db/evidence';
import { findJournalByName } from '../../src/db/journals';
import { lintManuscript } from '../../src/db/manuscript';
import {
  createWritingProject,
  reviewProjectArtifact,
  saveProjectArtifact,
} from '../../src/db/projects';
import { diagnoseRelayManuscript } from '../../src/db/relay-diagnosis';
import { loadJournalWordLengthBaseline } from '../../src/db/section-architecture';
import { getSectionBrief } from '../../src/db/section-brief';
import {
  proposeStyleRule,
  recordStyleAdjudication,
  suggestRewrites,
} from '../../src/db/style-memory';
import {
  auditManuscriptRedundancyAndTransitions,
  checkLocalPassageAgainstManuscript,
} from '../../src/domain/manuscript-coherence';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'antigravity', model: 'gemini-3.1-pro' };

describe('P5.8 写作协同规则固化：各刊自适应纯正文篇幅、全链路防重复与自然衔接、接力原题原注保护（v0.9.14）', () => {
  it('全文与单段单句防重复及衔接引擎：同时捕获跨章节整段重复、单句跨章复述、章节过渡断层，并在局部改写时排除自身段落且返回上下相邻段衔接上下文', () => {
    const sections = [
      {
        section_key: 's1',
        heading: '一、制裁冲击下的资源重配',
        section_type: 'theory_framework',
        content_md: [
          '西方高技术出口管制收紧后，俄罗斯航天预算向军用侦察、战术通信与卫星导航倾斜，客观上压缩了民用深空探测与国际商业发射资源。',
          '围绕高端宇航级抗辐射元器件进口替代难题，国防采购部门通过特许平行进口渠道与国产降级替代维持关键在轨星座补网节奏，但基础晶圆代工产线瓶颈依然制约长期迭代。',
        ].join('\n\n'),
      },
      {
        section_key: 's2',
        heading: '二、主要领域的能力调整',
        section_type: 'case_tracing',
        content_md: [
          // 故意与 s1 第 2 段高度重复，且首段与 s1 末段无过渡钩子（制造重复告警）
          '在高端宇航级抗辐射元器件进口替代受阻背景下，国防采购部门依托特许平行进口渠道与国产降级替代维持关键在轨星座补网节奏，然而基础晶圆代工产线瓶颈依旧制约长期迭代。',
          '在此基础上，格洛纳斯导航系统通过部署新一代国产化导航卫星保持全球覆盖精度，为前线远程精确制导武器提供连续定位与授时支撑。',
          '月球南极科研基地双边备忘录近期进入立法审议程序，部分发展中国家科研院所围绕深空载荷搭载名额分配展开技术磋商与经费评估。',
        ].join('\n\n'),
      },
    ];

    const fullAudit = auditManuscriptRedundancyAndTransitions(sections, ['抗辐射元器件', '平行进口', '格洛纳斯']);
    expect(fullAudit.redundancies.length).toBeGreaterThanOrEqual(1);
    expect(fullAudit.redundancies[0]?.section_a).toBe('s1');
    expect(fullAudit.redundancies[0]?.section_b).toBe('s2');
    // s2 第 2 段 → 第 3 段零核心词回指且无转折过渡词，检出段间跳跃
    expect(fullAudit.transition_gaps.some((g) => g.section_key === 's2')).toBe(true);

    // 局部修改 s2 第 2 段中的一句话：即便只改单句，若把 s1 的核心长句搬过来，也会被单句级跨章重复扫描精准捕获，且绝不误判 s2 第 2 段自身
    const originalParaInS2 =
      '在此基础上，格洛纳斯导航系统通过部署新一代国产化导航卫星保持全球覆盖精度，为前线远程精确制导武器提供连续定位与授时支撑。';
    const candidateSingleSentenceEdit =
      '在此基础上，西方高技术出口管制收紧后，俄罗斯航天预算向军用侦察、战术通信与卫星导航倾斜，客观上压缩了民用深空探测与国际商业发射资源。';

    const localCheck = checkLocalPassageAgainstManuscript({
      passage_text: candidateSingleSentenceEdit,
      reference_source_text: originalParaInS2,
      current_section_key: 's2',
      sections,
      core_concepts: ['格洛纳斯', '战术通信', '卫星导航'],
    });
    expect(localCheck.located_in_section).toBe('s2');
    expect(localCheck.located_paragraph_index).toBe(2);
    expect(localCheck.surrounding_context.preceding_tail).toContain('平行进口');
    expect(localCheck.surrounding_context.following_head).toContain('月球南极');
    expect(localCheck.manuscript_redundancies.some((r) => r.section_key === 's1')).toBe(true);
    expect(localCheck.manuscript_redundancies.some((r) => r.section_key === 's2' && r.paragraph_index === 2)).toBe(false);
  });

  it('全链路闭环（getSectionBrief + suggestRewrites + saveProjectArtifact + lintManuscript）：各刊自适应纯正文/结语上限与局部改写防重复全部生效', async () => {
    const db = new MemoryD1().asD1();
    const reeca = (await findJournalByName(db, '俄罗斯东欧中亚研究'))!;

    // 在库内插入两篇已精读的目标刊论文，建立该刊实证纯正文与结语字数基线（页下注不计入纯正文）
    for (const [idx, bodyChars, concChars] of [
      [1, 14000, 900],
      [2, 16000, 1000],
    ] as const) {
      const pidPaper = `pp_reeca_base_${idx}`;
      await db
        .prepare(
          `INSERT INTO papers (id, journal_id, title, authors, pub_year, language, r2_key, file_sha256, file_size, page_count, status, status_updated_at, created_at, updated_at)
           VALUES (?, ?, ?, '["测试作者"]', 2025, 'zh', ?, ?, 1024, 3, 'reviewed', datetime('now'), datetime('now'), datetime('now'))`,
        )
        .bind(pidPaper, reeca.id, `俄欧研究基线样本${idx}`, `papers/${pidPaper}.pdf`, `sha_${pidPaper}`)
        .run();
      await db
        .prepare(`INSERT INTO paper_pages (paper_id, pdf_page, printed_page, body_text, footnote_text) VALUES (?, 1, '1', ?, ?)`)
        .bind(pidPaper, '引'.repeat(3000), '注'.repeat(2500))
        .run();
      await db
        .prepare(`INSERT INTO paper_pages (paper_id, pdf_page, printed_page, body_text, footnote_text) VALUES (?, 2, '2', ?, ?)`)
        .bind(pidPaper, '析'.repeat(bodyChars - 3000 - concChars), '注'.repeat(3000))
        .run();
      await db
        .prepare(`INSERT INTO paper_pages (paper_id, pdf_page, printed_page, body_text, footnote_text) VALUES (?, 3, '3', ?, ?)`)
        .bind(pidPaper, '结'.repeat(concChars), '注'.repeat(800))
        .run();
    }
    await db
      .prepare(
        `INSERT OR REPLACE INTO journal_style_metrics (journal_id, section_type, metrics_json, paper_count, char_count, computed_at)
         VALUES (?, 'conclusion', ?, 2, 1800, datetime('now'))`,
      )
      .bind(
        reeca.id,
        JSON.stringify({
          samples: 2,
          avg_sentence_len: { mean: 34, p50: 34, p90: 48 },
          avg_paragraph_len: { mean: 240, p50: 240, p90: 340 },
          densities: {},
          numbered_enumeration_ratio: 0,
          method_paragraph_ratio: 0,
        }),
      )
      .run();

    const baseline = await loadJournalWordLengthBaseline(db, { journal_id: reeca.id });
    expect(baseline.basis_level).toBe('target_journal');
    expect(baseline.sample_papers).toBe(2);
    // 纯正文排除 6300 字页下注并按 0.94 标点折算后，中位数落在 14100 字，结语上限根据 900 字实证计算（1300 字）而非一刀切硬编码
    expect(baseline.body_words_p50).toBe(14100);
    expect(baseline.recommended_conclusion_max).toBeLessThan(1400);

    const created = await createWritingProject(
      db,
      {
        title: '俄罗斯太空战略调整测试',
        direction: '俄罗斯太空战略',
        target_journal_ids: [reeca.id],
      },
      USER,
    );
    const projId = created.project.id;

    const outline = await saveProjectArtifact(
      db,
      {
        project_id: projId,
        kind: 'outline',
        content_md: '# 结构',
        content_json: {
          target_journal: '俄罗斯东欧中亚研究',
          total_word_budget: 2600,
          sections: [
            { section_key: 's1', heading: '一、调整动因', section_type: 'theory_framework', purpose: '动因', moves: ['微观因果链条递进'], word_budget: 800 },
            { section_key: 's2', heading: '二、主要举措', section_type: 'case_tracing', purpose: '举措', moves: ['过程追踪因果检验'], word_budget: 800 },
            { section_key: 's3', heading: '三、结语', section_type: 'conclusion', purpose: '结语', moves: ['总结理论贡献'], word_budget: 1000 },
          ],
        },
        skip_gate_reason: '测试跳过前置门禁',
      },
      AI,
    );
    await reviewProjectArtifact(db, outline.artifact.id, { decision: 'approve', note: '结构认可' }, USER);

    await addEvidence(
      db,
      projId,
      {
        code: 'E1',
        kind: 'archive',
        claim_or_summary: '俄罗斯联邦航天国家集团年度公报',
        source_citation: 'Госкорпорация «Роскосмос», Годовой отчёт 2024.',
      },
      AI,
    );

    await saveProjectArtifact(
      db,
      {
        project_id: projId,
        kind: 'section_draft',
        section_key: 's1',
        content_md:
          '受西方全方位出口管制与主权发射场合作中断双重冲击，俄罗斯联邦航天国家集团将有限财政拨款集中投向军用战术侦察星座与格洛纳斯导航补网[[E1]]，客观上推迟了深空探测与大型商业运载火箭计划。',
        content_json: { heading: '一、调整动因' },
      },
      AI,
    );

    // 1) getSectionBrief 暴露目标刊自适应纯正文字数基线与已写章节防重复摘要
    const briefS2 = await getSectionBrief(db, projId, 's2');
    expect(briefS2.word_budget_policy.body_excludes_footnotes).toBe(true);
    expect(briefS2.word_budget_policy.target_journal_empirical_baseline.basis_level).toBe('target_journal');
    expect(briefS2.cross_section_anti_redundancy_and_flow.other_drafted_sections_count).toBe(1);
    expect(briefS2.cross_section_anti_redundancy_and_flow.other_drafted_sections_digest[0]?.section_key).toBe('s1');

    // 2) saveProjectArtifact 保存 s2 时若跨章重复 s1 的核心论述，实时触发跨章节重复论述提示
    const s2Saved = await saveProjectArtifact(
      db,
      {
        project_id: projId,
        kind: 'section_draft',
        section_key: 's2',
        content_md: [
          '在此背景下，受西方全方位出口管制与主权发射场合作中断双重冲击，俄罗斯联邦航天国家集团将有限财政拨款集中投向军用战术侦察星座与格洛纳斯导航补网[[E1]]，客观上推迟了深空探测与大型商业运载火箭计划。',
          '与此同时，北方东方航天发射场加快推进地面测控配套改造，以降低对境外租赁发射工位的制度依赖[[E1]]。',
        ].join('\n\n'),
        content_json: { heading: '二、主要举措' },
      },
      AI,
    );
    expect(s2Saved.artifact.warnings.some((w) => w.includes('跨章节重复论述提示'))).toBe(true);

    // 3) suggestRewrites 对单段/单句改写实时返回上下文衔接信息并在 candidate_check 中拦截跨章重复
    const rw = await suggestRewrites(db, {
      project_id: projId,
      section_key: 's2',
      text: '与此同时，北方东方航天发射场加快推进地面测控配套改造，以降低对境外租赁发射工位的制度依赖[[E1]]。',
      candidate_rewrite:
        '与此同时，受西方全方位出口管制与主权发射场合作中断双重冲击，俄罗斯联邦航天国家集团将有限财政拨款集中投向军用战术侦察星座与格洛纳斯导航补网[[E1]]。',
    });
    expect(rw.manuscript_coherence_context?.located_in_section).toBe('s2');
    expect(rw.candidate_check?.redundancy_warnings?.some((w) => w.includes('调整动因'))).toBe(true);

    // 4) lintManuscript 对结语超出目标期刊实证结语上限发出告警，并检出跨章重复
    await saveProjectArtifact(
      db,
      {
        project_id: projId,
        kind: 'section_draft',
        section_key: 's3',
        content_md: '结语回扣全篇核心发现并指出远期战略限度受制于高端微电子工业基础。'.repeat(55),
        content_json: { heading: '三、结语' },
      },
      AI,
    );
    const lint = await lintManuscript(db, projId);
    const codes = lint.issues.map((i) => i.code);
    expect(codes).toContain('conclusion_length_exceeded');
    expect(codes).toContain('cross_section_duplicate_argument');
  });

  it('接力诊断原题骨架与三语原注清单 + Web 裁决 learned_condition 自动沉淀', async () => {
    const db = new MemoryD1().asD1();

    const rawRelayMd = [
      '## 一、问题的提出',
      '围绕外部制裁冲击下的俄罗斯航天工业转型，既有研究存在明显分歧[^1][^2][^3]。',
      '## 二、主要调整方向',
      '### （一）军用侦察与通信星座补网',
      '主管部门优先保障在轨军用光学与雷达卫星补网，民用商业发射排期相应顺延。',
      '### （二）发射场与地面测控自主化',
      '东方航天发射场逐步承接高轨与太阳同步轨道发射任务。',
      '',
      '[^1]: 参见肖河：《大国战略竞争与高技术管制》，载《世界经济与政治》2024年第5期，第32页。',
      '[^2]: Госкорпорация «Роскосмос», Отчёт о деятельности за 2023 год, https://roscosmos.ru/report?utm_source=chatgpt.com',
      '[^3]: Pavel Luzin, "Russia’s Space Program Under Sanctions," Riddle Russia, May 2024, https://ridl.io/space-2024',
    ].join('\n');

    const relay = await diagnoseRelayManuscript(db, {
      raw_markdown: rawRelayMd,
      journal: '俄罗斯东欧中亚研究',
    });
    expect(relay.original_heading_skeleton.headings.some((h) => h.level === 1 && h.heading.includes('问题的提出'))).toBe(true);
    expect(relay.original_heading_skeleton.headings.some((h) => h.level === 2 && h.heading.includes('（一）军用侦察'))).toBe(true);
    expect(relay.original_footnotes_inventory.total_detected).toBe(3);
    expect(relay.original_footnotes_inventory.zh_count).toBe(1);
    expect(relay.original_footnotes_inventory.ru_count).toBe(1);
    expect(relay.original_footnotes_inventory.en_count).toBe(1);
    expect(relay.original_footnotes_inventory.tracking_url_count).toBe(1);

    // 验证 Web 后台点击裁决未显式传 learned_condition 时自动从 user_reason 派生沉淀
    const proposed = await proposeStyleRule(db, USER, {
      statement: '避免连续高频使用“不是……而是……”二元对比句式',
      rule_kind: 'avoid',
      origin: 'user_correction',
      scope_level: 'language',
      language: 'zh',
      detector: { type: 'regex', pattern: '不是[^。；！？]{1,35}而是', min_in_window: 2, window_chars: 600 },
    });
    const adj = await recordStyleAdjudication(
      db,
      USER,
      {
        rule_id: proposed.rule.id,
        case_kind: 'draft_sentence',
        excerpt: '这一战略转向不是短期应急收缩，而是受制于军工复合体资源筛选的结构性重配。',
        verdict: 'allowed_here',
        user_reason: '单处低频用于界定核心因果机制的排他命题时自然可读，只要不连续堆叠即可',
      },
    );
    const row = await db
      .prepare('SELECT learned_condition FROM style_rule_adjudications WHERE id = ?')
      .bind(adj.adjudication_id)
      .first<{ learned_condition: string | null }>();
    expect(row?.learned_condition).toContain('单处低频用于界定核心因果机制');
  });
});
