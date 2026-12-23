import { describe, expect, it, vi } from 'vitest';
import { addEvidence } from '../../src/db/evidence';
import { findJournalByName } from '../../src/db/journals';
import { lintManuscript } from '../../src/db/manuscript';
import {
  createWritingProject,
  reviewProjectArtifact,
  saveProjectArtifact,
} from '../../src/db/projects';
import {
  createTrustedSource,
  deleteProjectExternalSource,
  evaluateUrlAgainstWhitelist,
  extractHostFromUrl,
  extractUrlsFromText,
  hasAiSearchTrackingParam,
  listCitationPatterns,
  listTrustedSources,
  saveProjectExternalScanBatch,
  updateTrustedSource,
} from '../../src/db/sources';
import { DomainValidationError } from '../../src/db/theory';
import { projectExternalSourceItemSchema } from '../../src/schemas';
import {
  fetchPublicHttpUrl,
  isAllowedFetchContentType,
  isBlockedFetchHost,
  parsePublicHttpUrl,
  readCappedResponseText,
} from '../../src/lib/safe-fetch';
import { MemoryD1 } from './d1-memory';

const USER = { actor: 'user' as const, client: 'web' };
const AI = { actor: 'ai' as const, client: 'antigravity', model: 'gemini-3.1-pro' };

describe('P4-D 红队审计回归：SSRF / 门禁 / 黑名单 / XSS / 污染', () => {
  it('拦截 IPv4 映射 IPv6、0/8、198.18/15，并拒绝非 http(s) 抓取目标', () => {
    expect(isBlockedFetchHost('[::ffff:127.0.0.1]')).toBe(true);
    expect(isBlockedFetchHost('[::ffff:7f00:1]')).toBe(true);
    expect(isBlockedFetchHost('0.1.2.3')).toBe(true);
    expect(isBlockedFetchHost('198.18.0.1')).toBe(true);
    expect(isBlockedFetchHost('127.0.0.1')).toBe(true);
    expect(isBlockedFetchHost('csis.org')).toBe(false);
    expect(() => parsePublicHttpUrl('http://[::ffff:7f00:1]/')).toThrow(/内网|本地/);
    expect(() => parsePublicHttpUrl('javascript:alert(1)')).toThrow(/http\/https/);
  });

  it('手动跟随跳转时拦截内网与超大响应，并拒绝非文本类型', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://example.org/start') {
        return new Response(null, { status: 302, headers: { location: 'http://[::ffff:127.0.0.1]/secret' } });
      }
      return new Response('nope', { status: 200, headers: { 'content-type': 'text/plain' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchPublicHttpUrl('https://example.org/start')).rejects.toThrow(/内网|本地/);
    vi.unstubAllGlobals();

    const huge = new Response('x'.repeat(64), {
      status: 200,
      headers: { 'content-type': 'text/html', 'content-length': '2000000' },
    });
    await expect(readCappedResponseText(huge, 1024)).rejects.toThrow(/上限/);
    expect(isAllowedFetchContentType('application/pdf')).toBe(false);
    expect(isAllowedFetchContentType('text/html; charset=utf-8')).toBe(true);
  });

  it('尾点、裸域名与编码追踪参数不能绕过黑名单/追踪检测', async () => {
    const db = new MemoryD1() as unknown as D1Database;
    const sources = await listTrustedSources(db);
    expect(extractHostFromUrl('https://spacexstock.com./foo')).toBe('spacexstock.com');
    expect(evaluateUrlAgainstWhitelist('https://spacexstock.com./blog', sources).effective_tier).toBe('blocked');
    expect(extractUrlsFromText('误引 spacexstock.com/data 作为估值来源')).toEqual(
      expect.arrayContaining(['https://spacexstock.com/data']),
    );
    expect(hasAiSearchTrackingParam('https://spacenews.com/a/?utm_source=%63hatgpt')).toBe(true);
    expect(hasAiSearchTrackingParam('https://spacenews.com/a/#utm_source=chatgpt')).toBe(true);
    expect(hasAiSearchTrackingParam('https://www.csis.org/analysis/space-threat-assessment-2025')).toBe(false);
    expect(extractUrlsFromText('参见同上书，Op.cit., p. 45; Outer Space Treaty, Art.II, 1967; Waltz.Theory of International Politics.')).toEqual([]);
  });

  it('javascript: URL 不能写入外部扫描 schema，删除接口必须同时约束 project_id', async () => {
    expect(() =>
      projectExternalSourceItemSchema.parse({
        title: 'xss',
        url: 'javascript:alert(1)',
        summary: '恶意链接不应入库',
      }),
    ).toThrow();

    const db = new MemoryD1() as unknown as D1Database;
    const wep = (await findJournalByName(db, '世界经济与政治'))!;
    const a = await createWritingProject(db, { direction: '项目A扫描隔离', target_journal_ids: [wep.id] }, USER);
    const b = await createWritingProject(db, { direction: '项目B扫描隔离', target_journal_ids: [wep.id] }, USER);
    const saved = await saveProjectExternalScanBatch(
      db,
      b.project.id,
      [{ title: 'CSIS B', url: 'https://www.csis.org/analysis/b', summary: '项目 B 的外部扫描条目，用于跨项目删除隔离测试。' }],
      AI,
    );
    const itemId = saved.items[0]!.id;
    expect(await deleteProjectExternalSource(db, a.project.id, itemId, USER)).toBe(false);
    expect(await deleteProjectExternalSource(db, b.project.id, itemId, USER)).toBe(true);
  });

  it('save_project_artifact(landscape) 不能绕过强制外部扫描；AI 不能改既有信源或注册黑名单子域名；重复扫描不无限增殖引源规则', async () => {
    const db = new MemoryD1() as unknown as D1Database;
    const wep = (await findJournalByName(db, '世界经济与政治'))!;
    const created = await createWritingProject(
      db,
      { direction: '低轨星座与外部扫描门禁', target_journal_ids: [wep.id] },
      AI,
    );
    await reviewProjectArtifact(db, created.brief.id, { decision: 'approve', note: '确认立项' }, USER);
    await expect(
      saveProjectArtifact(
        db,
        {
          project_id: created.project.id,
          kind: 'landscape',
          content_md: '# 手写版图',
          content_json: { coverage: '手写绕过' },
        },
        AI,
      ),
    ).rejects.toMatchObject({ code: 'external_scan_required' });

    await expect(updateTrustedSource(db, 'ts_051', { tier: 'tier3_media' }, AI)).rejects.toBeInstanceOf(DomainValidationError);
    await expect(
      createTrustedSource(
        db,
        {
          name: '黑名单子域洗白尝试',
          domain_pattern: 'research.spacexstock.com',
          tier: 'tier2_scholarly_thinktank',
          source_category: 'think_tank',
          paywall_type: 'free',
        },
        AI,
      ),
    ).rejects.toMatchObject({ code: 'blocked_parent_domain' });

    const item = {
      title: 'Space Threat Assessment 2025',
      url: 'https://www.csis.org/analysis/space-threat-assessment-2025',
      authors_or_org: 'CSIS',
      summary: '系统评估主要大国反卫星能力与低轨弹性星座采购转型。',
      upstream_citations: [
        {
          title: 'U.S. Space Force Commercial Space Strategy',
          outlet_or_org: 'U.S. Space Force',
          channel_type: 'government_policy' as const,
          url: 'https://www.spaceforce.mil/Portals/2/Documents/Commercial_Space_Strategy.pdf',
        },
      ],
    };
    await saveProjectExternalScanBatch(db, created.project.id, [item], AI);
    await saveProjectExternalScanBatch(
      db,
      created.project.id,
      [{ ...item, url: 'https://www.csis.org/analysis/space-threat-assessment-2025/' }],
      AI,
    );
    const learned = await listCitationPatterns(db, { origin_type: 'external_report' });
    expect(learned.length).toBe(1);

    const land = await saveProjectArtifact(
      db,
      {
        project_id: created.project.id,
        kind: 'landscape',
        content_md: '# 版图',
        content_json: { coverage: 'ok' },
      },
      AI,
    );
    expect(land.artifact.kind).toBe('landscape');
  });

  it('裸域名黑名单与停用后的 blocked 规则仍能在入账/体检阶段阻断', async () => {
    const db = new MemoryD1() as unknown as D1Database;
    const fa = (await findJournalByName(db, '外交评论'))!;
    const proj = await createWritingProject(db, { direction: '太空威慑与商业星座治理', target_journal_ids: [fa.id] }, USER);
    await saveProjectArtifact(
      db,
      {
        project_id: proj.project.id,
        kind: 'outline',
        content_md: '# 结构',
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

    await expect(
      addEvidence(
        db,
        proj.project.id,
        {
          kind: 'other',
          section_key: 's1_intro',
          claim_or_summary: '非权威股票网站估值',
          source_citation: 'SpaceX Valuation, spacexstock.com/data',
        },
        USER,
      ),
    ).rejects.toThrow(DomainValidationError);

    await (db as unknown as MemoryD1)
      .prepare(
        `INSERT INTO evidence_items (id, project_id, code, kind, section_key, exact_quote_verified, claim_or_summary, source_citation, formatted_citations, bib_json, status, warnings, created_by, created_at, updated_at)
         VALUES ('ev_legacy_blocked', ?, 'E1', 'other', 's1_intro', 0, '旧传闻', 'Rumor post https://spacexstock.com/post/1', '{}', '{}', 'unverified_external', '[]', 'user', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z')`,
      )
      .bind(proj.project.id)
      .run();
    await saveProjectArtifact(
      db,
      {
        project_id: proj.project.id,
        kind: 'section_draft',
        section_key: 's1_intro',
        content_md: '## 一、问题的提出\n\n部分未经证实的网络说法缺乏依据[[E1]]。',
        content_json: { heading: '一、问题的提出' },
      },
      USER,
    );
    await updateTrustedSource(db, 'ts_051', { enabled: false }, USER);
    const lint = await lintManuscript(db, proj.project.id);
    expect(lint.issues.some((i) => i.severity === 'blocker' && i.code === 'blocked_external_source')).toBe(true);
  });
});
