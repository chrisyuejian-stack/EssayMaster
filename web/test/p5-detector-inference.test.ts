import { describe, expect, it } from 'vitest';
import { findJournalByName } from '../../src/db/journals';
import { createPaper, getPaper, replacePages } from '../../src/db/papers';
import { saveStyleCardsBatch } from '../../src/db/style';
import {
  getStyleConflictCases,
  proposeStyleRule,
  resolveStylePack,
  reviewStyleRule,
} from '../../src/db/style-memory';
import {
  compileKeywordsToRegexDetector,
  inferDetectorFromStatement,
  runDetector,
} from '../../src/domain/style-detectors';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };

describe('P5.2 行文检测器扩展、零正则词表编译与自然语言自动推断', () => {
  it('capital_metonymy 精准捕获首都借代国家并排除大学、条约、峰会与纯地理方位', () => {
    const spec = { type: 'builtin' as const, id: 'capital_metonymy' as const };
    const positive =
      '西方制裁迫使莫斯科重估航天电子元器件供应链。华盛顿在规划低轨星座时强化军商协同；在华盛顿看来，商业星座已成为威慑体系的延伸，而布鲁塞尔对此保持审慎。';
    const posRes = runDetector(spec, positive);
    expect(posRes.hits.map((h) => h.match)).toEqual(['莫斯科', '华盛顿', '华盛顿', '布鲁塞尔']);

    const negative =
      '《莫斯科条约》限定了战略核弹头上限。莫斯科国立大学与位于莫斯科的航天研究所发布了报告；《华盛顿邮报》报道了布鲁塞尔峰会及驻华盛顿大使馆的声明。代表团自莫斯科飞抵北京出席论坛。北京：世界知识出版社，2015年版。';
    const negRes = runDetector(spec, negative);
    expect(negRes.hits).toHaveLength(0);
  });

  it('quoted_abstract_and_vague 精准捕获双引号抽象/比喻词与“相关……”含混指代，排除外文术语对照与专名型号', () => {
    const spec = { type: 'builtin' as const, id: 'quoted_abstract_and_vague' as const };
    const positive =
      '相关部门已出台相关政策并协调相关国家推进合作。俄方依托财政“内循环”与政策“减震器”维持“能力分化”下的“战略自主”。';
    const posRes = runDetector(spec, positive);
    const matches = posRes.hits.map((h) => h.match);
    expect(matches).toContain('相关部门');
    expect(matches).toContain('相关政策');
    expect(matches).toContain('相关国家');
    expect(matches).toContain('“内循环”');
    expect(matches).toContain('“减震器”');
    expect(matches).toContain('“能力分化”');
    expect(matches).toContain('“战略自主”');

    const negative =
      '各利益相关方对轨道频谱分配密切相关。俄政府批准“太空”国家项目，推进“黎明”星座、“联盟”号飞船与“安加拉”火箭研发。俄代表指责西方利用“准民用基础设施”（квазигражданская инфраструктура）介入冲突，本文将这一路径界定为“国家统合型替代”。';
    const negRes = runDetector(spec, negative);
    expect(negRes.hits).toHaveLength(0);
  });

  it('compileKeywordsToRegexDetector 支持普通禁用词表与带“……”占位的模板句式编译', () => {
    const lexSpec = compileKeywordsToRegexDetector('张力、底盘、基本盘', '复核比喻术语');
    expect(lexSpec).not.toBeNull();
    expect(
      runDetector(lexSpec!, '战略雄心与工业能力之间的张力动摇了制造业底盘与出口基本盘。').hits.map((h) => h.match),
    ).toEqual(['张力', '底盘', '基本盘']);

    const tplSpec = compileKeywordsToRegexDetector(
      '不在于……而在于……、不是……而是……、向……延伸',
      '复核禁用模板句式',
    );
    expect(tplSpec).not.toBeNull();
    const tplHits = runDetector(
      tplSpec!,
      '问题不在于战略目标的宣示而在于工业配套能力。大国博弈向低轨空间延伸。',
    ).hits;
    expect(tplHits).toHaveLength(2);

    expect(compileKeywordsToRegexDetector('的')).toBeNull();
    const multiWithSingleChar = compileKeywordsToRegexDetector('进一步、仍、逐渐、尚未');
    expect(multiWithSingleChar).not.toBeNull();
    expect(runDetector(multiWithSingleChar!, '该计划仍尚未落地，且分歧进一步扩大。').hits.length).toBeGreaterThanOrEqual(3);
  });

  it('inferDetectorFromStatement 自动识别词句/借代/标点规则，且对高阶语义/方法论原则返回 null 不误报', () => {
    expect(
      inferDetectorFromStatement('中文国际关系论文不用首都代指国家；根据实际行为主体使用国家、政府、部门或官员的准确名称。', 'lexicon'),
    ).toEqual({ type: 'builtin', id: 'capital_metonymy' });

    expect(
      inferDetectorFromStatement(
        '中文国际关系论文尽量少用带双引号的抽象名词或短语，少用相关……等含混指代；写出明确对象，必要理论概念才作界定性标示。',
        'avoid',
      ),
    ).toEqual({ type: 'builtin', id: 'quoted_abstract_and_vague' });

    const metaphorDet = inferDetectorFromStatement(
      '中文国际关系论文尽可能不用张力、底盘、基本盘等用户指出的比喻或术语；明确写出所指关系或条件，避免以形象化标签替代解释。',
      'lexicon',
    );
    expect(metaphorDet?.type).toBe('regex');
    expect(runDetector(metaphorDet!, '两者存在明显张力并冲击战略底盘。').hits).toHaveLength(2);

    const templateDet = inferDetectorFromStatement(
      '中文国际关系论文作者正文不用不在于……而在于……、不是……而是……、向……延伸等模板句式；改以直接命题或具体推理表达，保留原有学理内容。',
      'avoid',
    );
    expect(templateDet?.type).toBe('regex');
    expect(runDetector(templateDet!, '焦点不在于口号而在于资源投送，竞争向太空延伸。').hits).toHaveLength(2);

    const hedgeDet = inferDetectorFromStatement(
      '中文国际关系论文不高频密集使用进一步、仍、逐渐、尚未、然而、取决于、有助于、与此同时、在一定程度、在很大程度上等修饰或连接表达；依靠具体判断和实质逻辑推进。',
      'avoid',
    );
    expect(hedgeDet?.type).toBe('regex');
    expect(runDetector(hedgeDet!, '然而，这一举措在很大程度上仍取决于后续投入。').hits.length).toBeGreaterThanOrEqual(3);

    // 高阶语义/方法论原则：不应强绑机械字面检测器
    expect(
      inferDetectorFromStatement(
        '单句围绕一个核心判断组织学术复句，保持中介机制和论证密度，避免塞入互不隶属的多层并列判断，也不把严谨论述切成浅白碎句',
        'structure',
      ),
    ).toBeNull();
    expect(
      inferDetectorFromStatement(
        '中文国际关系论文以中国学者立场提出问题并分析中国利益和应对，写作风格与范式以用户论文库为依据；保持事实和引证准确，政策建议由论证推出。',
        'prefer',
      ),
    ).toBeNull();
    expect(
      inferDetectorFromStatement(
        '中文国际关系论文按国际政治解释需要选择技术信息，仅说明影响政策和战略判断的关键条件；不以过多工程技术细节替代国际关系论证。',
        'structure',
      ),
    ).toBeNull();
    expect(
      inferDetectorFromStatement(
        '中文国际关系论文以充分机制解释和自然严密的段落衔接体现学术深度；需要时用国际权威学者原著或学术论文支持概念与推理，并核对出处，不作装饰性理论引用。',
        'prefer',
      ),
    ).toBeNull();
  });

  it('proposeStyleRule / reviewStyleRule 支持自动推断检测器、清晰高阶规范评估文案及超过 8 条规则注入', async () => {
    const db = new MemoryD1() as unknown as D1Database;
    const mir = (await findJournalByName(db, '现代国际关系'))!;
    const paperId = await createPaper(
      db,
      {
        sha256: 'e'.repeat(64),
        title: '大国太空博弈测试文献',
        authors: [{ name: '测试作者', affiliation: '某院所' }],
        journal_id: mir.id,
        pub_year: 2025,
        file_size: 1024,
        page_count: 1,
        language: 'zh',
      },
      USER,
    );
    const pageBody = '面对低轨星座竞争，华盛顿加快调整采购机制，相关部门也围绕“战略自主”出台了相关政策。';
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
          abstract_skeleton: '面对 [外部竞争]，[主权政府] 加快调整 [政策机制]，[主管机构] 也围绕 [战略目标] 出台了 [配套措施]。',
          connectors: ['面对……加快调整……', '围绕……出台了……'],
          usage_notes: '案例追踪句',
        },
      ],
      USER,
    );
    expect(savedCards.saved_count).toBe(1);

    // 1. 未传 detector 时自动推断 capital_metonymy 并扫描库内文法卡
    const autoCreated = await proposeStyleRule(db, USER, {
      statement: '中文国际关系论文不用首都代指国家；根据实际行为主体使用国家、政府、部门或官员的准确名称。',
      rule_kind: 'lexicon',
      scope_level: 'language',
      language: 'zh',
      origin: 'user_correction',
      activate_immediately: true,
    });
    expect(autoCreated.rule.has_detector).toBe(true);
    expect(autoCreated.rule.detector).toMatchObject({ type: 'builtin', id: 'capital_metonymy' });
    expect(autoCreated.corpus_evidence.triggered_cards).toBe(1);
    expect(autoCreated.conflict_cases).toHaveLength(1);

    // 2. 显式传 detector: null（高阶语义规范）保留无检测器状态，但给出清晰说明且绝不出现“该规则无检测器”
    const highLevel = await proposeStyleRule(db, USER, {
      statement: '中文国际关系论文按国际政治解释需要选择技术信息，仅说明影响政策和战略判断的关键条件；不以过多工程技术细节替代国际关系论证。',
      rule_kind: 'structure',
      scope_level: 'language',
      language: 'zh',
      detector: null,
      origin: 'user_correction',
      activate_immediately: true,
    });
    expect(highLevel.rule.has_detector).toBe(false);
    expect(highLevel.corpus_evidence.assessment).toContain('高阶语义/结构规范');
    expect(highLevel.corpus_evidence.assessment).not.toContain('该规则无检测器');
    const highConflicts = await getStyleConflictCases(db, highLevel.rule.id);
    expect(highConflicts.note).toContain('高阶语义/结构规范');
    expect(highConflicts.note).not.toContain('该规则无检测器');

    // 3. 历史无检测器规则可通过 reviewStyleRule(action="update") 补绑检测器并修正 rule_kind，立即重算卡片张力
    const legacyNoDet = await proposeStyleRule(db, USER, {
      statement: '中文国际关系论文尽量少用带双引号的抽象名词或短语，少用相关……等含混指代；写出明确对象。',
      rule_kind: 'prefer',
      scope_level: 'language',
      language: 'zh',
      detector: null,
      origin: 'user_correction',
      activate_immediately: true,
    });
    expect(legacyNoDet.rule.has_detector).toBe(false);

    const patched = await reviewStyleRule(db, USER, {
      rule_id: legacyNoDet.rule.id,
      action: 'update',
      note: '补绑双引号抽象词与含混指代检测器',
      patch: {
        rule_kind: 'avoid',
        detector: { type: 'builtin', id: 'quoted_abstract_and_vague' },
      },
    });
    expect(patched.rule.has_detector).toBe(true);
    expect(patched.rule.rule_kind).toBe('avoid');
    expect(patched.rule.corpus_evidence.triggered_cards).toBe(1);

    // 4. 当生效规则超过 8 条时，默认 resolveStylePack 全部注入不截断前 8 条之外的规则
    for (let i = 0; i < 10; i++) {
      await proposeStyleRule(db, USER, {
        statement: `测试额外行文规范第 ${i + 1} 条：围绕具体行为体展开因果论证而不堆砌空泛套话`,
        rule_kind: 'avoid',
        scope_level: 'language',
        language: 'zh',
        detector: null,
        origin: 'user_correction',
        activate_immediately: true,
      });
    }
    const pack = await resolveStylePack(db, { journal_id: mir.id, section_type: 'case_tracing', language: 'zh' });
    expect(pack.rules.length).toBeGreaterThan(12);
  });
});
