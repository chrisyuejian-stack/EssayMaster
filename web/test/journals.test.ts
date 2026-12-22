import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractMetaWithDeepSeek, triagePaperWithDeepSeek } from '../../src/ai/deepseek';
import {
  findJournalByName,
  findOrCreateJournal,
  listJournals,
  resolveJournal,
} from '../../src/db/journals';
import { createPaper, getPaper, replacePages } from '../../src/db/papers';
import type { Env } from '../../src/env';
import { MemoryD1 } from './d1-memory';

const AI = { actor: 'ai' as const, client: 'deepseek', model: 'deepseek-v4-pro:max' };
const USER = { actor: 'user' as const, client: 'web' };

function dsEnv(db: D1Database): Env {
  return {
    DB: db,
    PAPERS: {} as R2Bucket,
    ASSETS: {} as Fetcher,
    ADMIN_USERNAME: 'admin',
    ADMIN_PASSWORD_HASH: 'x',
    SESSION_SECRET: 'test-session-secret-value-32bytes!!',
    DEEPSEEK_API_KEY: 'test-key',
  };
}

function mockDeepSeekJson(payload: unknown) {
  const sse =
    `data: ${JSON.stringify({ choices: [{ delta: { content: JSON.stringify(payload) } }] })}\n\n` + `data: [DONE]\n\n`;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })),
  );
}

async function journalCount(db: D1Database): Promise<number> {
  return (await db.prepare('SELECT count(*) AS n FROM journals').first<{ n: number }>())?.n ?? 0;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('期刊匹配与自动登记', () => {
  it('按书名号、空白、全半角与英文大小写匹配已有期刊', async () => {
    const db = new MemoryD1().asD1();
    const wep = await findJournalByName(db, '《世界经济与政治》');
    expect(wep?.id).toBe('jn_zh_001');

    const spaced = await findJournalByName(db, '  世界经济与政治  ');
    expect(spaced?.id).toBe('jn_zh_001');

    const en = await findJournalByName(db, 'international organization');
    expect(en?.id).toBe('jn_en_001');

    const fullwidth = await findJournalByName(db, 'Ｉｎｔｅｒｎａｔｉｏｎａｌ　Ｓｅｃｕｒｉｔｙ');
    expect(fullwidth?.id).toBe('jn_en_002');

    const byEnglishName = await findJournalByName(db, 'World Economics and Politics');
    expect(byEnglishName?.id).toBe('jn_zh_001');
  });

  it('自动登记新的中文与英文期刊，并在再次调用时复用而不产生重复', async () => {
    const db = new MemoryD1().asD1();
    const before = await journalCount(db);

    const zh = await findOrCreateJournal(db, { name: '《探索与争鸣》', language: 'zh', tier: 'CSSCI' }, AI);
    expect(zh?.created).toBe(true);
    expect(zh?.journal.name_zh).toBe('探索与争鸣');
    expect(zh?.journal.language).toBe('zh');
    expect(zh?.journal.tier).toBe('CSSCI');

    const zhAgain = await findOrCreateJournal(db, { name: '探索与争鸣' }, AI);
    expect(zhAgain?.created).toBe(false);
    expect(zhAgain?.journal.id).toBe(zh?.journal.id);

    const en = await findOrCreateJournal(
      db,
      { name: 'Review of International Studies', name_en: 'Review of International Studies', language: 'en', tier: 'SSCI' },
      AI,
    );
    expect(en?.created).toBe(true);
    expect(en?.journal.language).toBe('en');
    expect(en?.journal.name_en).toBe('Review of International Studies');

    const enAgain = await findOrCreateJournal(db, { name: 'review of international studies' }, AI);
    expect(enAgain?.created).toBe(false);
    expect(enAgain?.journal.id).toBe(en?.journal.id);

    expect(await journalCount(db)).toBe(before + 2);
  });

  it('忽略空刊名与未知/unknown/N/A 等占位名', async () => {
    const db = new MemoryD1().asD1();
    const before = await journalCount(db);
    for (const name of ['', '   ', '未知', 'unknown', 'N/A', 'n/a', '无', 'null']) {
      expect(await findOrCreateJournal(db, { name }, USER)).toBeNull();
      expect(await findJournalByName(db, name)).toBeNull();
    }
    const resolved = await resolveJournal(db, { name: '未知' }, AI);
    expect(resolved.journal).toBeNull();
    expect(resolved.created).toBe(false);
    expect(await journalCount(db)).toBe(before);
  });
});

describe('DeepSeek 题录抽取与分拣自动登记期刊', () => {
  it('题录抽取遇到未登记中文期刊时自动入库并回填 journal_id', async () => {
    const mem = new MemoryD1();
    const db = mem.asD1();
    mockDeepSeekJson({
      title: '测试论文标题',
      authors: [{ name: '张三' }],
      journal_id: null,
      journal_hint: '《国际政治科学学报》',
      journal_name_en: null,
      journal_tier: 'OTHER',
      language: 'zh',
      keywords: [],
    });

    const result = await extractMetaWithDeepSeek(dsEnv(db), {
      page_count: 1,
      sample_pages: [{ pdf_page: 1, body_text: '国际政治科学学报 2024 年第 1 期' }],
    });

    expect(result.journal_created).toBe(true);
    expect(result.meta.journal_created).toBe(true);
    expect(result.meta.journal_id).toBeTruthy();
    expect(result.meta.journal_name).toBe('国际政治科学学报');
    const stored = await findJournalByName(db, '国际政治科学学报');
    expect(stored?.id).toBe(result.meta.journal_id);

    mockDeepSeekJson({
      title: '测试论文标题',
      authors: [{ name: '张三' }],
      journal_id: null,
      journal_hint: '国际政治科学学报',
      language: 'zh',
      keywords: [],
    });
    const again = await extractMetaWithDeepSeek(dsEnv(db), {
      page_count: 1,
      sample_pages: [{ pdf_page: 1, body_text: '国际政治科学学报' }],
    });
    expect(again.journal_created).toBe(false);
    expect(again.meta.journal_id).toBe(result.meta.journal_id);
  });

  it('题录抽取优先复用已有期刊，即使刊名带书名号或英文大小写不同', async () => {
    const db = new MemoryD1().asD1();
    mockDeepSeekJson({
      title: '话语政治',
      authors: [{ name: '王婉潞' }],
      journal_id: null,
      journal_hint: '《世界经济与政治》',
      language: 'zh',
      keywords: [],
    });
    const zh = await extractMetaWithDeepSeek(dsEnv(db), {
      page_count: 1,
      sample_pages: [{ pdf_page: 1, body_text: '世界经济与政治' }],
    });
    expect(zh.journal_created).toBe(false);
    expect(zh.meta.journal_id).toBe('jn_zh_001');

    mockDeepSeekJson({
      title: 'Alliance Politics',
      authors: [{ name: 'Alex' }],
      journal_id: null,
      journal_hint: 'international organization',
      language: 'en',
      keywords: [],
    });
    const en = await extractMetaWithDeepSeek(dsEnv(db), {
      page_count: 1,
      sample_pages: [{ pdf_page: 1, body_text: 'International Organization' }],
    });
    expect(en.journal_created).toBe(false);
    expect(en.meta.journal_id).toBe('jn_en_001');
  });

  it('分拣时为尚未归属期刊的论文自动登记英文新刊并写回 journal_id', async () => {
    const db = new MemoryD1().asD1();
    const paperId = await createPaper(
      db,
      {
        title: 'A New Journal Paper',
        sha256: 'a'.repeat(64),
        file_size: 100,
        page_count: 1,
        journal_id: null,
        language: 'en',
      },
      USER,
    );
    await replacePages(
      db,
      paperId,
      [{ pdf_page: 1, body_text: 'Abstract This paper studies institutional change.', footnote_text: '', text_source: 'pdfjs', quality: 'ok' }],
      null,
      USER,
    );

    mockDeepSeekJson({
      core_question: 'Why do institutions persist?',
      core_argument: 'Because switching costs dominate.',
      research_design: 'Single case study.',
      contributions: ['Shows persistence mechanisms'],
      limitations: 'One case.',
      section_outline: [{ heading: 'Introduction', section_type: 'introduction', pdf_page_start: 1, pdf_page_end: 1 }],
      tags: [
        { facet: 'subfield', name: '国际关系理论' },
        { facet: 'methodology', name: '单案例研究' },
      ],
      proposed_terms: [],
      journal_name: 'Journal of International Affairs Research',
      journal_name_en: 'Journal of International Affairs Research',
      journal_language: 'en',
      journal_tier: 'SSCI',
    });

    const before = await journalCount(db);
    const triage = await triagePaperWithDeepSeek(dsEnv(db), paperId);
    expect(triage.journal_created).toBe(true);
    expect(triage.journal_name).toBe('Journal of International Affairs Research');
    expect(triage.journal_id).toBeTruthy();
    expect(await journalCount(db)).toBe(before + 1);

    const paper = await getPaper(db, paperId);
    expect(paper?.journal_id).toBe(triage.journal_id);
    expect(paper?.journal_name).toBe('Journal of International Affairs Research');

    const listed = await listJournals(db);
    expect(listed.some((j) => j.id === triage.journal_id)).toBe(true);
  });

  it('纠正张冠李戴的 journal_id 并兼容非标准 journal_tier 字符串，同时保留带副刊名的正确匹配', async () => {
    const db = new MemoryD1().asD1();

    // 模型误填“国际安全研究”的 id，但 journal_hint 实为“国家安全研究”，且 tier 写成“CSSCI扩展版”
    mockDeepSeekJson({
      title: '总体国家安全观视域研究',
      authors: [{ name: '李四' }],
      journal_id: 'jn_zh_006',
      journal_hint: '国家安全研究',
      journal_tier: 'CSSCI扩展版',
      language: '中文',
      keywords: [],
    });
    const created = await extractMetaWithDeepSeek(dsEnv(db), {
      page_count: 1,
      sample_pages: [{ pdf_page: 1, body_text: '国家安全研究 2026年第1期' }],
    });
    expect(created.journal_created).toBe(true);
    expect(created.meta.journal_id).not.toBe('jn_zh_006');
    expect(created.meta.journal_name).toBe('国家安全研究');
    const saved = await findJournalByName(db, '国家安全研究');
    expect(saved?.tier).toBe('CSSCI_EXT');

    // 刊头带括号副标题“外交评论（外交学院学报）”且 id 为 jn_zh_002 时，不误建重复新刊
    mockDeepSeekJson({
      title: '大国外交战略研究',
      authors: [{ name: '王五' }],
      journal_id: 'jn_zh_002',
      journal_hint: '外交评论（外交学院学报）',
      journal_tier: 'CSSCI源刊',
      language: 'zh',
      keywords: [],
    });
    const matched = await extractMetaWithDeepSeek(dsEnv(db), {
      page_count: 1,
      sample_pages: [{ pdf_page: 1, body_text: '外交评论（外交学院学报）' }],
    });
    expect(matched.journal_created).toBe(false);
    expect(matched.meta.journal_id).toBe('jn_zh_002');
  });
});
