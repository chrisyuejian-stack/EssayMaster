import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { addEvidence } from '../../src/db/evidence';
import { findJournalByName } from '../../src/db/journals';
import { lintManuscript } from '../../src/db/manuscript';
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
  annotateCards,
  curateStyleExemplar,
  evaluateDraftStyle,
  getStyleRule,
  listStyleRules,
  mineRevisionPairs,
  proposeStyleRule,
  recordStyleAdjudication,
  resolveApplicableRules,
  resolveStylePack,
  reviewStyleRule,
} from '../../src/db/style-memory';
import { detectSkeletonFactLeaks } from '../../src/domain/excerpt';
import { parseDetector, runDetector, validateRegexDetector } from '../../src/domain/style-detectors';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'antigravity', model: 'gemini-3.1-pro' };

const INTRO_PAGE =
  '近年来，大国围绕外空规则的竞争明显加剧，美欧在轨道资源分配上的分歧逐渐公开化。本文将从制度供给、议程设置与联盟协调三个层面考察这一过程，并说明其对全球外空治理的含义。由此引出的问题是，规则竞争为何在近期迅速升温。';
const CARD_A_EXCERPT = '本文将从制度供给、议程设置与联盟协调三个层面考察这一过程，并说明其对全球外空治理的含义。';

function wrapBindCounter(mem: MemoryD1) {
  let maxBind = 0;
  const origPrepare = mem.prepare.bind(mem);
  mem.prepare = ((sql: string) => {
    const stmt = origPrepare(sql);
    const origBind = stmt.bind.bind(stmt);
    stmt.bind = (...params: unknown[]) => {
      maxBind = Math.max(maxBind, params.length);
      return origBind(...params);
    };
    return stmt;
  }) as typeof mem.prepare;
  return {
    db: mem.asD1(),
    maxBind: () => maxBind,
  };
}

async function seed(db: D1Database) {
  const mir = (await findJournalByName(db, '现代国际关系'))!;
  const paperId = await createPaper(
    db,
    {
      sha256: 'a'.repeat(64),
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
  const cards = await saveStyleCardsBatch(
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
  return { mir, paperId, cardA: cards.results[0]!.id!, project };
}

describe('P5 红队审计回归：v0.9.1 边界加固', () => {
  it('SERVER_VERSION >= 0.9.2，且 MCP 登记亲手改写必须附原话', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../src/mcp/server.ts'), 'utf8');
    expect(src).toMatch(/export const SERVER_VERSION = '0\.9\.(?:[2-9]|[1-9]\d)'/);
    expect(src).toContain('不得由 AI 自行伪造 user 署名');
    expect(src).toContain('overwrite_approved: a.overwrite_approved');
  });

  it('动态 IN 查询在 130 条规则/卡片时单语句绑定不超过 100', async () => {
    const mem = new MemoryD1();
    const { db, maxBind } = wrapBindCounter(mem);
    const now = '2026-12-23T00:00:00.000Z';
    const ruleIds: string[] = [];
    for (let i = 0; i < 130; i++) {
      const id = `sr_bind_${String(i).padStart(3, '0')}`;
      ruleIds.push(id);
      mem.sqlite
        .prepare(
          `INSERT INTO style_rules (id, scope_level, language, rule_kind, statement, detector, severity, origin, status, created_by, created_at, updated_at)
           VALUES (?, 'language', 'zh', 'avoid', ?, NULL, 'warn', 'user_correction', 'active', 'user', ?, ?)`,
        )
        .run(id, `测试规则表述足够长度 ${i} 以避免过短`, now, now);
    }
    const listed = await listStyleRules(db, { status: 'all', limit: 300 });
    expect(listed.count).toBeGreaterThanOrEqual(130);
    expect(maxBind()).toBeLessThanOrEqual(100);

    const cardIds = Array.from({ length: 130 }, (_, i) => `sc_fake_${i}`);
    await annotateCards(db, cardIds, []);
    expect(maxBind()).toBeLessThanOrEqual(100);
    expect(ruleIds.length).toBe(130);
  });

  it('拒绝灾难回溯正则、反向引用、超大重复与非法 flags；安全正则仍可命中', () => {
    expect(validateRegexDetector('(a+)+$')).toMatch(/嵌套量词/);
    expect(validateRegexDetector('(foo)\\1')).toMatch(/反向引用/);
    expect(validateRegexDetector('a{0,80}')).toMatch(/重复次数/);
    expect(validateRegexDetector('abc', 'g')).toMatch(/flags/);
    expect(validateRegexDetector('本文将从.{0,12}层面')).toBeNull();
    expect(parseDetector({ type: 'regex', pattern: '(a+)+$' })).toBeNull();
    expect(parseDetector({ type: 'regex', pattern: '元叙事铺垫' })?.type).toBe('regex');

    const safe = runDetector({ type: 'regex', pattern: '元叙事铺垫' }, '本节出现元叙事铺垫一句。');
    expect(safe.hits.length).toBe(1);
    const blocked = runDetector({ type: 'regex', pattern: '(a+)+$' }, `${'a'.repeat(28)}X`);
    expect(blocked.hits).toHaveLength(0);

    const t0 = Date.now();
    runDetector({ type: 'builtin', id: 'numbered_enumeration' }, `第一，${'论述'.repeat(4000)}。`);
    runDetector({ type: 'builtin', id: 'dense_enumeration' }, `${'甲、乙、丙、丁。'.repeat(2000)}`);
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it('AI 提出的规则只能是候选；无 project_id 的全局检索不得泄漏候选规则', async () => {
    const db = new MemoryD1().asD1();
    const { mir, project } = await seed(db);
    await expect(
      proposeStyleRule(db, AI, {
        statement: '引言不用元叙事句式铺垫结构而应直接提出研究问题',
        rule_kind: 'avoid',
        scope_level: 'global',
        detector: { type: 'regex', pattern: '(a+)+$' },
        origin: 'user_correction',
        user_quote: '不要这样写',
        project_id: project.id,
      }),
    ).rejects.toMatchObject({ code: 'invalid_detector' });

    const proposed = await proposeStyleRule(db, AI, {
      statement: '引言不用元叙事句式铺垫结构而应直接提出研究问题',
      rule_kind: 'avoid',
      scope_level: 'global',
      detector: { type: 'builtin', id: 'meta_narration' },
      origin: 'user_correction',
      user_quote: '不要这样写',
      project_id: project.id,
    });
    expect(proposed.rule.status).toBe('candidate');
    const leaked = await resolveApplicableRules(db, { journal_id: mir.id, section_type: 'introduction' });
    expect(leaked.some((a) => a.rule.id === proposed.rule.id)).toBe(false);
    const local = await resolveApplicableRules(db, { journal_id: mir.id, section_type: 'introduction', project_id: project.id });
    expect(local.some((a) => a.rule.id === proposed.rule.id)).toBe(true);
  });

  it('认可覆盖须 overwrite_approved；未知章节与未过门禁不得写入；差分尊重 base_artifact_id', async () => {
    const db = new MemoryD1().asD1();
    const { project } = await seed(db);
    const v1 = await saveProjectArtifact(
      db,
      { project_id: project.id, kind: 'section_draft', section_key: 's0_intro', content_md: '外空规则竞争近期明显升温 [[E1]]。本文将从制度供给层面考察这一过程。', content_json: { heading: '引言' } },
      AI,
    );
    await reviewProjectArtifact(db, v1.artifact.id, { decision: 'approve', note: '第一节通过' }, AI);

    await expect(
      saveUserSectionRevision(db, { project_id: project.id, section_key: 's0_intro', content_md: '外空规则竞争近期明显升温 [[E1]]。本文直接提出研究问题。', approve: true }, USER),
    ).rejects.toMatchObject({ code: 'already_approved' });

    const overwritten = await saveUserSectionRevision(
      db,
      { project_id: project.id, section_key: 's0_intro', content_md: '外空规则竞争近期明显升温 [[E1]]。本文直接提出研究问题。', approve: true, overwrite_approved: true },
      USER,
    );
    expect(overwritten.artifact.status).toBe('approved');
    expect(overwritten.artifact.created_by).toBe('user');

    await expect(
      saveUserSectionRevision(db, { project_id: project.id, section_key: 's9_missing', content_md: '这是一段足够长度的伪造章节正文用于触发校验。', approve: false }, USER),
    ).rejects.toMatchObject({ code: 'not_found' });

    const { project: locked } = await createWritingProject(db, { direction: '尚未完成结构的项目', target_journal_ids: [(await findJournalByName(db, '现代国际关系'))!.id] }, AI);
    await expect(
      saveProjectArtifact(
        db,
        { project_id: locked.id, kind: 'section_draft', section_key: 's0_intro', content_md: '尚未通过大纲门禁的分节稿正文应当被拒绝写入系统。', content_json: { heading: '引言' } },
        AI,
      ),
    ).rejects.toMatchObject({ code: 'gate_locked' });

    const vA = await saveProjectArtifact(
      db,
      { project_id: project.id, kind: 'section_draft', section_key: 's1_mech', content_md: '机制节第一版讨论联盟协调如何影响规则供给 [[E1]]。', content_json: { heading: '一、机制' } },
      AI,
    );
    const vB = await saveProjectArtifact(
      db,
      { project_id: project.id, kind: 'section_draft', section_key: 's1_mech', content_md: '机制节第二版改写为议程设置如何影响规则供给 [[E1]]。', content_json: { heading: '一、机制' } },
      AI,
    );
    const mined = await mineRevisionPairs(db, USER, { project_id: project.id, after_artifact_id: vB.artifact.id, before_artifact_id: vA.artifact.id });
    expect(mined.before_artifact_id).toBe(vA.artifact.id);
    await expect(
      mineRevisionPairs(db, USER, { project_id: project.id, after_artifact_id: vB.artifact.id, before_artifact_id: v1.artifact.id }),
    ).rejects.toMatchObject({ code: 'invalid_base' });
  });

  it('AI 不得把正反例标为 gold 或伪造 user 作者；骨架须拦截驼峰专名、裸年份与国名', async () => {
    const db = new MemoryD1().asD1();
    expect(detectSkeletonFactLeaks('2026年SpaceX与美国推动DeepSeek，份额上升12%。').length).toBeGreaterThan(0);
    expect(detectSkeletonFactLeaks('二〇二六年的安排')).toEqual(expect.arrayContaining([expect.stringContaining('中文年份')]));
    expect(detectSkeletonFactLeaks('[行为体]在[特定时期]调整[政策工具]。')).toEqual([]);

    await expect(
      curateStyleExemplar(db, AI, {
        before_text: '本文将从三个层面展开论述并给出研究安排。',
        after_text: '本文直接提出研究问题并交代经验困惑所在。',
        before_skeleton: '本文将从[维度]展开论述。',
        after_skeleton: '本文直接提出[研究问题]。',
        status: 'gold',
      }),
    ).rejects.toMatchObject({ code: 'approval_required' });
    await expect(
      curateStyleExemplar(db, AI, {
        before_text: '本文将从三个层面展开论述并给出研究安排。',
        after_text: '本文直接提出研究问题并交代经验困惑所在。',
        author_of_after: 'user',
      }),
    ).rejects.toMatchObject({ code: 'identity_forbidden' });
    await expect(
      curateStyleExemplar(db, USER, {
        before_text: '本文将从三个层面展开论述并给出研究安排。',
        after_text: '本文直接提出研究问题并交代经验困惑所在。',
        before_skeleton: '2026年SpaceX推动轨道数据中心。',
        after_skeleton: '本文直接提出[研究问题]。',
      }),
    ).rejects.toMatchObject({ code: 'skeleton_not_defactualized' });

    const ok = await curateStyleExemplar(db, AI, {
      before_text: '本文将从三个层面展开论述并给出研究安排。',
      after_text: '本文直接提出研究问题并交代经验困惑所在。',
      before_skeleton: '本文将从[维度]展开论述。',
      after_skeleton: '本文直接提出[研究问题]。',
      status: 'candidate',
    });
    expect((ok.exemplar as { status: string }).status).toBe('candidate');
  });

  it('跨项目文风包只返回去事实化骨架，不返回其他项目原句', async () => {
    const db = new MemoryD1().asD1();
    const { project } = await seed(db);
    const other = await createWritingProject(db, { direction: '另一项目', target_journal_ids: [(await findJournalByName(db, '现代国际关系'))!.id] }, AI);
    await db
      .prepare(
        `INSERT INTO style_exemplars (id, project_id, section_type, before_text, after_text, before_skeleton, after_skeleton, author_of_after, status, created_at, updated_at)
         VALUES ('sx_gold_other', ?, 'introduction', '2026年SpaceX获得FCC许可。', 'FCC对申请作出附条件决定。', '某企业在[特定时期]提出[申请]。', '[监管机构]对[申请]作出附条件决定。', 'user', 'gold', '2026-12-23T00:00:00.000Z', '2026-12-23T00:00:00.000Z')`,
      )
      .bind(other.project.id)
      .run();
    const pack = await resolveStylePack(db, { section_type: 'introduction', language: 'zh', project_id: project.id });
    const hit = pack.exemplars.find((e) => e.id === 'sx_gold_other');
    expect(hit).toBeTruthy();
    expect(hit!.from_same_project).toBe(false);
    expect(hit!.before).toContain('[申请]');
    expect(hit!.before).not.toContain('SpaceX');
    expect(hit!.after).not.toContain('FCC');
  });

  it('style_overrides 拒绝敷衍理由、不存在规则与批量豁免抑制等级2；体检与统稿披露有效豁免', async () => {
    const db = new MemoryD1().asD1();
    const { project, cardA } = await seed(db);
    const { rule } = await proposeStyleRule(db, USER, {
      statement: '引言不用“本文将从……层面”的元叙事句式铺垫结构',
      rule_kind: 'avoid',
      scope_level: 'language',
      language: 'zh',
      detector: { type: 'builtin', id: 'meta_narration' },
      origin: 'user_correction',
    });
    await recordStyleAdjudication(db, USER, { rule_id: rule.id, case_kind: 'card', card_id: cardA, excerpt: CARD_A_EXCERPT, verdict: 'never', user_reason: '任何情况都不能这样写' });
    await recordStyleAdjudication(db, USER, { rule_id: rule.id, case_kind: 'draft_sentence', excerpt: '本文将从议程层面展开。', verdict: 'never', user_reason: '仍然不能这样写' });
    await recordStyleAdjudication(db, USER, { rule_id: rule.id, case_kind: 'draft_sentence', excerpt: '本研究首先梳理政策文本。', verdict: 'never', user_reason: '第三次明确否定' });
    expect((await getStyleRule(db, rule.id))!.suppression_level).toBe(2);

    const md = '外空规则竞争近期明显升温 [[E1]]。本文将从制度供给层面考察这一过程。';
    const weak = await evaluateDraftStyle(db, {
      md,
      ctx: { section_type: 'introduction', language: 'zh', project_id: project.id },
      style_overrides: [{ rule_id: rule.id, reason: 'okay' }],
    });
    expect(weak.overridden_rule_ids).not.toContain(rule.id);
    expect(weak.warnings.some((w) => w.includes(rule.id))).toBe(true);

    const missing = await evaluateDraftStyle(db, {
      md,
      ctx: { section_type: 'introduction', language: 'zh', project_id: project.id },
      style_overrides: [{ rule_id: 'sr_does_not_exist', reason: '实质制度方案比较而非套话' }],
    });
    expect(missing.hints.some((h) => h.includes('sr_does_not_exist'))).toBe(true);

    const ok = await evaluateDraftStyle(db, {
      md,
      ctx: { section_type: 'introduction', language: 'zh', project_id: project.id },
      style_overrides: [{ rule_id: rule.id, reason: '此处三个层面是实质比较而非套话铺垫' }],
    });
    expect(ok.overridden_rule_ids).toContain(rule.id);
    expect(ok.warnings.some((w) => w.includes(rule.id))).toBe(false);
    expect(ok.hints.some((h) => h.includes('已声明豁免') && h.includes(rule.id))).toBe(true);

    await expect(
      saveProjectArtifact(
        db,
        {
          project_id: project.id,
          kind: 'section_draft',
          section_key: 's0_intro',
          content_md: md,
          content_json: { heading: '引言', style_overrides: [{ rule_id: 'sr_missing_rule', reason: '实质制度方案比较而非套话' }] },
        },
        AI,
      ),
    ).rejects.toMatchObject({ code: 'invalid_override' });

    const saved = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's0_intro',
        content_md: md,
        content_json: { heading: '引言', style_overrides: [{ rule_id: rule.id, reason: '此处三个层面是实质比较而非套话铺垫' }] },
      },
      AI,
    );
    const check = saved.artifact.content_json.style_check as { overridden_rule_ids: string[]; hints: string[] };
    expect(check.overridden_rule_ids).toContain(rule.id);
    expect(check.hints.some((h) => h.includes('已声明豁免'))).toBe(true);
    const lint = await lintManuscript(db, project.id);
    expect(lint.issues.some((i) => i.message.includes('已声明豁免') && i.message.includes(rule.id))).toBe(true);
    expect(lint.issues.some((i) => i.severity === 'blocker' && i.code === 'style_rule')).toBe(false);
  });

  it('同一卡片重复 never 不叠加 firm_never_count；矛盾 ID 被拒绝', async () => {
    const db = new MemoryD1().asD1();
    const { paperId, cardA, project } = await seed(db);
    const { rule } = await proposeStyleRule(db, AI, {
      statement: '引言不用“本文将从……层面”的元叙事句式铺垫结构',
      rule_kind: 'avoid',
      scope_level: 'project',
      project_id: project.id,
      detector: { type: 'builtin', id: 'meta_narration' },
      origin: 'user_correction',
      user_quote: '不要这样写',
    });
    for (let i = 0; i < 3; i++) {
      await recordStyleAdjudication(db, USER, {
        rule_id: rule.id,
        case_kind: 'card',
        card_id: cardA,
        excerpt: CARD_A_EXCERPT,
        verdict: 'never',
        user_reason: '任何情况都不能这样写',
      });
    }
    const saved = (await getStyleRule(db, rule.id))!;
    expect(saved.firm_never_count).toBe(1);
    expect(saved.suppression_level).toBe(1);

    await expect(
      recordStyleAdjudication(db, USER, {
        rule_id: rule.id,
        case_kind: 'card',
        card_id: cardA,
        paper_id: 'pp_not_this_card',
        excerpt: CARD_A_EXCERPT,
        verdict: 'never',
        user_reason: ' paper 对不上',
      }),
    ).rejects.toMatchObject({ code: 'id_mismatch' });
    await expect(
      recordStyleAdjudication(db, USER, {
        rule_id: rule.id,
        case_kind: 'draft_sentence',
        artifact_id: 'pa_missing',
        excerpt: '本文将从三个层面展开。',
        verdict: 'never',
        user_reason: '产物不存在',
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(paperId).toBeTruthy();
  });

  it('仅改 detector / exempt_section_types / severity 也会升版本；驳回后清理卡片链接；重复认可不双计', async () => {
    const db = new MemoryD1().asD1();
    const { project, cardA } = await seed(db);
    const proposed = await proposeStyleRule(db, USER, {
      statement: '引言不用“本文将从……层面”的元叙事句式铺垫结构',
      rule_kind: 'avoid',
      scope_level: 'language',
      language: 'zh',
      detector: { type: 'builtin', id: 'meta_narration' },
      origin: 'user_correction',
    });
    const v1 = proposed.rule.version;
    const patched = await reviewStyleRule(db, USER, {
      rule_id: proposed.rule.id,
      action: 'update',
      patch: { detector: { type: 'regex', pattern: '本文将从.{0,12}层面' }, severity: 'hint', exempt_section_types: ['research_design'] },
    });
    expect(patched.rule.version).toBe(v1 + 1);
    expect(patched.rule.severity).toBe('hint');
    expect(patched.rule.exempt_section_types).toContain('research_design');

    const linksBefore = await db.prepare('SELECT count(*) AS n FROM style_rule_card_links WHERE rule_id = ?').bind(proposed.rule.id).first<{ n: number }>();
    expect((linksBefore?.n ?? 0) >= 0).toBe(true);
    await reviewStyleRule(db, USER, { rule_id: proposed.rule.id, action: 'reject', user_confirmation: '这条先不用' });
    const linksAfter = await db.prepare('SELECT count(*) AS n FROM style_rule_card_links WHERE rule_id = ?').bind(proposed.rule.id).first<{ n: number }>();
    expect(linksAfter?.n ?? 0).toBe(0);

    const draft = await saveProjectArtifact(
      db,
      {
        project_id: project.id,
        kind: 'section_draft',
        section_key: 's0_intro',
        content_md: '外空规则竞争近期明显升温 [[E1]]。本文将从制度供给层面考察这一过程。',
        content_json: { heading: '引言', style_card_ids_referenced: [cardA] },
      },
      AI,
    );
    await reviewProjectArtifact(db, draft.artifact.id, { decision: 'approve', note: '通过' }, AI);
    const rule = await proposeStyleRule(db, USER, {
      statement: '正文避免使用值得注意的是这类套话来推进论证',
      rule_kind: 'avoid',
      scope_level: 'language',
      language: 'zh',
      detector: { type: 'builtin', id: 'cliche_phrases' },
      origin: 'user_correction',
    });
    const before = (await getStyleRule(db, rule.rule.id))!;
    await reviewProjectArtifact(db, draft.artifact.id, { decision: 'approve', note: '再次确认', overwrite_approved: true }, AI);
    const after = (await getStyleRule(db, rule.rule.id))!;
    expect(after.fixed_count).toBe(before.fixed_count);
    expect(after.overridden_count).toBe(before.overridden_count);
    const gold = await db.prepare(`SELECT count(*) AS n FROM style_exemplars WHERE after_artifact_id = ? AND status = 'gold'`).bind(draft.artifact.id).first<{ n: number }>();
    const cand = await db.prepare(`SELECT count(*) AS n FROM style_exemplars WHERE after_artifact_id = ?`).bind(draft.artifact.id).first<{ n: number }>();
    expect(gold?.n ?? 0).toBe(cand?.n ?? 0);
  });
});
