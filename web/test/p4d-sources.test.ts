import { describe, expect, it } from 'vitest';
import { addEvidence } from '../../src/db/evidence';
import { findJournalByName, getJournalProfileBundle } from '../../src/db/journals';
import { buildTopicLandscape, renderLandscapeMd } from '../../src/db/landscape';
import { lintManuscript } from '../../src/db/manuscript';
import { createPaper, replacePages } from '../../src/db/papers';
import {
  createWritingProject,
  getProjectState,
  reviewProjectArtifact,
  saveProjectArtifact,
} from '../../src/db/projects';
import { getSectionBrief } from '../../src/db/section-brief';
import {
  analyzeEmpiricalCitations,
  createTrustedSource,
  deleteTrustedSource,
  evaluateUrlAgainstWhitelist,
  hasAiSearchTrackingParam,
  listCitationPatterns,
  listTrustedSources,
  saveCitationPatternsBatch,
  saveProjectExternalScanBatch,
  summarizeProjectExternalScan,
  updateTrustedSource,
} from '../../src/db/sources';
import { DomainValidationError } from '../../src/db/theory';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'antigravity', model: 'gemini-3.1-pro' };

describe('P4-D 3-tier trusted source whitelist, mandatory external scan & citation intelligence', () => {
  it('matches longest domain suffix across seeded 3-tier whitelist, paywall rules, and blocked blacklist', async () => {
    const db = new MemoryD1() as unknown as D1Database;
    const sources = await listTrustedSources(db, { enabled_only: true });
    expect(sources.length).toBeGreaterThanOrEqual(50);

    // 子域名最长后缀匹配：docs.fcc.gov -> fcc.gov (Tier 1)
    const fcc = evaluateUrlAgainstWhitelist('https://docs.fcc.gov/public/attachments/FCC-24-11A1.pdf', sources);
    expect(fcc.effective_tier).toBe('tier1_official');
    expect(fcc.matched_source?.paywall_type).toBe('free');

    // 付费墙边界识别：sciencedirect.com & cnki.net -> Tier 2 + paywall
    const elsevier = evaluateUrlAgainstWhitelist('https://www.sciencedirect.com/science/article/pii/S0265964625000123', sources);
    expect(elsevier.effective_tier).toBe('tier2_scholarly_thinktank');
    expect(elsevier.matched_source?.paywall_type).toBe('paywall');

    // 禁引黑名单识别：spacexstock.com & baike.baidu.com -> blocked
    const blockedStock = evaluateUrlAgainstWhitelist('https://spacexstock.com/starlink-valuation', sources);
    expect(blockedStock.effective_tier).toBe('blocked');
    const blockedBaike = evaluateUrlAgainstWhitelist('https://baike.baidu.com/item/星链', sources);
    expect(blockedBaike.effective_tier).toBe('blocked');

    // AI 搜索追踪链接检测
    expect(hasAiSearchTrackingParam('https://spacenews.com/starshield-contract/?utm_source=chatgpt.com')).toBe(true);
    expect(hasAiSearchTrackingParam('https://www.csis.org/analysis/space-threat-assessment-2025')).toBe(false);

    // 白名单 CRUD
    const created = await createTrustedSource(
      db,
      {
        name: '联合国外层空间事务厅（测试子站）',
        domain_pattern: 'https://www.unoosa-test.org/path',
        tier: 'tier1_official',
        source_category: 'international_org',
        region: '国际',
        paywall_type: 'free',
        usage_rule: '外空条约与登记册一手来源',
      },
      USER,
    );
    expect(created.domain_pattern).toBe('unoosa-test.org');
    const updated = await updateTrustedSource(db, created.id, { paywall_type: 'metered', enabled: false }, USER);
    expect(updated?.paywall_type).toBe('metered');
    expect(updated?.enabled).toBe(false);
    expect(await deleteTrustedSource(db, created.id, USER)).toBe(true);
  });

  it('logs 3-5 year external scan, flags paywall items, harvests upstream citations, and surfaces in landscape', async () => {
    const db = new MemoryD1() as unknown as D1Database;
    const wep = (await findJournalByName(db, '世界经济与政治'))!;
    const created = await createWritingProject(
      db,
      {
        direction: '低轨商业星座嵌入大国军事威慑的制度路径',
        target_journal_ids: [wep.id],
        user_quote: '我想写商业低轨星座与太空威慑',
      },
      AI,
    );
    expect(created.external_research_mandate.required_before_landscape).toBe(true);
    expect(created.brief.content_md).toContain('立项强制任务');

    await reviewProjectArtifact(db, created.brief.id, { decision: 'approve', note: '确认立项' }, USER);

    // 确认立项后，尚未做外部权威检索时 next_step 会明确提示先做外部检索
    const stBefore = (await getProjectState(db, created.project.id))!;
    expect(stBefore.external_scan.completed).toBe(false);
    expect(stBefore.next_step).toContain('save_project_external_scan');

    // 拦截黑名单与 AI 搜索追踪参数
    await expect(
      saveProjectExternalScanBatch(
        db,
        created.project.id,
        [
          {
            title: 'SpaceX Stock Valuation Blog',
            url: 'https://spacexstock.com/blog',
            summary: '非权威股票营销站点测试',
          },
        ],
        AI,
      ),
    ).rejects.toThrow(DomainValidationError);

    await expect(
      saveProjectExternalScanBatch(
        db,
        created.project.id,
        [
          {
            title: 'SpaceNews Tracked Link',
            url: 'https://spacenews.com/us-space-force-commercial-strategy/?utm_source=chatgpt.com',
            summary: '携带 AI 追踪参数链接测试',
          },
        ],
        AI,
      ),
    ).rejects.toThrow(DomainValidationError);

    // 正常登记：1 条 CSIS 公开报告（含顺藤摸瓜提取的 DoD 上游引用）+ 1 条 Elsevier 付费墙论文
    const scanRes = await saveProjectExternalScanBatch(
      db,
      created.project.id,
      [
        {
          title: 'Space Threat Assessment 2025',
          url: 'https://www.csis.org/analysis/space-threat-assessment-2025',
          authors_or_org: 'CSIS Aerospace Security Project',
          pub_year: 2025,
          summary: '系统评估主要大国反卫星能力与低轨弹性星座采购转型。',
          key_claims_or_data: '2024—2025 财年美国太空军扩散型作战太空架构预算增幅超过 35%。',
          upstream_citations: [
            {
              title: 'U.S. Space Force Commercial Space Strategy (April 2024)',
              outlet_or_org: 'U.S. Space Force',
              channel_type: 'government_policy',
              url: 'https://www.spaceforce.mil/Portals/2/Documents/Commercial_Space_Strategy.pdf',
              how_used: '直接援引太空军官方采购分级条款证明商业卫星纳入混合架构。',
            },
          ],
        },
        {
          title: 'Commercial Mega-Constellations and Dual-Use Deterrence in Low Earth Orbit',
          url: 'https://www.sciencedirect.com/science/article/pii/S0265964625000999',
          authors_or_org: 'Space Policy (Elsevier)',
          pub_year: 2025,
          summary: '探讨巨型低轨星座的双重用途属性与威慑归因困境（仅获取摘要）。',
        },
      ],
      AI,
    );

    expect(scanRes.saved_count).toBe(2);
    expect(scanRes.paywall_count).toBe(1);
    expect(scanRes.learned_patterns_count).toBe(1);

    const summary = await summarizeProjectExternalScan(db, created.project.id);
    expect(summary.completed).toBe(true);
    expect(summary.fetched_fulltext_count).toBe(1);
    expect(summary.paywall_needed_count).toBe(1);
    expect(summary.paywall_items[0]?.paywall_notice).toContain('付费墙');

    // 验证顺藤摸瓜自动沉淀进 citation_source_patterns
    const learned = await listCitationPatterns(db, { origin_type: 'external_report' });
    expect(learned.length).toBe(1);
    expect(learned[0]?.cited_channel_type).toBe('government_policy');
    expect(learned[0]?.preferred_outlets).toContain('U.S. Space Force');

    // 验证 buildTopicLandscape 与 Markdown 报告内嵌外部摸底及付费墙清单
    const land = await buildTopicLandscape(db, {
      keywords: ['商业星座', '太空威慑'],
      direction: created.project.direction,
      journal_ids: [wep.id],
      project_id: created.project.id,
    });
    expect(land.external_scan?.paywall_needed_count).toBe(1);
    const md = renderLandscapeMd(land, created.project.title);
    expect(md).toContain('近 3—5 年外部权威信源摸底');
    expect(md).toContain('付费墙边界待补材料清单');
  });

  it('enforces whitelist in addEvidence & lintManuscript, mines empirical footnotes, and feeds getSectionBrief', async () => {
    const db = new MemoryD1() as unknown as D1Database;
    const fa = (await findJournalByName(db, '外交评论'))!;

    // 1. 构造一篇带真实多渠道页下注的论文，验证确定性页下注引源挖掘引擎
    const pid = await createPaper(
      db,
      {
        sha256: 'f'.repeat(64),
        title: '商业低轨星座与太空安全困境演化',
        journal_id: fa.id,
        pub_year: 2025,
        file_size: 2048,
        page_count: 2,
        keywords: ['太空安全', '低轨星座'],
        language: 'zh',
      },
      USER,
    );
    await replacePages(
      db,
      pid,
      [
        {
          pdf_page: 1,
          printed_page: '61',
          body_text: '近年来低轨巨型星座深刻改变了外空攻防对比与威慑门槛。',
          footnote_text: [
            '① The White House, National Security Strategy, October 2022, p. 45, https://www.whitehouse.gov/wp-content/uploads/2022/10/NSS.pdf（访问时间：2025年8月10日）。',
            '② Todd Harrison et al., Space Threat Assessment 2024, Washington, D.C.: CSIS, April 2024, pp. 12-15, https://www.csis.org/analysis/space-threat-assessment-2024.',
            '③ 同上，第18页。',
            '④ Robert Jervis, “Cooperation Under the Security Dilemma,” World Politics, Vol. 30, No. 2, 1978, pp. 167-214.',
          ].join('\n'),
          text_source: 'pdfjs',
          quality: 'ok',
        },
        {
          pdf_page: 2,
          printed_page: '62',
          body_text: '商业卫星介入冲突引发了法律归属与反制比例原则争议。',
          footnote_text: [
            '① 徐能武：《太空安全治理的结构性张力》，载《世界经济与政治》2023年第4期，第55—78页。',
            '② Jeff Foust, “Space Force Releases Commercial Space Strategy,” SpaceNews, April 10, 2024, https://spacenews.com/space-force-releases-commercial-space-strategy/?utm_source=chatgpt.com.',
          ].join('\n'),
          text_source: 'pdfjs',
          quality: 'ok',
        },
      ],
      60,
      USER,
    );

    const emp = await analyzeEmpiricalCitations(db, { journal_id: fa.id });
    expect(emp.paper_count).toBe(1);
    expect(emp.total_footnotes).toBe(6);
    expect(emp.repeat_shorthand_count).toBe(1);
    expect(emp.access_date_style).toContain('访问时间');
    expect(emp.flagged_unreliable_urls.length).toBe(1);
    const channels = emp.channel_breakdown.map((c) => c.channel);
    expect(channels).toEqual(
      expect.arrayContaining(['government_policy', 'think_tank', 'en_journal_book', 'zh_journal_book', 'official_industry_media']),
    );

    // 沉淀一条《外交评论》引源偏好，确认 getJournalProfileBundle 与 getSectionBrief 自动带出
    await saveCitationPatternsBatch(
      db,
      [
        {
          origin_type: 'journal_synthesis',
          journal_id: fa.id,
          cited_channel_type: 'government_policy',
          preferred_outlets: ['The White House', 'U.S. Department of Defense', '外交部'],
          citation_role: '锚定官方战略文件与制度授权条款',
          how_cited_convention: '直接援引官方原件并标注精确发布日期与访问时间',
          frequency_pct: 25,
        },
      ],
      USER,
    );
    const jBundle = (await getJournalProfileBundle(db, fa.id))!;
    expect(jBundle.citation_patterns.length).toBe(1);
    expect(jBundle.empirical_citations?.total_footnotes).toBe(6);

    // 2. 验证 addEvidence 与 lintManuscript 的白名单/黑名单/追踪参数闸门
    const proj = await createWritingProject(
      db,
      { direction: '太空威慑与商业星座治理', target_journal_ids: [fa.id] },
      USER,
    );
    await saveProjectArtifact(
      db,
      {
        project_id: proj.project.id,
        kind: 'outline',
        content_md: '# 结构\n## 一、引言',
        content_json: {
          target_journal: '外交评论',
          total_word_budget: 9000,
          sections: [
            {
              section_key: 's1_intro',
              heading: '一、问题的提出',
              section_type: 'introduction',
              purpose: '提出研究困惑',
              moves: ['现实悖论破题'],
              word_budget: 3000,
              evidence_slots: ['官方太空战略'],
              citation_slots: ['安全困境文献'],
            },
            {
              section_key: 's2_theory',
              heading: '二、分析框架',
              section_type: 'theory_framework',
              purpose: '建立因果机制',
              moves: ['机制链条递进'],
              word_budget: 4000,
              evidence_slots: [],
              citation_slots: [],
            },
            {
              section_key: 's3_conclusion',
              heading: '三、结论',
              section_type: 'conclusion',
              purpose: '总结贡献与边界',
              moves: ['理论边界限定'],
              word_budget: 2000,
              evidence_slots: [],
              citation_slots: [],
            },
          ],
        },
        skip_gate_reason: '单元测试直接建结构',
      },
      USER,
    );

    const brief = await getSectionBrief(db, proj.project.id, 's1_intro');
    expect(brief.journal_guidance.citation_sourcing_guidance.learned_patterns.length).toBe(1);

    // addEvidence 拒绝黑名单与 AI 追踪参数 URL
    await expect(
      addEvidence(
        db,
        proj.project.id,
        {
          kind: 'other',
          section_key: 's1_intro',
          claim_or_summary: '非权威股票网站估值',
          source_citation: 'SpaceX Valuation, https://spacexstock.com/data',
        },
        USER,
      ),
    ).rejects.toThrow(DomainValidationError);

    await expect(
      addEvidence(
        db,
        proj.project.id,
        {
          kind: 'archive',
          section_key: 's1_intro',
          claim_or_summary: '带追踪尾缀的报道',
          source_citation: 'SpaceNews, https://spacenews.com/news/?utm_source=perplexity',
        },
        USER,
      ),
    ).rejects.toThrow(DomainValidationError);

    // 三级媒体允许入账但返回明确的使用范围警告
    const mediaEv = await addEvidence(
      db,
      proj.project.id,
      {
        kind: 'other',
        section_key: 's1_intro',
        claim_or_summary: '太空军发布商业太空整合战略的日期',
        source_citation: 'Jeff Foust, “Space Force Releases Commercial Space Strategy,” SpaceNews, April 10, 2024, https://spacenews.com/space-force-releases-commercial-space-strategy/.',
      },
      USER,
    );
    expect(mediaEv.item.warnings.some((w) => w.includes('三级媒体'))).toBe(true);

    // 若外部域名后来被管理员拉入禁引黑名单，lintManuscript 必须在统稿时作为 blocker 硬阻断拦截
    await createTrustedSource(
      db,
      {
        name: '临时拉黑测试站',
        domain_pattern: 'bad-rumor-site.org',
        tier: 'blocked',
        source_category: 'unreliable',
        usage_rule: '失实传闻站禁引',
      },
      USER,
    );
    // 模拟拉黑前已入库的旧证据
    await (db as unknown as MemoryD1)
      .prepare(
        `INSERT INTO evidence_items (id, project_id, code, kind, section_key, exact_quote_verified, claim_or_summary, source_citation, formatted_citations, bib_json, status, warnings, created_by, created_at, updated_at)
         VALUES ('ev_legacy_bad', ?, 'E99', 'other', 's1_intro', 0, '旧传闻', 'Rumor post https://bad-rumor-site.org/post/1', '{}', '{}', 'unverified_external', '[]', 'user', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z')`,
      )
      .bind(proj.project.id)
      .run();

    await saveProjectArtifact(
      db,
      {
        project_id: proj.project.id,
        kind: 'section_draft',
        section_key: 's1_intro',
        content_md: '## 一、问题的提出\n\n美国太空军于 2024 年推进商业卫星整合战略[[E1]]，而部分未经证实的网络说法缺乏依据[[E99]]。',
        content_json: { heading: '一、问题的提出' },
      },
      USER,
    );

    const lint = await lintManuscript(db, proj.project.id);
    expect(lint.passed).toBe(false);
    expect(lint.issues.some((i) => i.severity === 'blocker' && i.code === 'blocked_external_source')).toBe(true);
  });
});
