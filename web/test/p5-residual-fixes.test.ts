import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { addEvidence } from '../../src/db/evidence';
import { findJournalByName } from '../../src/db/journals';
import { createPaper, getPaper, replacePages } from '../../src/db/papers';
import {
  createWritingProject,
  getEffectiveArtifact,
  reviewProjectArtifact,
  saveProjectArtifact,
  saveUserSectionRevision,
} from '../../src/db/projects';
import { saveStyleCardsBatch } from '../../src/db/style';
import {
  curateStyleExemplar,
  listStyleExemplars,
  resolveStylePack,
  styleExemplarForMcpRevision,
  styleExemplarWithoutRawText,
} from '../../src/db/style-memory';
import { detectSkeletonFactLeaks } from '../../src/domain/excerpt';
import { parseDetector, runDetector, validateRegexDetector } from '../../src/domain/style-detectors';
import { validateRelayedUserConfirmation } from '../../src/domain/user-confirmation';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'antigravity', model: 'gemini-3.1-pro' };
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');

const INTRO_PAGE =
  '近年来，大国围绕外空规则的竞争明显加剧，美欧在轨道资源分配上的分歧逐渐公开化。本文将从制度供给、议程设置与联盟协调三个层面考察这一过程，并说明其对全球外空治理的含义。由此引出的问题是，规则竞争为何在近期迅速升温。';
const CARD_A_EXCERPT = '本文将从制度供给、议程设置与联盟协调三个层面考察这一过程，并说明其对全球外空治理的含义。';

async function seed(db: D1Database) {
  const mir = (await findJournalByName(db, '现代国际关系'))!;
  const paperId = await createPaper(
    db,
    {
      sha256: 'b'.repeat(64),
      title: '外空规则竞争与大国政策选择',
      authors: [{ name: '李雷', affiliation: '某研究院' }],
      journal_id: mir.id,
      pub_year: 2025,
      issue: '6',
      page_start: '12',
      page_end: '30',
      printed_page_offset: 11,
      file_size: 2048,
      page_count: 1,
      keywords: ['外空治理'],
      language: 'zh',
    },
    USER,
  );
  await replacePages(db, paperId, [{ pdf_page: 1, printed_page: '12', body_text: INTRO_PAGE, footnote_text: '', text_source: 'pdfjs', quality: 'ok' }], 11, USER);
  const paper = (await getPaper(db, paperId))!;
  await saveStyleCardsBatch(
    db,
    paper,
    [
      {
        section_type: 'introduction',
        rhetorical_move: '肯定前人并指明机制黑箱',
        original_excerpt: CARD_A_EXCERPT,
        excerpt_pdf_page: 1,
        abstract_skeleton: '本文将从 [维度甲]、[维度乙] 与 [维度丙] 三个层面考察 [核心过程]，并说明其对 [治理领域] 的含义。',
        connectors: ['从……三个层面考察……'],
        usage_notes: '引言交代分析框架',
      },
    ],
    USER,
  );
  const { project, brief } = await createWritingProject(db, { direction: '美国太空人工智能政策', target_journal_ids: [mir.id] }, AI);
  await reviewProjectArtifact(db, brief.id, { decision: 'approve', note: '方向确认' }, AI);
  await saveProjectArtifact(
    db,
    {
      project_id: project.id,
      kind: 'outline',
      skip_gate_reason: '测试直达结构阶段',
      content_md: '# 论文结构\n\n引言\n一、机制\n二、结论',
      content_json: {
        target_journal: '现代国际关系',
        total_word_budget: 1500,
        sections: [
          { section_key: 's0_intro', heading: '引言', section_type: 'introduction', purpose: '提出问题', moves: ['推进论证'], word_budget: 600, evidence_slots: [], citation_slots: [] },
          { section_key: 's1_mech', heading: '一、机制', section_type: 'theory_framework', purpose: '机制', moves: ['推进论证'], word_budget: 500, evidence_slots: [], citation_slots: [] },
          { section_key: 's2_conc', heading: '二、结论', section_type: 'conclusion', purpose: '总结', moves: ['推进论证'], word_budget: 400, evidence_slots: [], citation_slots: [] },
        ],
      },
    },
    AI,
  );
  const outline = (await getEffectiveArtifact(db, project.id, 'outline'))!;
  await reviewProjectArtifact(db, outline.id, { decision: 'approve', note: '结构认可' }, AI);
  await addEvidence(db, project.id, { kind: 'library_paraphrase', section_key: 's0_intro', paper_id: paperId, pdf_page: 1, claim_or_summary: '外空规则竞争近期升温' }, AI);
  const draft = await saveProjectArtifact(
    db,
    {
      project_id: project.id,
      kind: 'section_draft',
      section_key: 's0_intro',
      content_md: '外空规则竞争近期明显升温 [[E1]]。本文将从制度供给层面考察这一过程。',
      content_json: { heading: '引言' },
    },
    AI,
  );
  return { mir, project, draft };
}

describe('P5 残余加固：v0.9.2', () => {
  it('SERVER_VERSION >= 0.9.2，且 63 个 MCP 工具名与 record_user_revision 参数保持兼容', () => {
    const src = readFileSync(join(ROOT, 'src/mcp/server.ts'), 'utf8');
    expect(src).toMatch(/export const SERVER_VERSION = '0\.9\.(?:[2-9]|[1-9]\d)'/);
    expect(src).toContain("user_confirmation: z.string().trim().max(2000).optional()");
    expect(src).toContain('confirmation_source: \'client_relayed\'');
    const names = [...src.matchAll(/server\.registerTool\(\s*'([^']+)'/g)].map((m) => m[1]);
    expect(names).toHaveLength(64);
    expect(names).toContain('record_user_revision');
    expect(names).toContain('curate_style_exemplar');
    expect(names).toContain('diagnose_relay_manuscript');
  });

  it('骨架泄漏检测拦截非常见人名，同时放过普通句法骨架与英文功能词', async () => {
    expect(detectSkeletonFactLeaks('[行为体]在[特定时期]调整[政策工具]。')).toEqual([]);
    expect(detectSkeletonFactLeaks('本文将从[维度]展开论述。')).toEqual([]);
    expect(detectSkeletonFactLeaks('既有研究指出[机制缺口]。')).toEqual([]);
    expect(detectSkeletonFactLeaks('本文认为[核心命题]。')).toEqual([]);
    expect(detectSkeletonFactLeaks('现实主义认为[结构压力]决定[行为]。')).toEqual([]);
    expect(detectSkeletonFactLeaks('However, [actor] still [verb].')).toEqual([]);
    expect(detectSkeletonFactLeaks('Although [condition], [actor] [verb].')).toEqual([]);
    expect(detectSkeletonFactLeaks('This [mechanism] shapes [outcome].')).toEqual([]);

    const ordinaryEnglish = [
      'International [institution] shapes [state] behavior.',
      'States pursue [goal] under [constraint].',
      'Power, interests, and [institution] interact.',
      'Security dilemma arises when [actor] [verb].',
      'Scholars argue that [claim].',
      'English School [approach] emphasizes [norm].',
      'Liberal [theory] expects [outcome].',
      'Constructivist [account] highlights [norm].',
      'Research shows [claim].',
      'Studies suggest [claim].',
      'Recent [study] finds [claim].',
      'For [actor], [outcome] depends on [factor].',
    ];
    for (const skeleton of ordinaryEnglish) expect(detectSkeletonFactLeaks(skeleton), skeleton).toEqual([]);

    const ordinaryChinese = [
      '有的学者认为[命题]。',
      '西方学者指出[缺口]。',
      '一些学者指出[缺口]。',
      '部分研究认为[命题]。',
      '其他学者强调[差异]。',
      '国内学者指出[问题]。',
      '国外研究认为[命题]。',
      '相关学者指出[缺口]。',
      '不少学者强调[重要性]。',
      '后来的研究指出[机制]。',
      '后来者指出[缺口]。',
      '在“安全”与“发展”的张力之间，[行为体]倾向于采取[模块化安排]。',
      '所谓“去风险”并非全面切断[双边联系]，而是通过[选择性调整]重塑结构。',
      '结构解释认为，[体系压力]决定了[国家行为]；比较分析指出，[国内联盟]同样发挥筛选作用。',
    ];
    for (const skeleton of ordinaryChinese) expect(detectSkeletonFactLeaks(skeleton), skeleton).toEqual([]);

    expect(detectSkeletonFactLeaks('基辛格认为[行为体]应当[行动]。').join('')).toMatch(/基辛格/);
    expect(detectSkeletonFactLeaks('Kissinger argued that [actor] should [act].').join('')).toMatch(/Kissinger/);
    expect(detectSkeletonFactLeaks('Waltz 与 Mearsheimer 的争论').join('')).toMatch(/Waltz|Mearsheimer/);
    expect(detectSkeletonFactLeaks('约翰·米尔斯海默强调[命题]。').join('')).toMatch(/米尔斯海默/);
    expect(detectSkeletonFactLeaks('「基辛格」路径').join('')).toMatch(/基辛格/);
    expect(detectSkeletonFactLeaks('摩根索教授的判断').join('')).toMatch(/摩根索/);
    expect(detectSkeletonFactLeaks('王毅表示[立场]。').join('')).toMatch(/王毅/);

    const db = new MemoryD1().asD1();
    await expect(
      curateStyleExemplar(db, USER, {
        before_text: '基辛格认为均势取决于联盟选择。',
        after_text: '均势取决于联盟选择而非口号。',
        before_skeleton: '基辛格认为[均势]取决于[联盟选择]。',
        after_skeleton: '[均势]取决于[联盟选择]。',
      }),
    ).rejects.toMatchObject({ code: 'skeleton_not_defactualized' });

    const ordinary = await curateStyleExemplar(db, USER, {
      before_text: '有的学者认为制度供给不足。',
      after_text: '制度供给不足源于议程设置失衡。',
      before_skeleton: '有的学者认为[命题]。',
      after_skeleton: 'Scholars argue that [claim].',
    });
    expect((ordinary.exemplar as { before_skeleton: string }).before_skeleton).toBe('有的学者认为[命题]。');
  });

  it('跨项目文风包跳过仍含人名的 gold 骨架', async () => {
    const db = new MemoryD1().asD1();
    const { project } = await seed(db);
    const other = await createWritingProject(db, { direction: '另一项目', target_journal_ids: [(await findJournalByName(db, '现代国际关系'))!.id] }, AI);
    await db
      .prepare(
        `INSERT INTO style_exemplars (id, project_id, section_type, before_text, after_text, before_skeleton, after_skeleton, author_of_after, status, created_at, updated_at)
         VALUES ('sx_name_leak', ?, 'introduction', 'Kissinger said NATO mattered.', 'Alliance choice mattered.', 'Kissinger argued [claim].', '[actor] argued [claim].', 'user', 'gold', '2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z')`,
      )
      .bind(other.project.id)
      .run();
    await db
      .prepare(
        `INSERT INTO style_exemplars (id, project_id, section_type, before_text, after_text, before_skeleton, after_skeleton, author_of_after, status, created_at, updated_at)
         VALUES ('sx_ordinary_gold', ?, 'introduction', 'Scholars argue that institutions matter.', 'Institutions shape state behavior.', 'Scholars argue that [claim].', 'International [institution] shapes [state] behavior.', 'user', 'gold', '2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z')`,
      )
      .bind(other.project.id)
      .run();
    const pack = await resolveStylePack(db, { section_type: 'introduction', language: 'zh', project_id: project.id });
    expect(pack.exemplars.find((e) => e.id === 'sx_name_leak')).toBeUndefined();
    const ordinary = pack.exemplars.find((e) => e.id === 'sx_ordinary_gold');
    expect(ordinary).toBeTruthy();
    expect(ordinary!.before).toContain('[claim]');
    expect(ordinary!.after).toContain('[institution]');
  });

  it('拒绝量词下的歧义分支回溯，同时保留常用安全正则与扫描上限', () => {
    for (const bad of ['(a|aa)+', '(a|aa)+$', '(a|aa)*', '(aa|a)+', '(a|a)+', '(foo|foobar)+', '([ab]|a)+', '(a|ab)+', '(a|aa){2,}', '((a|aa))+', '(?:a|aa)+', '(\\w|\\d)+']) {
      expect(validateRegexDetector(bad), bad).toMatch(/分支/);
      expect(parseDetector({ type: 'regex', pattern: bad })).toBeNull();
    }
    for (const good of [
      '本文将从.{0,12}层面',
      '元叙事铺垫',
      '具有重要的理论与现实意义',
      '(首先|其次|最后)',
      '(本文将|本文拟)',
      '(层面|维度|角度)',
      '(?:引言|导论)',
      '(美国|中国)',
      '(foo|bar)',
      'a|b',
      '(cat|car)+',
      '(a|b)+',
      '(首先|其次)+',
      '(本文将|本文拟|本研究)',
      '(本文将|本文拟|本研究)+',
      '(本文|本文将)',
      '(研究|既有研究)+',
      '(层面|维度|角度|方面)',
      '(机制|路径|过程)+',
      '(一方面|另一方面)',
      '(不仅|而且|并且)',
      '(虽然|但是|然而)',
      '本文(将|拟|旨在|试图)',
      '(本文将从|本研究从).{0,12}(层面|维度)',
      '值得注意的是|总而言之|综上所述',
      '(第一|第二|第三)',
      '(国内|国际)+',
      '(合作|竞争|冲突)',
      '(认为|指出|强调)+',
      '([一二三]|[四五六])+',
      '(state|states)',
      '(is|are|was|were)+',
    ]) {
      expect(validateRegexDetector(good), good).toBeNull();
    }
    // 前缀重叠再加量词仍按歧义分支拒绝；未加量词的同类写法保持可用
    expect(validateRegexDetector('(本文|本文将)+')).toMatch(/分支/);
    expect(validateRegexDetector('(state|states)+')).toMatch(/分支/);
    expect(validateRegexDetector('(a+)+$')).toMatch(/嵌套量词/);

    const t0 = Date.now();
    const blocked = runDetector({ type: 'regex', pattern: '(a|aa)+$' }, `${'a'.repeat(28)}X`);
    expect(blocked.hits).toHaveLength(0);
    expect(Date.now() - t0).toBeLessThan(200);

    const safe = runDetector({ type: 'regex', pattern: '(首先|其次|最后)' }, '首先提出问题，最后给出判断。');
    expect(safe.hits.length).toBeGreaterThan(0);

    const src = readFileSync(join(ROOT, 'src/domain/style-detectors.ts'), 'utf8');
    expect(src).toContain('MAX_DETECTOR_SCAN_CHARS = 80_000');
    expect(src).toContain('MAX_DETECTOR_HITS = 200');
  });

  it('MCP 转录确认拒绝占位符，并把确认绑定到改写；服务器仍不能证明原话来自本人', async () => {
    expect(validateRelayedUserConfirmation('').ok).toBe(false);
    expect(validateRelayedUserConfirmation('user_confirmation').ok).toBe(false);
    expect(validateRelayedUserConfirmation('TODO').ok).toBe(false);
    expect(validateRelayedUserConfirmation('……').ok).toBe(false);
    expect(validateRelayedUserConfirmation('就这样').ok).toBe(true);
    expect(validateRelayedUserConfirmation('认可').ok).toBe(true);
    expect(validateRelayedUserConfirmation('按这版登记，先不要认可').ok).toBe(true);

    const db = new MemoryD1().asD1();
    const { project } = await seed(db);
    await expect(
      saveUserSectionRevision(
        db,
        {
          project_id: project.id,
          section_key: 's0_intro',
          content_md: '外空规则竞争近期明显升温 [[E1]]。本文直接提出研究问题。',
          user_confirmation: 'placeholder',
          confirmation_source: 'client_relayed',
        },
        { actor: 'user', client: 'antigravity（转录 Jasmine 改写）', model: null },
      ),
    ).rejects.toMatchObject({ code: 'confirmation_required' });

    const saved = await saveUserSectionRevision(
      db,
      {
        project_id: project.id,
        section_key: 's0_intro',
        content_md: '外空规则竞争近期明显升温 [[E1]]。本文直接提出研究问题。',
        user_confirmation: '按这版登记，先不要认可',
        confirmation_source: 'client_relayed',
      },
      { actor: 'user', client: 'antigravity（转录 Jasmine 改写）', model: null },
    );
    const conf = saved.artifact.content_json.user_revision_confirmation as {
      source: string;
      server_verified: boolean;
      client_relayed: boolean;
      text: string;
      bound_sha256: string;
    };
    expect(conf.source).toBe('client_relayed');
    expect(conf.server_verified).toBe(false);
    expect(conf.client_relayed).toBe(true);
    expect(conf.text).toBe('按这版登记，先不要认可');
    expect(conf.bound_sha256).toMatch(/^[0-9a-f]{64}$/);

    const admin = await saveUserSectionRevision(
      db,
      {
        project_id: project.id,
        section_key: 's0_intro',
        content_md: '外空规则竞争近期明显升温 [[E1]]。本文直接提出研究问题，并限定讨论范围。',
        confirmation_source: 'admin_session',
      },
      USER,
    );
    const adminConf = admin.artifact.content_json.user_revision_confirmation as { source: string; server_verified: boolean };
    expect(adminConf.source).toBe('admin_session');
    expect(adminConf.server_verified).toBe(true);
  });

  it('后台登录主人仍可读取正反例原句以便对照整理；MCP 整理接口去掉原句', async () => {
    const db = new MemoryD1().asD1();
    const { project } = await seed(db);
    const created = await curateStyleExemplar(db, USER, {
      project_id: project.id,
      section_type: 'introduction',
      before_text: '本文将从三个层面展开论述并给出研究安排。',
      after_text: '本文直接提出研究问题并交代经验困惑所在。',
      before_skeleton: '本文将从[维度]展开论述。',
      after_skeleton: '本文直接提出[研究问题]。',
    });
    const listed = await listStyleExemplars(db, { project_id: project.id });
    expect(listed[0]).toMatchObject({
      before_text: '本文将从三个层面展开论述并给出研究安排。',
      after_text: '本文直接提出研究问题并交代经验困惑所在。',
    });

    const ui = readFileSync(join(ROOT, 'web/src/pages/StyleRules.tsx'), 'utf8');
    expect(ui).toContain('{x.before_text}');
    expect(ui).toContain('{x.after_text}');
    const routes = readFileSync(join(ROOT, 'src/api/routes.ts'), 'utf8');
    expect(routes).toContain("api.get('/style-exemplars'");
    expect(routes).toContain("if (!(await verifySession(c.env, readCookie(c, SESSION_COOKIE)))) return bad(c, 'unauthorized', 401);");

    const mcpSafe = styleExemplarWithoutRawText(created.exemplar as Record<string, unknown>);
    expect(mcpSafe).not.toHaveProperty('before_text');
    expect(mcpSafe).not.toHaveProperty('after_text');
    expect(mcpSafe.raw_text_omitted).toBe(true);
    expect(mcpSafe.before_skeleton).toBe('本文将从[维度]展开论述。');

    const revisionView = styleExemplarForMcpRevision(listed[0]!);
    expect(revisionView.before_text).toBe('本文将从三个层面展开论述并给出研究安排。');

    const mcpSrc = readFileSync(join(ROOT, 'src/mcp/server.ts'), 'utf8');
    expect(mcpSrc).toContain('styleExemplarWithoutRawText');
    expect(mcpSrc).toContain('styleExemplarForMcpRevision');
  });
});
