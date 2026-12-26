import { describe, expect, it } from 'vitest';
import { findJournalByName } from '../../src/db/journals';
import { createPaper, getPaper, replacePages } from '../../src/db/papers';
import { createWritingProject, reviewProjectArtifact, saveProjectArtifact } from '../../src/db/projects';
import { saveStyleCardsBatch } from '../../src/db/style';
import {
  annotateCards,
  listStyleRules,
  proposeStyleRule,
  resolveApplicableRules,
  reviewStyleRule,
} from '../../src/db/style-memory';
import {
  compileKeywordsToRegexDetector,
  diffSubstantiveDepth,
  inferDetectorFromStatement,
  runDetector,
  validateRegexDetector,
} from '../../src/domain/style-detectors';
import { buildDetectorSpecFromForm, splitHighlightedParts } from '../../web/src/pages/StyleRules';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'antigravity', model: 'gemini-3.1-pro' };

describe('P5.1/P5.2 红队加固回归（v0.9.5）', () => {
  it('capital_metonymy 排除时间、审判、金融城、公社、院校全称与地理位移，仍捕获借代', () => {
    const spec = { type: 'builtin' as const, id: 'capital_metonymy' as const };
    const negatives = [
      '莫斯科时间下午三点开始会谈。',
      '北京时间今晚公布数据。',
      '东京审判确立了战后秩序叙事。',
      '伦敦金融城对离岸清算规则具有塑造力。',
      '巴黎公社并非本次分析对象。',
      '代表团自华盛顿至布鲁塞尔展开磋商。',
      '代表团飞到布鲁塞尔。',
      '莫斯科国际关系学院发布了评估报告。',
      '在2021年布鲁塞尔峰会后，欧盟调整了出口管制。',
      '作者曾与莫斯科国立国际关系学院合作。',
      '《北京共识》并非官方文件。华盛顿共识影响了拉美改革路径。巴黎协定设定了国家自主贡献框架。',
    ];
    for (const text of negatives) {
      expect(runDetector(spec, text).hits, text).toHaveLength(0);
    }
    expect(runDetector(spec, '华盛顿加快调整采购机制，布鲁塞尔对此保持审慎。').hits.map((h) => h.match)).toEqual([
      '华盛顿',
      '布鲁塞尔',
    ]);
    expect(runDetector(spec, '观察家看到华盛顿加快调整采购机制。').hits.map((h) => h.match)).toEqual(['华盛顿']);
  });

  it('quoted_abstract_and_vague 识别直角/弯引号抽象词，并排除专名后缀与统计术语', () => {
    const spec = { type: 'builtin' as const, id: 'quoted_abstract_and_vague' as const };
    expect(runDetector(spec, '依托财政「内循环」与政策‘减震器’维持运转。').hits.map((h) => h.match)).toEqual([
      '「内循环」',
      '‘减震器’',
    ]);
    const negatives = [
      '推进“北斗”系统建设。',
      '推进“嫦娥”探月工程。',
      '举行“和平使命”演习。',
      '落实“一带一路”倡议。',
      '设立“卫星通信与对地观测”专项。',
      '两者相关系数为0.82，这一相关性并不稳健，呈现负相关，结果显著相关，采用相关分析。',
    ];
    for (const text of negatives) {
      expect(runDetector(spec, text).hits, text).toHaveLength(0);
    }
  });

  it('compileKeywordsToRegexDetector 转义元字符、保留竖线字面量，超长词表失败而非静默截断', () => {
    const escaped = compileKeywordsToRegexDetector('foo(bar)、X(Y)|Z[1]、foo.bar');
    expect(escaped?.type).toBe('regex');
    expect(validateRegexDetector(escaped!.type === 'regex' ? escaped.pattern : '')).toBeNull();
    expect(runDetector(escaped!, '出现 foo(bar) 与 foo.bar。').hits.map((h) => h.match)).toEqual(['foo(bar)', 'foo.bar']);
    expect(runDetector(escaped!, '这里出现字母 a 与张力。').hits).toHaveLength(0);

    const pipeList = compileKeywordsToRegexDetector('张力|底盘');
    expect(pipeList?.type === 'regex' ? pipeList.pattern : '').toBe('张力|底盘');
    expect(runDetector(pipeList!, '两者存在张力并动摇底盘。').hits.map((h) => h.match)).toEqual(['张力', '底盘']);

    expect(compileKeywordsToRegexDetector('a|b')).toBeNull();
    const piped = compileKeywordsToRegexDetector('a|b、张力');
    expect(piped?.type === 'regex' ? piped.pattern : '').toBe('张力');
    expect(runDetector(piped!, '这里出现字母 a 与张力。').hits.map((h) => h.match)).toEqual(['张力']);

    const consecutive = compileKeywordsToRegexDetector('A……B……C……D');
    expect(consecutive).not.toBeNull();
    expect(validateRegexDetector(consecutive!.type === 'regex' ? consecutive.pattern : '')).toBeNull();

    const tooLong = Array.from({ length: 80 }, (_, i) => `词条${String(i).padStart(2, '0')}`).join('、');
    expect(compileKeywordsToRegexDetector(tooLong)).toBeNull();
  });

  it('inferDetectorFromStatement 不把改用建议写入禁词，并稳定识别混合引号与相关指代', () => {
    const mixed = inferDetectorFromStatement('不用张力、底盘，改用结构性矛盾、产业根基', 'lexicon');
    expect(mixed?.type).toBe('regex');
    expect(mixed?.type === 'regex' ? mixed.pattern : '').toBe('张力|底盘');

    const tagged = inferDetectorFromStatement('不用张力、底盘等标签；改用结构性矛盾、产业根基', 'lexicon');
    expect(tagged?.type === 'regex' ? tagged.pattern : '').toBe('张力|底盘');

    expect(inferDetectorFromStatement('少用‘相关……’等含混指代', 'avoid')).toEqual({
      type: 'builtin',
      id: 'quoted_abstract_and_vague',
    });
    const quoted = inferDetectorFromStatement('避免使用‘张力’、‘底盘’', 'lexicon');
    expect(quoted?.type === 'regex' ? quoted.pattern : '').toBe('张力|底盘');
  });

  it('合法风格改写保留边界命题：取决于改以……为前提或系于时不误报 dropped_boundaries', () => {
    const before = '算力投入转化为实际能力仍取决于跨部门权限衔接。这一转向不能仅由总统更替加以解释。';
    const afterPremise = '算力投入转化为实际能力仍以跨部门权限衔接为前提。这一转向不能仅由总统更替加以解释。';
    const afterXiyu = '算力投入转化为实际能力仍系于跨部门权限衔接。这一转向不能仅由总统更替加以解释。';
    expect(diffSubstantiveDepth(before, afterPremise).preserved).toBe(true);
    expect(diffSubstantiveDepth(before, afterXiyu).preserved).toBe(true);

    const quotedBefore = '俄方依托财政“内循环”维持运转，落地仍取决于跨部门权限衔接。';
    const quotedAfter = '俄方依托财政内循环维持运转，落地仍取决于跨部门权限衔接。';
    expect(diffSubstantiveDepth(quotedBefore, quotedAfter).preserved).toBe(true);
  });

  it('把禁用的“不是……而是……”改成直接排他命题时保深通过，真正抹平排他主张时仍报 dropped_ruling_out', () => {
    const rewrite1 = diffSubstantiveDepth(
      '结果不是制度惯性，而是跨部门权限衔接失灵。',
      '结果源于跨部门权限衔接失灵，制度惯性只是表象。',
    );
    expect(rewrite1.preserved).toBe(true);
    expect(rewrite1.dropped_ruling_out).toEqual([]);

    const rewrite2 = diffSubstantiveDepth(
      '不是单纯的资源短缺，而是权限配置错位。',
      '权限配置错位才是原因，资源短缺并非充分解释。',
    );
    expect(rewrite2.preserved).toBe(true);
    expect(rewrite2.dropped_ruling_out).toEqual([]);

    const rewrite3 = diffSubstantiveDepth(
      '这一转向不是由总统更替决定，而是取决于跨部门权限衔接。',
      '这一转向由跨部门权限衔接决定，总统更替不足以解释。',
    );
    expect(rewrite3.preserved).toBe(true);
    expect(rewrite3.dropped_ruling_out).toEqual([]);
    expect(rewrite3.dropped_boundaries).toEqual([]);

    const flattened = diffSubstantiveDepth(
      '结果不是制度惯性，而是跨部门权限衔接失灵。',
      '结果与制度惯性和跨部门权限衔接都有关系。',
    );
    expect(flattened.preserved).toBe(false);
    expect(flattened.dropped_ruling_out.length).toBeGreaterThanOrEqual(1);
  });

  it('Highlighted 对正则特殊字符与空命中安全，不会因空串拆分失控', () => {
    expect(splitHighlightedParts('张力(底盘)|基本盘', ['(底盘)', '|'])).toEqual(['张力', '(底盘)', '', '|', '基本盘']);
    expect(splitHighlightedParts('abc', ['', '  '])).toEqual(['abc']);
    expect(splitHighlightedParts('华盛顿加快', ['华盛顿'])).toEqual(['', '华盛顿', '加快']);
  });

  it('编辑表单保留 builtin params 与 regex flags；仅改 exceptions 不丢检测器细节', () => {
    const builtin = buildDetectorSpecFromForm({
      mode: 'builtin',
      statement: '连续多次抽象并列须复核',
      kind: 'avoid',
      keywordsText: '',
      builtinId: 'abstract_parallel',
      regexPattern: '',
      detectorLabel: '',
      initialDetector: { type: 'builtin', id: 'abstract_parallel', params: { min_in_window: 2, window_chars: 320 } },
    });
    expect(builtin).toEqual({
      ok: true,
      spec: { type: 'builtin', id: 'abstract_parallel', params: { min_in_window: 2, window_chars: 320 } },
    });

    const regex = buildDetectorSpecFromForm({
      mode: 'regex',
      statement: '不用张力一类比喻标签',
      kind: 'lexicon',
      keywordsText: '',
      builtinId: 'capital_metonymy',
      regexPattern: '张力|底盘',
      detectorLabel: '复核比喻术语',
      initialDetector: { type: 'regex', pattern: '张力|底盘', flags: 'u', label: '复核比喻术语' },
    });
    expect(regex.ok && regex.spec).toMatchObject({ type: 'regex', pattern: '张力|底盘', flags: 'u' });
  });

  it('detector 改为 null 时清除旧 tension 链接；narrow 省略 detector 时保留原检测器并重算证据', async () => {
    const db = new MemoryD1().asD1();
    const mir = (await findJournalByName(db, '现代国际关系'))!;
    const paperId = await createPaper(
      db,
      {
        sha256: 'f'.repeat(64),
        title: '首都借代测试文献',
        authors: [{ name: '测试作者', affiliation: '某院所' }],
        journal_id: mir.id,
        pub_year: 2025,
        file_size: 1024,
        page_count: 1,
        language: 'zh',
      },
      USER,
    );
    const pageBody = '面对低轨星座竞争，华盛顿加快调整采购机制。';
    await replacePages(
      db,
      paperId,
      [{ pdf_page: 1, printed_page: '20', body_text: pageBody, footnote_text: '', text_source: 'pdfjs', quality: 'ok' }],
      19,
      USER,
    );
    const paper = (await getPaper(db, paperId))!;
    const savedCards = await saveStyleCardsBatch(
      db,
      paper,
      [
        {
          section_type: 'case_tracing',
          rhetorical_move: '肯定前人并指明机制黑箱',
          original_excerpt: pageBody,
          excerpt_pdf_page: 1,
          abstract_skeleton: '面对 [外部竞争]，[主权政府] 加快调整 [政策机制]，并说明其对 [治理领域] 的含义。',
          connectors: ['面对……加快调整……'],
          usage_notes: '案例追踪句',
        },
      ],
      USER,
    );
    const cardId = savedCards.results[0]!.id!;

    const created = await proposeStyleRule(db, USER, {
      statement: '中文国际关系论文不用首都代指国家；根据实际行为主体使用准确名称。',
      rule_kind: 'lexicon',
      scope_level: 'language',
      language: 'zh',
      origin: 'user_correction',
      activate: true,
    });
    expect(created.rule.detector).toMatchObject({ type: 'builtin', id: 'capital_metonymy' });
    expect(savedCards.saved_count).toBe(1);
    expect(created.corpus_evidence.triggered_cards).toBe(1);
    const before = await listStyleRules(db, { status: 'live', q: '首都代指' });
    expect(before.rules[0]?.card_links.tension).toBeGreaterThanOrEqual(1);

    const cleared = await reviewStyleRule(db, USER, {
      rule_id: created.rule.id,
      action: 'update',
      patch: { detector: null },
    });
    expect(cleared.rule.has_detector).toBe(false);
    const afterClear = await listStyleRules(db, { status: 'all', q: '首都代指' });
    expect(afterClear.rules[0]?.card_links.tension ?? 0).toBe(0);
    const applicable = await resolveApplicableRules(db, { language: 'zh', journal_id: mir.id, section_type: 'case_tracing' });
    const ann = await annotateCards(db, [cardId], applicable);
    expect(ann.get(cardId)?.tension ?? []).toHaveLength(0);

    const rebound = await reviewStyleRule(db, USER, {
      rule_id: created.rule.id,
      action: 'update',
      patch: { detector: { type: 'builtin', id: 'capital_metonymy' } },
    });
    expect(rebound.rule.has_detector).toBe(true);

    const narrowed = await reviewStyleRule(db, USER, {
      rule_id: created.rule.id,
      action: 'narrow',
      patch: {
        statement: created.rule.statement,
        exceptions: '直接引语或机构专名中的首都名称除外',
        scope_level: 'journal',
        journal_id: mir.id,
      },
    });
    expect(narrowed.rule.detector).toMatchObject({ type: 'builtin', id: 'capital_metonymy' });
    expect(narrowed.rule.corpus_evidence.in_scope?.label).toContain('现代国际关系');
  });

  it('saveProjectArtifact 拒绝用其他章节底稿做深度比对，首版不产生幽灵保深结果', async () => {
    const db = new MemoryD1().asD1();
    const mir = (await findJournalByName(db, '现代国际关系'))!;
    const { project, brief } = await createWritingProject(db, { direction: '跨部门权限衔接', target_journal_ids: [mir.id] }, AI);
    await reviewProjectArtifact(db, brief.id, { decision: 'approve', note: '立项通过' }, AI);
    await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'outline',
        skip_gate_reason: '测试直达结构',
        content_md: '# 结构',
        content_json: {
          target_journal: '现代国际关系',
          total_word_budget: 1200,
          sections: [
            { section_key: 's0_intro', heading: '引言', section_type: 'introduction', purpose: '提出问题', moves: ['推进论证'], word_budget: 400, evidence_slots: [], citation_slots: [] },
            { section_key: 's1_mech', heading: '机制', section_type: 'theory_framework', purpose: '机制', moves: ['推进论证'], word_budget: 400, evidence_slots: [], citation_slots: [] },
            { section_key: 's2_conc', heading: '结论', section_type: 'conclusion', purpose: '总结', moves: ['推进论证'], word_budget: 400, evidence_slots: [], citation_slots: [] },
          ],
        },
      },
      AI,
    );

    const introV1 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's0_intro',
        skip_gate_reason: '测试直达分节稿',
        content_md: '这一转向不能仅由总统更替加以解释，落地仍取决于跨部门权限衔接。',
        content_json: { heading: '引言' },
      },
      AI,
    );
    expect(introV1.depth_retention).toBeNull();

    const mechV1 = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's1_mech',
        skip_gate_reason: '测试直达分节稿',
        content_md: '跨部门权限衔接通过筛选机制塑造政策产出。',
        content_json: { heading: '机制' },
      },
      AI,
    );

    await expect(
      saveProjectArtifact(
        db,
        {
          project_id: project.id,
          kind: 'section_draft',
          section_key: 's0_intro',
          skip_gate_reason: '测试直达分节稿',
          base_artifact_id: mechV1.artifact.id,
          content_md: '这一转向不能仅由总统更替加以解释，落地仍取决于跨部门权限衔接。机制并未被压扁。',
          content_json: { heading: '引言' },
        },
        AI,
      ),
    ).rejects.toThrow(/同一章节/);
  });
});
