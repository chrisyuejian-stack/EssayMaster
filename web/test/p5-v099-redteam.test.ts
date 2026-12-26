import { describe, expect, it } from 'vitest';
import { detectSkeletonFactLeaks } from '../../src/domain/excerpt';
import {
  diffSubstantiveDepth,
  measureSyntacticAndCausalDensity,
  runDetector,
  splitSentences,
} from '../../src/domain/style-detectors';
import { isWepJournal, findJournalByName } from '../../src/db/journals';
import { createPaper, getPaper, replacePages } from '../../src/db/papers';
import { createWritingProject, saveProjectArtifact } from '../../src/db/projects';
import { diagnoseRelayManuscript } from '../../src/db/relay-diagnosis';
import { buildSectionArchitectureBlueprint } from '../../src/db/section-architecture';
import { saveStyleCardsBatch } from '../../src/db/style';
import {
  checkFirstDraftFrameworkLanding,
  proposeStyleRule,
  resolveStylePack,
  reviewStyleRule,
  styleMemoryDigest,
  suggestRewrites,
} from '../../src/db/style-memory';
import { fetchStyleCardsForWriting } from '../../src/db/writing';
import { buildDetectorSpecFromForm } from '../../web/src/pages/StyleRules';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'antigravity', model: 'gemini-3.1-pro' };

async function seedCard(
  db: D1Database,
  opts: {
    sha256: string;
    journalId: string;
    title: string;
    language: 'zh' | 'en';
    excerpt: string;
    skeleton: string;
    move: string;
    sectionType?: 'theory_framework' | 'literature_review';
  },
) {
  const pid = await createPaper(
    db,
    {
      sha256: opts.sha256,
      title: opts.title,
      authors: [{ name: '测试学者', affiliation: '某院' }],
      journal_id: opts.journalId,
      pub_year: 2025,
      file_size: 2048,
      page_count: 1,
      language: opts.language,
    },
    USER,
  );
  await replacePages(
    db,
    pid,
    [{ pdf_page: 1, printed_page: '1', body_text: `${opts.excerpt}${opts.excerpt}`, footnote_text: '', text_source: 'pdfjs', quality: 'ok' }],
    0,
    USER,
  );
  const paper = (await getPaper(db, pid))!;
  await saveStyleCardsBatch(
    db,
    paper,
    [
      {
        section_type: opts.sectionType ?? 'theory_framework',
        rhetorical_move: opts.move,
        original_excerpt: opts.excerpt,
        excerpt_pdf_page: 1,
        abstract_skeleton: opts.skeleton,
        connectors: ['不能仅由……加以解释'],
        usage_notes: 'redteam',
      },
    ],
    USER,
  );
  return pid;
}

describe('v0.9.10 红队回归：v0.9.6–v0.9.9 增量缺陷加固', () => {
  it('滑动窗口按去重命中计数，零宽正则不会死循环；窗口参数在改写 pattern 后仍可保留', () => {
    const spec = {
      type: 'regex' as const,
      pattern: '进一步|仍|逐渐',
      min_in_window: 2,
      window_chars: 80,
    };
    const clustered = runDetector(spec, '进一步推进之后仍待观察，逐渐显现出约束。');
    expect(clustered.hits.map((h) => h.match)).toEqual(['进一步', '仍', '逐渐']);
    expect(clustered.hits).toHaveLength(3);

    const sparse = runDetector(spec, '进一步推进改革。后文隔开很长一段论述之后才再次出现仍字，且中间没有其他命中词。');
    expect(sparse.hits.length).toBeLessThan(clustered.hits.length);

    expect(runDetector({ type: 'regex', pattern: 'a*' }, 'bbb').hits).toHaveLength(0);

    const kept = buildDetectorSpecFromForm({
      mode: 'regex',
      statement: '少用进一步等弱化限定',
      kind: 'avoid',
      keywordsText: '',
      builtinId: 'cliche_phrases',
      regexPattern: '进一步|仍|逐渐',
      detectorLabel: '',
      minInWindow: 3,
      windowChars: 220,
      initialDetector: { type: 'regex', pattern: '进一步|仍', min_in_window: 3, window_chars: 220 },
    });
    expect(kept.ok && kept.spec).toMatchObject({ type: 'regex', pattern: '进一步|仍|逐渐', min_in_window: 3, window_chars: 220 });
  });

  it('quoted_abstract_and_vague 检出咨询腔伪概念，同时豁免国关专名与型号', () => {
    const spec = { type: 'builtin' as const, id: 'quoted_abstract_and_vague' as const };
    expect(runDetector(spec, '形成了“全方位赋能”的战略格局。').hits.map((h) => h.match)).toEqual(['“全方位赋能”']);
    expect(runDetector(spec, '实现了“闭环跃升”机制。').hits.map((h) => h.match)).toEqual(['“闭环跃升”']);
    expect(runDetector(spec, '形成了“全方位赋能”战略格局。').hits.map((h) => h.match)).toEqual(['“全方位赋能”']);
    expect(runDetector(spec, '推进“闭环跃升”战略。').hits.map((h) => h.match)).toEqual(['“闭环跃升”']);
    expect(runDetector(spec, '打造“全方位赋能”计划。').hits.map((h) => h.match)).toEqual(['“全方位赋能”']);
    for (const text of [
      '依托“北溪-2”管道输送天然气。',
      '部署“星链”（Starlink）低轨星座。',
      '曝光“棱镜”计划。',
      '“五眼联盟”共享情报。',
      '推进“北斗”系统建设。',
      '美国试图通过“新门罗主义”构建的“美洲堡垒”战略遭遇结构性冲击。',
    ]) {
      expect(runDetector(spec, text).hits, text).toHaveLength(0);
    }
  });

  it('detectSkeletonFactLeaks 不再把一战子串和前后/随后误判为人名，真实历史事件与学者仍拦截', () => {
    expect(detectSkeletonFactLeaks('这一战略调整通过[机制]塑造[结果]。')).toEqual([]);
    expect(detectSkeletonFactLeaks('统一战线内部的[行为体]调整[政策]。')).toEqual([]);
    expect(detectSkeletonFactLeaks('同一战场上的[行为体]调整[部署]。')).toEqual([]);
    expect(detectSkeletonFactLeaks('后者虽强调[约束]，前者指出[缺口]。')).toEqual([]);
    expect(detectSkeletonFactLeaks('随后指出[机制]如何传导。')).toEqual([]);
    expect(detectSkeletonFactLeaks('学者认为[命题]仍待检验。')).toEqual([]);
    expect(detectSkeletonFactLeaks('参战各国随后指出[缺口]。')).toEqual([]);
    expect(detectSkeletonFactLeaks('研究已经指出[机制]。')).toEqual([]);
    expect(detectSkeletonFactLeaks('各方已经强调[约束]。')).toEqual([]);
    expect(detectSkeletonFactLeaks('双方再次指出[问题]。')).toEqual([]);
    expect(detectSkeletonFactLeaks('学界进一步指出[缺口]。')).toEqual([]);
    expect(detectSkeletonFactLeaks('一战结束后[体系]重组。').join('')).toMatch(/一战/);
    expect(detectSkeletonFactLeaks('基辛格认为[行为体]应当[行动]。').join('')).toMatch(/基辛格/);
    expect(detectSkeletonFactLeaks('基辛格已经认为[行为体]应当[行动]。').join('')).toMatch(/基辛格/);
  });

  it('英文句点与法案缩写不触发句法碎化；地道因果改写不被误判 causal_flattened', () => {
    const legal =
      '依据 U.S.C. § 50901 与 et al. 的讨论，Vol. 43, No. 3 所载研究显示 3.14% 的样本符合 [[E1, E2]] 所引条件，且识别边界仍然成立。';
    expect(splitSentences(legal)).toHaveLength(1);
    expect(measureSyntacticAndCausalDensity(legal).short_fragment_ratio).toBe(0);

    const before =
      '之所以出现能力分化，是因为预算优先配置从而导致民用项目被挤出。在外部禁运约束下，主管部门通过进口替代实现有限替代。';
    const afterElegant =
      '能力分化的根源在于预算优先配置，民用项目受财政掣肘而被挤出。外部禁运之下，主管部门依托进口替代完成有限替代，并为后续复苏奠定产业基础。';
    const elegant = diffSubstantiveDepth(before, afterElegant);
    expect(elegant.causal_flattened).toBe(false);
    expect(elegant.preserved).toBe(true);

    const atomized = diffSubstantiveDepth(
      before,
      '出现了能力分化。预算给了重点项目。民用项目被挤出。外部实施了禁运。主管部门推动进口替代。替代效果仍然有限。',
    );
    expect(atomized.causal_flattened).toBe(true);
    expect(atomized.syntactic_atomization).toBe(true);
  });

  it('relay 诊断不把带句号的“一、”短句、引用块或代码围栏误切成章节，合法引号/证据收尾不报未完成标点', async () => {
    const db = new MemoryD1().asD1();
    const md = `引言先交代问题背景与研究切口，随后展开既有解释的边界条件与本文追问。

一、先看产业政治约束。
这一判断需要后文机制追踪加以检验，并保留国内产业政治的条件限定。

二、理论分析框架
盟友对出口管制的差异化配合不能仅由同盟威慑服从论加以解释，其制度锁定程度取决于替代市场转换成本。

> 一、这是引用块中的列举，不应被切成新章节。

\`\`\`
# 这是代码块中的伪标题
\`\`\`
上述代码块仅作排版示例，并不改变本节机制判断。

三、结语
核心命题已经闭合，战略限度也已交代完毕。”`;
    const report = await diagnoseRelayManuscript(db, { raw_markdown: md, journal: '外交评论' });
    expect(report.sections.map((s) => s.heading)).toEqual(['引言', '二、理论分析框架', '三、结语']);
    expect(report.sections[0]?.paragraph_count).toBeGreaterThanOrEqual(1);
    const punctGaps = report.coherence_and_transition_gaps.filter(
      (g) => g.kind === 'unfinished_tail' && g.detail.includes('非完整句结尾'),
    );
    expect(punctGaps).toHaveLength(0);

    await expect(diagnoseRelayManuscript(db, { project_id: 'missing-project' })).rejects.toMatchObject({ code: 'not_found' });
    const fa = (await findJournalByName(db, '外交评论'))!;
    const empty = await createWritingProject(db, { direction: '空项目接力诊断边界', target_journal_ids: [fa.id] }, USER);
    await expect(diagnoseRelayManuscript(db, { project_id: empty.project.id })).rejects.toMatchObject({ code: 'empty_manuscript' });
  });

  it('WEP 识别兼容书名号与英文刊名；suggestRewrites 对英文刊默认跟随期刊语言；LIMIT 池不再饿死边界修辞卡', async () => {
    expect(isWepJournal({ name_zh: '《世界经济与政治》' })).toBe(true);
    expect(isWepJournal({ name_en: 'World Economics and Politics' })).toBe(true);
    expect(isWepJournal({ id: 'jn_zh_002', name_zh: '外交评论' })).toBe(false);

    const db = new MemoryD1().asD1();
    const wepArch = await buildSectionArchitectureBlueprint(db, {
      journal_name: '《世界经济与政治》',
      section_type: 'theory_framework',
    });
    expect(wepArch.target_journal).toBe('世界经济与政治');

    const wepRw = await suggestRewrites(db, {
      text: '在外部封锁条件下，该国出现能力分化，这一现象不能仅由短期财政波动解释。',
      journal: 'World Economics and Politics',
      section_type: 'theory_framework',
    });
    expect(wepRw.style_priority_policy.primary_benchmark).toContain('主投《世界经济与政治》');

    const isec = (await findJournalByName(db, 'International Security'))!;
    await seedCard(db, {
      sha256: 'a'.repeat(64),
      journalId: isec.id,
      title: 'Alliance credibility and conversion costs',
      language: 'en',
      excerpt: 'Alliance credibility depends on domestic conversion costs rather than rhetorical commitment alone.',
      skeleton: '[alliance credibility] depends on [conversion costs] rather than [rhetorical commitment].',
      move: '概念界定与操作化',
    });
    const enDefault = await suggestRewrites(db, {
      text: 'Alliance credibility depends on domestic conversion costs and exemption bargaining under sanctions.',
      journal: 'International Security',
      section_type: 'theory_framework',
    });
    expect(enDefault.journal_paths.length).toBeGreaterThan(0);

    const dip = (await findJournalByName(db, '外交评论'))!;
    for (let i = 0; i < 90; i++) {
      await seedCard(db, {
        sha256: (i + 1).toString(16).padStart(64, 'b'),
        journalId: dip.id,
        title: `填充论文${i}`,
        language: 'zh',
        excerpt: `填充卡片第${i}条讨论制度约束如何经由国内政治过程塑造对外政策选择并保留识别边界。`,
        skeleton: `[填充${i}] 经由 [过程] 塑造 [结果]。`,
        move: i % 2 === 0 ? '概念界定与操作化' : '微观因果链条递进',
      });
    }
    const oldPid = await seedCard(db, {
      sha256: 'c'.repeat(64),
      journalId: dip.id,
      title: '排他边界旧卡论文',
      language: 'zh',
      excerpt: '这一结果不能仅由短期财政波动加以解释，其效力仍取决于跨部门权限衔接是否闭合。',
      skeleton: '[结果] 不能仅由 [竞争性解释] 加以解释，其效力取决于 [边界条件]。',
      move: '竞争性解释排他',
    });
    await db.prepare(`UPDATE style_cards SET updated_at = '2018-01-01T00:00:00.000Z' WHERE paper_id = ?`).bind(oldPid).run();
    const pooled = await suggestRewrites(db, {
      text: '这一分化不能仅由短期财政波动加以解释，其效力仍取决于跨部门权限衔接是否闭合。',
      journal: '外交评论',
      section_type: 'theory_framework',
    });
    expect(pooled.journal_paths.some((p) => p.rhetorical_move === '竞争性解释排他')).toBe(true);

    const jss = (await findJournalByName(db, '国际安全研究'))!;
    const causalPid = await seedCard(db, {
      sha256: 'e'.repeat(64),
      journalId: jss.id,
      title: '旧因果修辞卡论文',
      language: 'zh',
      excerpt: '受制于供应链封锁与跨部门协调壁垒，主管部门唯有通过预算倾斜方能维持威慑底线，进而引发常规项目收缩。',
      skeleton: '受制于 [封锁] 与 [壁垒]，[主管部门] 唯有通过 [预算倾斜] 方能维持 [底线]，进而引发 [收缩]。',
      move: '过程追踪证据锚定',
    });
    await db.prepare(`UPDATE style_cards SET updated_at = '2018-01-01T00:00:00.000Z' WHERE paper_id = ?`).bind(causalPid).run();
    const noCue = await suggestRewrites(db, {
      text: '在外部封锁条件下，该国通过预算优先配置维持战略侦察能力，并由此塑造常规科研项目的阶段性收缩。',
      journal: '外交评论',
      section_type: 'theory_framework',
    });
    expect(noCue.journal_paths.some((p) => p.rhetorical_move === '过程追踪证据锚定')).toBe(true);
  });

  it('空库仅有《世界经济与政治》样本时，主投其他刊仍可末位回退并附 register_caution', async () => {
    const db = new MemoryD1().asD1();
    const wep = (await findJournalByName(db, '世界经济与政治'))!;
    await seedCard(db, {
      sha256: 'd'.repeat(64),
      journalId: wep.id,
      title: '体系层次观念互动的形式化推演',
      language: 'zh',
      excerpt: '既有解释虽触及体系结构压力与国内政治因素，却未能廓清单元层次认知变量如何经由具体的传导机制塑造国家的战略选择。',
      skeleton: '既有解释虽触及 [体系压力]，却未能廓清 [认知变量] 如何经由 [传导机制] 塑造 [战略选择]。',
      move: '肯定前人并指明机制黑箱',
      sectionType: 'literature_review',
    });
    const cards = await fetchStyleCardsForWriting(db, {
      journal: '外交评论',
      section_type: 'literature_review',
      limit: 5,
    });
    expect(cards.cards.length).toBeGreaterThan(0);
    expect(cards.cards[0]?.register_caution).toContain('《世界经济与政治》');
  });

  it('40 条上限下 Jasmine 固化规则不被期刊档案挤出；无论证框架时首稿落地安全退化', async () => {
    const db = new MemoryD1().asD1();
    for (let i = 1; i <= 40; i++) {
      await proposeStyleRule(db, USER, {
        statement: `期刊档案规则第 ${i} 条：围绕具体行为体展开因果论证而不堆砌空泛套话_${i}`,
        rule_kind: 'avoid',
        scope_level: 'journal_section',
        journal_id: 'jn_zh_006',
        section_type: 'theory_framework',
        detector: null,
        origin: 'journal_profile',
        activate: true,
      });
    }
    const userRule = await proposeStyleRule(db, USER, {
      statement: 'Jasmine 固化习惯：引言不要用首先其次串联论证层次而改用实质命题衔接',
      rule_kind: 'avoid',
      scope_level: 'global',
      detector: null,
      origin: 'user_correction',
      activate: true,
    });
    await db.prepare('UPDATE style_rules SET suppression_level = 2, firm_never_count = 3 WHERE id = ?').bind(userRule.rule.id).run();
    const pack = await resolveStylePack(db, { journal_id: 'jn_zh_006', section_type: 'theory_framework', language: 'zh' });
    expect(pack.rules.some((r) => r.id === userRule.rule.id)).toBe(true);
    const digest = await styleMemoryDigest(db);
    expect(digest.active_rules.some((r) => r.id === userRule.rule.id)).toBe(true);

    const project = await createWritingProject(db, { direction: '无框架半成品导入', target_journal_ids: ['jn_zh_001'] }, USER);
    const landing = await checkFirstDraftFrameworkLanding(
      db,
      project.project.id,
      '这是一段没有题卡也没有论证框架的半成品正文，讨论能力分化与进口替代。',
      { section_key: 's1' },
    );
    expect(landing.has_framework_spec).toBe(false);
    expect(landing.landed).toBe(true);
    expect(landing.silent_advisories).toEqual([]);

    const saved = await saveProjectArtifact(
      db,
      {
        project_id: project.project.id,
        kind: 'section_draft',
        section_key: 's1',
        skip_gate_reason: '红队回归：跳过门禁导入半成品',
        content_md: '这是一段没有题卡也没有论证框架的半成品正文，讨论能力分化与进口替代。',
        content_json: { heading: '引言' },
      },
      AI,
    );
    expect(saved.framework_landing?.has_framework_spec).toBe(false);
    expect(saved.artifact.warnings.every((w) => !String(w).includes('blocker'))).toBe(true);
  });

  it('仅修改规则表述且不改检测器时，reviewStyleRule 保留已存窗口参数', async () => {
    const db = new MemoryD1().asD1();
    const created = await proposeStyleRule(db, USER, {
      statement: '正文密集使用进一步、仍、逐渐等弱化限定时需要复核',
      rule_kind: 'avoid',
      scope_level: 'language',
      language: 'zh',
      detector: { type: 'regex', pattern: '进一步|仍|逐渐', min_in_window: 3, window_chars: 220 },
      origin: 'user_correction',
      activate: true,
    });
    const updated = await reviewStyleRule(db, USER, {
      rule_id: created.rule.id,
      action: 'update',
      patch: { statement: '正文密集使用进一步、仍、逐渐等弱化限定时需要复核其论证功能' },
    });
    expect(updated.rule.detector).toMatchObject({ type: 'regex', pattern: '进一步|仍|逐渐', min_in_window: 3, window_chars: 220 });

    const cleared = buildDetectorSpecFromForm({
      mode: 'regex',
      statement: created.rule.statement,
      kind: 'avoid',
      keywordsText: '',
      builtinId: 'cliche_phrases',
      regexPattern: '进一步|仍|逐渐',
      detectorLabel: '',
      minInWindow: null,
      windowChars: null,
      initialDetector: { type: 'regex', pattern: '进一步|仍|逐渐', min_in_window: 3, window_chars: 220 },
    });
    expect(cleared.ok && cleared.spec).toEqual({ type: 'regex', pattern: '进一步|仍|逐渐' });

    const keptOnStatementOnly = buildDetectorSpecFromForm({
      mode: 'regex',
      statement: '只改表述不改窗口',
      kind: 'avoid',
      keywordsText: '',
      builtinId: 'cliche_phrases',
      regexPattern: '进一步|仍|逐渐',
      detectorLabel: '',
      initialDetector: { type: 'regex', pattern: '进一步|仍|逐渐', min_in_window: 3, window_chars: 220 },
    });
    expect(keptOnStatementOnly.ok && keptOnStatementOnly.spec).toMatchObject({ min_in_window: 3, window_chars: 220 });
  });
});
