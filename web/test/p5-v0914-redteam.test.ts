import { describe, expect, it } from 'vitest';
import { addEvidence, listEvidence } from '../../src/db/evidence';
import { findJournalByName } from '../../src/db/journals';
import { lintManuscript } from '../../src/db/manuscript';
import { createPaper, getPaper, replacePages } from '../../src/db/papers';
import {
  createWritingProject,
  reviewProjectArtifact,
  saveProjectArtifact,
} from '../../src/db/projects';
import { diagnoseRelayManuscript } from '../../src/db/relay-diagnosis';
import { getSectionBrief } from '../../src/db/section-brief';
import { listTrustedSources } from '../../src/db/sources';
import { searchFulltext } from '../../src/db/search';
import { rebuildSemanticVectors, searchSemanticIsomorphism } from '../../src/db/semantic-index';
import { listStyleCards, saveStyleCardsBatch } from '../../src/db/style';
import {
  consolidateStyleMemory,
  proposeStyleRule,
  suggestRewrites,
} from '../../src/db/style-memory';
import { saveTheoryModel } from '../../src/db/theory';
import { fetchStyleCardsForWriting } from '../../src/db/writing';
import { fetchDiscourseUnitsForWriting, mineDiscourseUnitsFromCorpus } from '../../src/db/discourse-units';
import {
  auditConceptDrift,
  auditEpistemicOverclaims,
  auditMacroArgumentClosure,
  detectMultiRoundImplicitPreferences,
} from '../../src/domain/manuscript-coherence';
import { resolveEvidenceEffectiveTier } from '../../src/domain/manuscript-lint';
import { encodeIsomorphismVector } from '../../src/domain/semantic-isomorphism';
import { runDetector, validateRegexDetector } from '../../src/domain/style-detectors';
import { d1LikePattern } from '../../src/lib/util';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'codex', model: 'gpt-test' };

const ISO_EXCERPT =
  '在外部技术封锁与上游供应链断供的双重挤压下，目标国工业能力分化不能仅由制裁强度单向解释，而是经由国防预算优先倾斜与资源挤出筛选，虽维系了军工核心产能回补，但受制于进口替代瓶颈而压缩了民用研发空间。';
const ISO_SKELETON =
  '在 [外部封锁] 与 [供应链断供] 的双重挤压下，[目标国能力分化] 不能仅由 [单一外因] 单向解释，而是经由 [预算优先倾斜] 与 [资源挤出] 筛选，虽维系了 [核心产能回补]，但受制于 [替代瓶颈] 而压缩了 [民用空间]。';
const UNRELATED_EXCERPT = '访谈编码先完成开放登录与主轴归并，再由两名助手交叉核验类属饱和情况并记录备忘。';
const UNRELATED_SKELETON = '[访谈编码] 先完成 [开放登录] 与 [主轴归并]，再由 [两名助手] 交叉核验 [类属饱和] 并记录备忘。';

async function seedPaperWithCard(
  db: D1Database,
  opts: {
    sha: string;
    journalId: string;
    title: string;
    excerpt: string;
    skeleton: string;
    actor?: typeof USER | typeof AI;
    language?: 'zh' | 'en';
    sectionType?: 'theory_framework' | 'literature_review' | 'introduction';
    paperStatus?: string;
  },
) {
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
      page_count: 1,
      keywords: ['国际安全'],
      language: opts.language ?? 'zh',
    },
    USER,
  );
  await replacePages(
    db,
    pid,
    [{ pdf_page: 1, printed_page: '8', body_text: `${opts.excerpt}\n\n${opts.excerpt}`, footnote_text: '', text_source: 'pdfjs', quality: 'ok' }],
    0,
    USER,
  );
  const paper = (await getPaper(db, pid))!;
  const saved = await saveStyleCardsBatch(
    db,
    paper,
    [
      {
        section_type: opts.sectionType ?? 'theory_framework',
        rhetorical_move: '微观因果链条递进',
        original_excerpt: opts.excerpt,
        excerpt_pdf_page: 1,
        abstract_skeleton: opts.skeleton,
        connectors: ['在……下，……不能仅由……'],
        usage_notes: '机制递进句式',
        language: opts.language ?? 'zh',
      },
    ],
    opts.actor ?? USER,
  );
  await db.prepare('UPDATE papers SET status = ? WHERE id = ?').bind(opts.paperStatus ?? 'reviewed', pid).run();
  return { pid, paper, cardId: saved.results[0]!.id! };
}

describe('P5 v0.9.14 红队回归：同构检索隔离、统稿语义边界、LIKE 守卫与向量增量同步', () => {
  it('suggest_rewrites 同构回填必须复核 language/section_type，且 WEP 同构加分不得抢占非 WEP 第一示范位', async () => {
    const db = new MemoryD1().asD1();
    const jss = (await findJournalByName(db, '国际安全研究'))!;
    const wep = (await findJournalByName(db, '世界经济与政治'))!;
    const cir = (await findJournalByName(db, '现代国际关系'))!;

    const mainstream = await seedPaperWithCard(db, {
      sha: 'b',
      journalId: jss.id,
      title: '访谈编码稿',
      excerpt: UNRELATED_EXCERPT,
      skeleton: UNRELATED_SKELETON,
      actor: AI,
      paperStatus: 'theory_done',
    });
    const wepSeed = await seedPaperWithCard(db, {
      sha: 'c',
      journalId: wep.id,
      title: '世经政同构卡',
      excerpt: ISO_EXCERPT,
      skeleton: ISO_SKELETON,
    });
    await saveTheoryModel(
      db,
      wepSeed.paper,
      {
        label: '制裁—预算挤出模型',
        paradigm: '新古典现实主义',
        literature_critique: '既有解释忽视国内财政筛选',
        independent_vars: [{ name: '外部技术封锁', description: '出口管制与断供' }],
        mechanism_chain: [{ step: '国防预算优先倾斜', description: '资源挤出民用投入', evidence_pages: [1] }],
        dependent_var: '工业能力分化',
        scope_conditions: '具备国防工业存量的大国',
        competing_explanations: [{ explanation: '线性衰退论', how_ruled_out: '军用回补与民用收缩并存', evidence_pages: [1] }],
        empirical_cases: [{ case: '军用与民用对照', period: '近年', role: '主案例' }],
      },
      USER,
    );

    const leakCard = await seedPaperWithCard(db, {
      sha: 'd',
      journalId: cir.id,
      title: '引言卡后被改成英文',
      excerpt: ISO_EXCERPT,
      skeleton: ISO_SKELETON,
      sectionType: 'introduction',
    });
    await db.prepare("UPDATE style_cards SET language = 'en', updated_at = ? WHERE id = ?").bind(new Date().toISOString(), leakCard.cardId).run();
    await db
      .prepare("UPDATE semantic_vectors SET section_type = 'theory_framework', language = 'zh' WHERE entity_id = ?")
      .bind(leakCard.cardId)
      .run();

    const suggestion = await suggestRewrites(db, {
      text: ISO_EXCERPT,
      journal: '俄罗斯东欧中亚研究',
      section_type: 'theory_framework',
      language: 'zh',
    });

    expect(suggestion.journal_paths.length).toBeGreaterThanOrEqual(1);
    expect(suggestion.journal_paths[0]!.card_id).toBe(mainstream.cardId);
    expect(suggestion.journal_paths[0]!.match_role).toBe('库内主流C刊重要文章示范');
    expect(suggestion.journal_paths.some((p) => p.card_id === wepSeed.cardId && p.match_role === '库内主流C刊重要文章示范')).toBe(false);
    expect(suggestion.journal_paths.some((p) => p.card_id === leakCard.cardId)).toBe(false);

    const wepIdx = suggestion.journal_paths.findIndex((p) => p.card_id === wepSeed.cardId);
    if (wepIdx >= 0) {
      expect(suggestion.journal_paths[wepIdx]!.match_role).toBe('《世界经济与政治》次要参考');
      expect(wepIdx).toBeGreaterThan(0);
    }
  });

  it('仅剩 WEP 样本时仍允许空库兜底，且 3 次否定卡不得进入同构回填池', async () => {
    const db = new MemoryD1().asD1();
    const wep = (await findJournalByName(db, '世界经济与政治'))!;
    const wepSeed = await seedPaperWithCard(db, {
      sha: 'c',
      journalId: wep.id,
      title: '仅存世经政样本',
      excerpt: ISO_EXCERPT,
      skeleton: ISO_SKELETON,
    });
    const fallback = await suggestRewrites(db, {
      text: ISO_EXCERPT,
      journal: '俄罗斯东欧中亚研究',
      section_type: 'theory_framework',
    });
    expect(fallback.journal_paths.some((p) => p.card_id === wepSeed.cardId)).toBe(true);

    const jss = (await findJournalByName(db, '国际安全研究'))!;
    const suppressed = await seedPaperWithCard(db, {
      sha: 'e',
      journalId: jss.id,
      title: '将被强抑制的同构卡',
      excerpt: ISO_EXCERPT,
      skeleton: ISO_SKELETON,
    });
    const rule = await proposeStyleRule(db, USER, {
      statement: '避免把外部封锁直接写成能力全面崩溃的单因叙事',
      rule_kind: 'avoid',
      origin: 'user_edit',
      scope_level: 'global',
      detector: { type: 'regex', pattern: '不能仅由制裁强度单向解释', min_in_window: 1, window_chars: 240 },
    });
    await db.prepare('UPDATE style_rules SET suppression_level = 2, firm_never_count = 3, status = ? WHERE id = ?').bind('active', rule.rule.id).run();

    const afterSuppress = await suggestRewrites(db, {
      text: ISO_EXCERPT,
      journal: '俄罗斯东欧中亚研究',
      section_type: 'theory_framework',
    });
    expect(afterSuppress.journal_paths.some((p) => p.card_id === suppressed.cardId)).toBe(false);

    const cards = await fetchStyleCardsForWriting(db, {
      journal: '俄罗斯东欧中亚研究',
      section_type: 'theory_framework',
      q: '跨议题同构检索专用查询词不会字面命中访谈编码',
      limit: 5,
    });
    expect(cards.cards.some((c) => c.id === suppressed.cardId)).toBe(false);
  });

  it('卡片原地 UPDATE 或删旧建新后，同构检索不得继续使用过期向量', async () => {
    const db = new MemoryD1().asD1();
    const jss = (await findJournalByName(db, '国际安全研究'))!;
    const seeded = await seedPaperWithCard(db, {
      sha: 'b',
      journalId: jss.id,
      title: '先写入制裁骨架',
      excerpt: ISO_EXCERPT,
      skeleton: ISO_SKELETON,
    });
    const before = await searchSemanticIsomorphism(db, {
      entity_type: 'style_card',
      query_text: ISO_EXCERPT,
      language: 'zh',
      section_type: 'theory_framework',
      top_k: 5,
    });
    expect(before.hits.some((h) => h.entity_id === seeded.cardId)).toBe(true);

    await db
      .prepare('UPDATE style_cards SET abstract_skeleton = ?, original_excerpt = ?, updated_at = ? WHERE id = ?')
      .bind(UNRELATED_SKELETON, UNRELATED_EXCERPT, new Date(Date.now() + 2000).toISOString(), seeded.cardId)
      .run();
    const afterUpdate = await searchSemanticIsomorphism(db, {
      entity_type: 'style_card',
      query_text: ISO_EXCERPT,
      language: 'zh',
      section_type: 'theory_framework',
      min_similarity: 0.45,
      top_k: 5,
    });
    expect(afterUpdate.hits.some((h) => h.entity_id === seeded.cardId)).toBe(false);

    await db.prepare('DELETE FROM style_cards WHERE id = ?').bind(seeded.cardId).run();
    const replacement = await seedPaperWithCard(db, {
      sha: 'f',
      journalId: jss.id,
      title: '替换后的新卡',
      excerpt: ISO_EXCERPT,
      skeleton: ISO_SKELETON,
    });
    await db.prepare("DELETE FROM semantic_vectors WHERE entity_type = 'style_card' AND entity_id = ?").bind(replacement.cardId).run();
    await db
      .prepare(
        `INSERT INTO semantic_vectors (
           entity_type, entity_id, paper_id, journal_id, language, section_type, move_name,
           dim, vec_int8, active_axes, source_hash, updated_at
         ) VALUES ('style_card', ?, ?, ?, 'zh', 'theory_framework', '微观因果链条递进', 256, ?, '[]', 'stale', ?)`,
      )
      .bind(seeded.cardId, seeded.pid, jss.id, new Uint8Array(256), new Date().toISOString())
      .run();

    const afterSwap = await searchSemanticIsomorphism(db, {
      entity_type: 'style_card',
      query_text: ISO_EXCERPT,
      language: 'zh',
      section_type: 'theory_framework',
      top_k: 8,
    });
    expect(afterSwap.hits.some((h) => h.entity_id === replacement.cardId)).toBe(true);
    expect(afterSwap.hits.some((h) => h.entity_id === seeded.cardId)).toBe(false);
    const orphans = await db
      .prepare(
        `SELECT entity_id FROM semantic_vectors WHERE entity_type = 'style_card' AND entity_id NOT IN (SELECT id FROM style_cards)`,
      )
      .all<{ entity_id: string }>();
    expect(orphans.results).toEqual([]);
  });

  it('长描述性竞争性解释的真实回扣不得误报立靶未打，直接引语与疑问句不得误判作者满话', () => {
    const long = '单纯依赖外部商业航天市场化替代即可弥补军用缺口的观点';
    const closed = auditMacroArgumentClosure(
      [
        {
          section_key: 's1',
          heading: '引言',
          section_type: 'introduction',
          content_md: `既有研究提出${long}。本文认为该判断需要检验。补充足够字数以满足闭合文本门槛。`.repeat(2),
        },
        {
          section_key: 's2',
          heading: '案例',
          section_type: 'case_tracing',
          content_md: '过程追踪表明，市场化替代路径难以弥补军用缺口。补充足够字数以满足闭合文本门槛。'.repeat(2),
        },
      ],
      { competing_explanations: [long] },
    );
    expect(closed.summary.unclosed_competing_targets).toEqual([]);

    const stillOpen = auditMacroArgumentClosure(
      [
        {
          section_key: 's1',
          heading: '引言',
          section_type: 'introduction',
          content_md: `既有研究提出${long}。本文认为该判断需要检验。补充足够字数以满足闭合文本门槛。`.repeat(2),
        },
        {
          section_key: 's2',
          heading: '案例',
          section_type: 'case_tracing',
          content_md: '案例部分只讨论了市场波动与外部冲击，并未回扣该竞争性解释。补充足够字数以满足闭合文本门槛。'.repeat(2),
        },
      ],
      { competing_explanations: [long] },
    );
    expect(stillOpen.summary.unclosed_competing_targets).toContain(long);

    const topicalAerospace = auditMacroArgumentClosure(
      [
        {
          section_key: 's1',
          heading: '引言',
          section_type: 'introduction',
          content_md: `既有研究提出${long}。本文认为该判断需要检验。补充足够字数以满足闭合文本门槛。`.repeat(2),
        },
        {
          section_key: 's2',
          heading: '案例',
          section_type: 'case_tracing',
          content_md: '后文继续介绍商业航天产业的年度发射次数与发射场建设，没有讨论该竞争性解释。补充足够字数以满足闭合文本门槛。'.repeat(2),
        },
      ],
      { competing_explanations: [long] },
    );
    expect(topicalAerospace.summary.unclosed_competing_targets).toContain(long);

    const topicalGap = auditMacroArgumentClosure(
      [
        {
          section_key: 's1',
          heading: '引言',
          section_type: 'introduction',
          content_md: `既有研究提出${long}。本文认为该判断需要检验。补充足够字数以满足闭合文本门槛。`.repeat(2),
        },
        {
          section_key: 's2',
          heading: '案例',
          section_type: 'case_tracing',
          content_md: '后文只统计了军用缺口的规模变化，没有回应竞争性解释本身。补充足够字数以满足闭合文本门槛。'.repeat(2),
        },
      ],
      { competing_explanations: [long] },
    );
    expect(topicalGap.summary.unclosed_competing_targets).toContain(long);

    const topicalSix = auditMacroArgumentClosure(
      [
        {
          section_key: 's1',
          heading: '引言',
          section_type: 'introduction',
          content_md: `既有研究提出${long}。本文认为该判断需要检验。补充足够字数以满足闭合文本门槛。`.repeat(2),
        },
        {
          section_key: 's2',
          heading: '案例',
          section_type: 'case_tracing',
          content_md: '后文介绍外部商业航天产业的年度发射次数，没有回应竞争性解释。补充足够字数以满足闭合文本门槛。'.repeat(2),
        },
      ],
      { competing_explanations: [long] },
    );
    expect(topicalSix.summary.unclosed_competing_targets).toContain(long);

    const prefixed = auditMacroArgumentClosure([
      {
        section_key: 's1',
        heading: '引言',
        section_type: 'introduction',
        content_md: '既有研究提出技术决定论。本文认为该判断需要检验。补充足够字数以满足闭合文本门槛。'.repeat(2),
      },
      {
        section_key: 's2',
        heading: '案例',
        section_type: 'case_tracing',
        content_md: '后文明确反驳技术决定论。补充足够字数以满足闭合文本门槛。'.repeat(2),
      },
    ]);
    expect(prefixed.summary.competing_targets_checked).toContain('技术决定论');
    expect(prefixed.summary.competing_targets_checked).not.toContain('既有研究提出技术决定论');
    expect(prefixed.summary.unclosed_competing_targets).toEqual([]);

    const mech = '外部冲击经由国内制度筛选改变政策响应的中介环节';
    const landed = auditMacroArgumentClosure(
      [
        {
          section_key: 's1',
          heading: '理论',
          section_type: 'theory_framework',
          content_md: `本文提出${mech}。经由外部冲击经由国内制度筛选，政策响应随之变化。补充足够字数以满足闭合文本门槛。`.repeat(2),
        },
        {
          section_key: 's2',
          heading: '案例',
          section_type: 'case_tracing',
          content_md: '案例显示国内制度筛选改变了政策响应，中介环节得到过程证据支持。补充足够字数以满足闭合文本门槛。'.repeat(2),
        },
      ],
      { mechanism_steps: [mech] },
    );
    expect(landed.summary.mechanism_steps_checked).toContain(mech);
    expect(landed.summary.mechanism_steps_checked).not.toContain('外部冲击经由国内制度');
    expect(landed.summary.unlanded_mechanism_steps).not.toContain(mech);

    const absentMech = auditMacroArgumentClosure(
      [
        {
          section_key: 's1',
          heading: '理论',
          section_type: 'theory_framework',
          content_md: `本文提出${mech}。补充足够字数以满足闭合文本门槛。`.repeat(2),
        },
        {
          section_key: 's2',
          heading: '案例',
          section_type: 'case_tracing',
          content_md: '案例只罗列年度发射次数与发射场建设，没有展开该中介过程。补充足够字数以满足闭合文本门槛。'.repeat(2),
        },
      ],
      { mechanism_steps: [mech] },
    );
    expect(absentMech.summary.unlanded_mechanism_steps).toContain(mech);

    const extractedLanded = auditMacroArgumentClosure([
      {
        section_key: 's1',
        heading: '理论',
        section_type: 'theory_framework',
        content_md: '理论框架提出经由国内制度筛选的中介传导。补充足够字数以满足闭合文本门槛。'.repeat(2),
      },
      {
        section_key: 's2',
        heading: '案例',
        section_type: 'case_tracing',
        content_md: '案例追踪了国内制度筛选如何改变政策响应。补充足够字数以满足闭合文本门槛。'.repeat(2),
      },
    ]);
    expect(extractedLanded.summary.mechanism_steps_checked).toContain('国内制度筛选');
    expect(extractedLanded.summary.mechanism_steps_checked).not.toContain('国内制度筛选的中介');
    expect(extractedLanded.summary.unlanded_mechanism_steps).not.toContain('国内制度筛选');
    expect(extractedLanded.summary.unlanded_mechanism_steps).not.toContain('国内制度筛选的中介');

    const extractedAbsent = auditMacroArgumentClosure([
      {
        section_key: 's1',
        heading: '理论',
        section_type: 'theory_framework',
        content_md: '理论框架提出经由国内制度筛选的中介传导。补充足够字数以满足闭合文本门槛。'.repeat(2),
      },
      {
        section_key: 's2',
        heading: '案例',
        section_type: 'case_tracing',
        content_md: '案例只罗列年度发射次数与发射场建设，没有展开该中介过程。补充足够字数以满足闭合文本门槛。'.repeat(2),
      },
    ]);
    expect(extractedAbsent.summary.unlanded_mechanism_steps).toContain('国内制度筛选');

    const namedZhongjieAbsent = auditMacroArgumentClosure(
      [
        {
          section_key: 's1',
          heading: '理论',
          section_type: 'theory_framework',
          content_md: '本文提出制度中介作为核心机制。补充足够字数以满足闭合文本门槛。'.repeat(2),
        },
        {
          section_key: 's2',
          heading: '案例',
          section_type: 'case_tracing',
          content_md: '案例只讨论一般背景，没有追踪该机制。补充足够字数以满足闭合文本门槛。'.repeat(2),
        },
      ],
      { mechanism_steps: ['制度中介'] },
    );
    expect(namedZhongjieAbsent.summary.mechanism_steps_checked).toEqual(['制度中介']);
    expect(namedZhongjieAbsent.summary.unlanded_mechanism_steps).toEqual(['制度中介']);

    const domesticZhongjie = auditMacroArgumentClosure(
      [
        {
          section_key: 's1',
          heading: '理论',
          section_type: 'theory_framework',
          content_md: '本文提出国内制度中介作为核心机制。补充足够字数以满足闭合文本门槛。'.repeat(2),
        },
        {
          section_key: 's2',
          heading: '案例',
          section_type: 'case_tracing',
          content_md: '案例讨论了国内制度的一般背景，但没有追踪该中介。补充足够字数以满足闭合文本门槛。'.repeat(2),
        },
      ],
      { mechanism_steps: ['国内制度中介'] },
    );
    expect(domesticZhongjie.summary.mechanism_steps_checked).toEqual(['国内制度中介']);
    expect(domesticZhongjie.summary.unlanded_mechanism_steps).toEqual(['国内制度中介']);

    const quoted = auditEpistemicOverclaims([
      {
        section_key: 's2',
        heading: '案例',
        section_type: 'case_tracing',
        content_md: '官员宣称“已彻底打破封锁”。这一说法把政策口号误当作能力兑现，后文将用预算数据加以辨析。',
      },
    ]);
    expect(quoted.items).toEqual([]);

    const reportWrote = auditEpistemicOverclaims([
      {
        section_key: 's2',
        heading: '案例',
        section_type: 'case_tracing',
        content_md: '报告写道“该国已彻底打破封锁”，随后列出相反的交付数据。',
      },
    ]);
    expect(reportWrote.items).toEqual([]);

    const endorsedQuoted = auditEpistemicOverclaims([
      {
        section_key: 's2',
        heading: '案例',
        section_type: 'case_tracing',
        content_md: '本文的核心判断是“该国已彻底打破封锁”。后文继续展开机制讨论与证据安排。',
      },
    ]);
    expect(endorsedQuoted.items.length).toBeGreaterThan(0);
    expect(endorsedQuoted.items[0]?.overclaim_phrase).toContain('彻底打破');

    const questioned = auditEpistemicOverclaims([
      {
        section_key: 's2',
        heading: '案例',
        section_type: 'case_tracing',
        content_md: '现有公开证据是否足以证明其已彻底摆脱外部封锁仍存疑问，产能落地尚待更长时段观察。',
      },
    ]);
    expect(questioned.items).toEqual([]);

    const hedged = auditEpistemicOverclaims([
      {
        section_key: 's2',
        heading: '案例',
        section_type: 'case_tracing',
        content_md: '现有替代方案很难在短期内彻底扭转上游元器件受制格局，进口依赖仍在延续。',
      },
    ]);
    expect(hedged.items).toEqual([]);

    const mixedMap = new Map([
      ['E1', { code: 'E1', kind: 'other', status: 'verified', source_citation: '预算公报', effective_tier: 'tier1_official' }],
      ['E2', { code: 'E2', kind: 'other', status: 'verified', source_citation: '路透社', effective_tier: 'tier3_media' }],
    ]);
    const mixed = auditEpistemicOverclaims(
      [
        {
          section_key: 's2',
          heading: '案例',
          section_type: 'case_tracing',
          content_md: '最新交付记录表明该国已彻底摆脱西方芯片封锁[[E1, E2]]。',
        },
      ],
      mixedMap,
    );
    expect(mixed.items).toEqual([]);

    const official = new Map([
      ['E1', { code: 'E1', kind: 'other', status: 'verified', source_citation: '预算公报', effective_tier: 'tier1_official' }],
    ]);
    const mediaOnly = new Map([
      ['E1', { code: 'E1', kind: 'other', status: 'verified', source_citation: '路透社报道', effective_tier: 'tier3_media' }],
    ]);
    expect(
      auditEpistemicOverclaims(
        [{ section_key: 's2', heading: '案例', section_type: 'case_tracing', content_md: '交付记录表明该国已彻底摆脱西方芯片封锁。[[E1]]' }],
        official,
      ).items,
    ).toEqual([]);
    expect(
      auditEpistemicOverclaims(
        [{ section_key: 's2', heading: '案例', section_type: 'case_tracing', content_md: '交付记录表明该国已彻底摆脱西方芯片封锁[[E1]]。' }],
        official,
      ).items,
    ).toEqual([]);
    expect(
      auditEpistemicOverclaims(
        [{ section_key: 's2', heading: '案例', section_type: 'case_tracing', content_md: '交付记录表明该国已彻底摆脱西方芯片封锁。[[E1, E2]]' }],
        mixedMap,
      ).items,
    ).toEqual([]);
    expect(
      auditEpistemicOverclaims(
        [{ section_key: 's2', heading: '案例', section_type: 'case_tracing', content_md: '交付记录表明该国已彻底摆脱西方芯片封锁。[[E1]]' }],
        mediaOnly,
      ).items[0]?.reason,
    ).toBe('media_only');
  });

  it('证据 URL 仅出现在 bibliography 时仍能识别三级媒体，绝对化候选检测器豁免否定句', async () => {
    const families = detectMultiRoundImplicitPreferences(
      [
        {
          source_kind: 'exemplar',
          project_id: 'wp_demo',
          section_key: 's1',
          is_user_authored: true,
          before_text: '该路径已彻底摆脱外部封锁，并全面实现进口替代。补充足够长度以便形成对照样本。',
          after_text: '该路径仅在短期内局部缓解备件缺口，但受制于工艺瓶颈仍未改变上游依赖。',
        },
      ],
      [],
    );
    const abs = families.find((f) => f.pattern_id === 'absolute_assertion_bounded');
    expect(abs).toBeTruthy();
    expect(validateRegexDetector(abs!.suggested_rule_draft.detector.type === 'regex' ? abs!.suggested_rule_draft.detector.pattern : '')).toBeNull();
    expect(runDetector(abs!.suggested_rule_draft.detector, '现有替代方案并未彻底摆脱上游元器件约束。').hits).toEqual([]);
    expect(runDetector(abs!.suggested_rule_draft.detector, '短期内很难全面实现进口替代。').hits).toEqual([]);
    expect(runDetector(abs!.suggested_rule_draft.detector, '该国已彻底摆脱外部封锁。').hits.length).toBeGreaterThan(0);

    const db = new MemoryD1().asD1();
    const reecas = (await findJournalByName(db, '俄罗斯东欧中亚研究'))!;
    const created = await createWritingProject(
      db,
      { title: 'bib url tier', direction: '媒体证据层级识别', target_journal_ids: [reecas.id] },
      USER,
    );
    const pid = created.project.id;
    const outline = await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'outline',
        content_md: '# 结构',
        content_json: {
          target_journal: '俄罗斯东欧中亚研究',
          total_word_budget: 1200,
          sections: [
            { section_key: 's1', heading: '一、问题的提出', section_type: 'introduction', purpose: '立靶', moves: ['提出研究谜题'], word_budget: 400 },
            { section_key: 's2', heading: '二、案例追踪', section_type: 'case_tracing', purpose: '实证', moves: ['过程追踪因果检验'], word_budget: 500 },
            { section_key: 's3', heading: '三、结语', section_type: 'conclusion', purpose: '收束', moves: ['总结理论贡献'], word_budget: 300 },
          ],
        },
        skip_gate_reason: '测试直通大纲',
      },
      AI,
    );
    await reviewProjectArtifact(db, outline.artifact.id, { decision: 'approve', note: '大纲认可' }, USER);
    const ev = await addEvidence(
      db,
      pid,
      {
        kind: 'other',
        claim_or_summary: '媒体关于卫星发射的报道',
        source_citation: '路透社报道，citation 未写 URL',
        bibliography: { title: 'Space chip report', url: 'https://www.reuters.com/world/space-chip-2025', authors: ['Reuters'] },
        skip_gate_reason: '测试直通证据',
      },
      AI,
    );
    await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'section_draft',
        section_key: 's1',
        content_md: '本节提出研究问题并交代制裁冲击下的能力分化谜题，不作终局性产能断言。',
        content_json: { heading: '一、问题的提出' },
      },
      AI,
    );
    await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'section_draft',
        section_key: 's2',
        content_md: `最新一箭多星发射表明其已彻底摆脱西方电子元器件封锁[[${ev.item.code}]]。补充论述以形成完整案例段落。`,
        content_json: { heading: '二、案例追踪' },
      },
      AI,
    );
    await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'section_draft',
        section_key: 's3',
        content_md: '结语回扣适用边界，指出远期目标仍受制于进口替代承载力限度。',
        content_json: { heading: '三、结语' },
      },
      AI,
    );
    const lint = await lintManuscript(db, pid);
    expect(lint.blocker_count).toBe(0);
    expect(lint.issues.some((i) => i.code === 'media_backed_overclaim')).toBe(true);

    const brief = await getSectionBrief(db, pid, 's2');
    expect(JSON.stringify(brief)).not.toContain('argument_closure');
    expect(JSON.stringify(brief)).not.toContain('epistemic_overclaim');

    const beforeRules = await db.prepare('SELECT COUNT(*) AS n FROM style_rules').first<{ n: number }>();
    await consolidateStyleMemory(db);
    const afterRules = await db.prepare('SELECT COUNT(*) AS n FROM style_rules').first<{ n: number }>();
    expect(afterRules?.n).toBe(beforeRules?.n);
  });

  it('LIKE 通配符与超长检索词不得绕过 d1LikePattern，Stage ① 简报保持跨节体检隔离', async () => {
    expect(d1LikePattern('%')).toBe('%\uE000%');
    expect(d1LikePattern('_')).toBe('%\uE000%');
    expect(d1LikePattern('均%势')).toBe('%均势%');
    const long = d1LikePattern('多边芯片晶圆出口管制断供国防财政预算挤出与子领域产能非均衡分化连续长串测试');
    expect(new TextEncoder().encode(long).byteLength).toBeLessThanOrEqual(46);

    const db = new MemoryD1();
    const now = new Date().toISOString();
    db.sqlite
      .prepare(
        `INSERT INTO papers (id, file_sha256, title, authors, keywords, language, page_count, pub_year, status, status_updated_at, created_at, updated_at)
         VALUES ('pp_a', ?, '论文甲', '[]', '[]', 'zh', 1, 2020, 'text_ready', ?, ?, ?)`,
      )
      .run('b'.repeat(64), now, now, now);
    db.sqlite
      .prepare(
        `INSERT INTO paper_pages (paper_id, pdf_page, printed_page, body_text, footnote_text, text_source, quality) VALUES
         ('pp_a', 1, '1', '地区均势正在发生变化。', '', 'pdfjs', 'ok')`,
      )
      .run();
    expect((await searchFulltext(db.asD1(), '%')).hits).toEqual([]);
    expect((await searchFulltext(db.asD1(), '_')).hits).toEqual([]);
    expect((await searchFulltext(db.asD1(), '均势')).hits.length).toBeGreaterThan(0);

    const live = new MemoryD1().asD1();
    const jss = (await findJournalByName(live, '国际安全研究'))!;
    await seedPaperWithCard(live, {
      sha: 'b',
      journalId: jss.id,
      title: 'LIKE 守卫卡',
      excerpt: ISO_EXCERPT,
      skeleton: ISO_SKELETON,
    });
    expect((await listStyleCards(live, { q: '%', limit: 20 })).total).toBe(0);
    expect((await fetchStyleCardsForWriting(live, { q: '%', limit: 8 })).cards).toEqual([]);

    const reecas = (await findJournalByName(live, '俄罗斯东欧中亚研究'))!;
    const created = await createWritingProject(
      live,
      { title: 'evidence like', direction: '证据检索守卫', target_journal_ids: [reecas.id] },
      USER,
    );
    await addEvidence(
      live,
      created.project.id,
      { kind: 'other', claim_or_summary: '预算公报摘要', source_citation: '财政部预算公报' },
      USER,
    );
    expect((await listEvidence(live, created.project.id, { q: '%' })).items).toEqual([]);
    expect((await listEvidence(live, created.project.id, { q: '预算' })).items.length).toBe(1);
  });

  it('超长无标点输入的同构编码保持有界，discourse 回填同样复核章节与语言', async () => {
    const long = `once ${'token '.repeat(3000)} threshold`;
    const t0 = Date.now();
    const enc = encodeIsomorphismVector(long);
    expect(Date.now() - t0).toBeLessThan(200);
    expect(enc.vec_int8.length).toBe(256);

    const db = new MemoryD1().asD1();
    const cir = (await findJournalByName(db, '现代国际关系'))!;
    const intro = await seedPaperWithCard(db, {
      sha: 'd',
      journalId: cir.id,
      title: '引言段拓扑',
      excerpt: ISO_EXCERPT,
      skeleton: ISO_SKELETON,
      sectionType: 'introduction',
    });
    await mineDiscourseUnitsFromCorpus(db, { paper_id: intro.pid });
    await rebuildSemanticVectors(db, { paper_id: intro.pid, entity_types: ['discourse_unit'] });
    await db
      .prepare("UPDATE semantic_vectors SET section_type = 'theory_framework' WHERE entity_type = 'discourse_unit' AND paper_id = ?")
      .bind(intro.pid)
      .run();
    const units = await fetchDiscourseUnitsForWriting(db, {
      journal: '俄罗斯东欧中亚研究',
      section_type: 'theory_framework',
      query_text: ISO_EXCERPT,
      language: 'zh',
      limit: 3,
    });
    expect(units.units.every((u) => u.section_type === 'theory_framework')).toBe(true);
  });

  it('概念漂移忽略围栏代码与行内代码，Markdown 链接可见文本仍计入，英文多种子不得被空格过滤丢弃', () => {
    const fenceOnly = auditConceptDrift([
      {
        section_key: 's1',
        heading: '引言',
        section_type: 'introduction',
        content_md: '本文界定“能力分化”并反复使用能力分化作为核心概念。'.repeat(4),
      },
      {
        section_key: 's2',
        heading: '理论',
        section_type: 'theory_framework',
        content_md: '理论节继续使用能力分化解释机制传导。'.repeat(4),
      },
      {
        section_key: 's3',
        heading: '案例',
        section_type: 'case_tracing',
        content_md: '案例正文讨论产业政策。\n```\nconst x = "发展不平衡"\n```\n后文不再出现该学术概念，并补充足够篇幅以满足漂移检测门槛。'.repeat(8),
      },
    ]);
    expect(fenceOnly.summary.colloquial_drifts).toEqual([]);
    expect(fenceOnly.summary.dropoff_concepts.map((d) => d.concept)).toContain('能力分化');

    const markupOnly = auditConceptDrift(
      [
        {
          section_key: 's1',
          heading: '引言',
          section_type: 'introduction',
          content_md: '本文界定“能力分化”并反复使用能力分化作为核心概念。'.repeat(4),
        },
        {
          section_key: 's2',
          heading: '理论',
          section_type: 'theory_framework',
          content_md: '理论节继续使用能力分化解释机制传导。'.repeat(4),
        },
        {
          section_key: 's3',
          heading: '案例',
          section_type: 'case_tracing',
          content_md: '案例正文不再使用该概念。\n```\n能力分化\n```\n以及 `能力分化`，并补充足够篇幅以满足漂移检测门槛。'.repeat(8),
        },
      ],
      ['能力分化'],
    );
    expect(markupOnly.summary.dropoff_concepts.map((d) => d.concept)).toContain('能力分化');

    const linkVisible = auditConceptDrift(
      [
        {
          section_key: 's1',
          heading: '引言',
          section_type: 'introduction',
          content_md: '本文界定“能力分化”并反复使用能力分化作为核心概念。'.repeat(4),
        },
        {
          section_key: 's2',
          heading: '理论',
          section_type: 'theory_framework',
          content_md: '理论节继续使用能力分化解释机制传导。'.repeat(4),
        },
        {
          section_key: 's3',
          heading: '案例',
          section_type: 'case_tracing',
          content_md: '案例正文继续用[能力分化](https://example.com/concept)统摄经验材料，并见表格。'.repeat(6),
        },
      ],
      ['能力分化'],
    );
    expect(linkVisible.summary.dropoff_concepts.map((d) => d.concept)).not.toContain('能力分化');

    const englishSeed = auditConceptDrift(
      [
        {
          section_key: 's1',
          heading: 'Intro',
          section_type: 'introduction',
          content_md: 'This paper defines capability differentiation and repeats capability differentiation as the core concept. '.repeat(6),
        },
        {
          section_key: 's2',
          heading: 'Theory',
          section_type: 'theory_framework',
          content_md: 'The theory section continues to use capability differentiation. '.repeat(6),
        },
        {
          section_key: 's3',
          heading: 'Case',
          section_type: 'case_tracing',
          content_md: 'The case section discusses industrial policy without the core concept. '.repeat(8),
        },
      ],
      ['capability differentiation'],
    );
    expect(englishSeed.summary.dropoff_concepts.map((d) => d.concept)).toContain('capability differentiation');

    const tableOnly = auditConceptDrift([
      {
        section_key: 's1',
        heading: '引言',
        section_type: 'introduction',
        content_md: '本文界定“能力分化”并反复使用能力分化作为核心概念。'.repeat(4),
      },
      {
        section_key: 's2',
        heading: '理论',
        section_type: 'theory_framework',
        content_md: '理论节继续使用能力分化解释机制传导。'.repeat(4),
      },
      {
        section_key: 's3',
        heading: '案例',
        section_type: 'case_tracing',
        content_md: '案例正文讨论产业政策。\n| 指标 | 表现 |\n| --- | --- |\n| 分化 | 发展不平衡 |\n后文不再出现该学术概念，并补充足够篇幅以满足漂移检测门槛。'.repeat(6),
      },
    ]);
    expect(tableOnly.summary.colloquial_drifts).toEqual([]);
  });

  it('relay 诊断加载证据层级后可检出媒体满话，且 unlisted 首链不得挡住 bib_url 的三级媒体', async () => {
    const db = new MemoryD1().asD1();
    const sources = await listTrustedSources(db, { enabled_only: false });
    expect(resolveEvidenceEffectiveTier('https://example.invalid/unlisted-source', 'https://www.reuters.com/world/space-chip-2025', sources)).toBe(
      'tier3_media',
    );

    const reecas = (await findJournalByName(db, '俄罗斯东欧中亚研究'))!;
    const created = await createWritingProject(
      db,
      { title: 'relay media overclaim', direction: '接力诊断证据层级', target_journal_ids: [reecas.id] },
      USER,
    );
    const pid = created.project.id;
    const outline = await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'outline',
        content_md: '# 结构',
        content_json: {
          target_journal: '俄罗斯东欧中亚研究',
          total_word_budget: 1200,
          sections: [
            { section_key: 's1', heading: '一、问题的提出', section_type: 'introduction', purpose: '立靶', moves: ['提出研究谜题'], word_budget: 400 },
            { section_key: 's2', heading: '二、案例追踪', section_type: 'case_tracing', purpose: '实证', moves: ['过程追踪因果检验'], word_budget: 500 },
            { section_key: 's3', heading: '三、结语', section_type: 'conclusion', purpose: '收束', moves: ['总结理论贡献'], word_budget: 300 },
          ],
        },
        skip_gate_reason: '测试直通大纲',
      },
      AI,
    );
    await reviewProjectArtifact(db, outline.artifact.id, { decision: 'approve', note: '大纲认可' }, USER);
    const ev = await addEvidence(
      db,
      pid,
      {
        kind: 'other',
        claim_or_summary: '媒体关于卫星发射的报道',
        source_citation: '未登记域名报道 https://example.invalid/unlisted-source',
        bibliography: { title: 'Space chip report', url: 'https://www.reuters.com/world/space-chip-2025', authors: ['Reuters'] },
        skip_gate_reason: '测试直通证据',
      },
      AI,
    );
    await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'section_draft',
        section_key: 's1',
        content_md: '本节提出研究问题并交代制裁冲击下的能力分化谜题，不作终局性产能断言。',
        content_json: { heading: '一、问题的提出' },
      },
      AI,
    );
    await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'section_draft',
        section_key: 's2',
        content_md: `最新一箭多星发射表明其已彻底摆脱西方电子元器件封锁。[[${ev.item.code}]] 补充论述以形成完整案例段落。`,
        content_json: { heading: '二、案例追踪' },
      },
      AI,
    );
    await saveProjectArtifact(
      db,
      {
        project_id: pid,
        kind: 'section_draft',
        section_key: 's3',
        content_md: '结语回扣适用边界，指出远期目标仍受制于进口替代承载力限度。',
        content_json: { heading: '三、结语' },
      },
      AI,
    );
    const lint = await lintManuscript(db, pid);
    expect(lint.blocker_count).toBe(0);
    expect(lint.issues.some((i) => i.code === 'media_backed_overclaim')).toBe(true);

    const relay = await diagnoseRelayManuscript(db, { project_id: pid });
    expect(relay.macro_coherence.epistemic_overclaims.some((o) => o.reason === 'media_only')).toBe(true);
    expect(relay.macro_coherence.advisories.every((a) => a.severity === 'warning' || a.severity === 'info')).toBe(true);
  });
});
