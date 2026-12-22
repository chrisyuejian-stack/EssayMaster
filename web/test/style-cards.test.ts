import { describe, expect, it } from 'vitest';
import { replacePages, type PaperRow } from '../../src/db/papers';
import {
  approveDraftStyleCardsForPaper,
  getStyleCard,
  saveStyleCardsBatch,
} from '../../src/db/style';
import { MemoryD1 } from './d1-memory';

const actor = { actor: 'user' as const, client: 'test' };

function seed(db: MemoryD1): PaperRow {
  const now = new Date().toISOString();
  db.sqlite
    .prepare(
      `INSERT INTO papers (id, file_sha256, title, authors, keywords, language, page_count, status, status_updated_at, created_at, updated_at)
       VALUES ('pp_sc', ?, '卡片论文', '[]', '[]', 'zh', 3, 'text_ready', ?, ?, ?)`,
    )
    .run('e'.repeat(64), now, now, now);
  return {
    id: 'pp_sc',
    file_sha256: 'e'.repeat(64),
    title: '卡片论文',
    title_en: null,
    subtitle: null,
    authors: [],
    journal_id: null,
    journal_name: null,
    pub_year: null,
    volume: null,
    issue: null,
    page_start: null,
    page_end: null,
    doi: null,
    clc_code: null,
    fund: null,
    keywords: [],
    abstract: null,
    language: 'zh',
    page_count: 3,
    printed_page_offset: null,
    r2_key: null,
    file_size: null,
    status: 'text_ready',
    status_updated_at: now,
    created_at: now,
    updated_at: now,
  };
}

const excerpt = '既有解释虽触及体系结构压力与国内政治因素，却未能廓清单元层次认知变量如何经由具体的传导机制塑造国家的战略选择。';

describe('style_cards 警告持久化、去重与批量认可守卫', () => {
  it('保存时写入 validation_warnings，重复 original_excerpt 不新建卡片', async () => {
    const db = new MemoryD1();
    const paper = seed(db);
    await replacePages(
      db.asD1(),
      paper.id,
      [
        { pdf_page: 1, body_text: excerpt, footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
        { pdf_page: 2, body_text: '第二页继续讨论国内动员能力如何决定战略调整的幅度与节奏。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
        { pdf_page: 3, body_text: '第三页给出案例比较并总结机制边界条件。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
      ],
      null,
      actor,
    );

    const payload = {
      section_type: 'literature_review' as const,
      abstract_skeleton: '自 2016 年以来，面对[大国竞争压力]，菲律宾并未简单选边，而是通过[制度缓冲机制]维持回旋空间。',
      original_excerpt: excerpt,
      excerpt_pdf_page: 1,
      connectors: [],
    };
    const first = await saveStyleCardsBatch(db.asD1(), paper, [payload], actor, { require_move: false });
    expect(first.saved_count).toBe(1);
    const id = first.results[0]!.id!;
    const card = await getStyleCard(db.asD1(), id);
    expect(card?.validation_warnings.length).toBeGreaterThan(0);

    const retry = await saveStyleCardsBatch(db.asD1(), paper, [payload], actor, { require_move: false });
    expect(retry.results[0]?.duplicate).toBe(true);
    expect(retry.results[0]?.id).toBe(id);
    const n = (db.sqlite.prepare('SELECT count(*) AS n FROM style_cards WHERE paper_id = ?').get(paper.id) as { n: number }).n;
    expect(n).toBe(1);
  });

  it('批量认可跳过带 validation_warnings 的草稿', async () => {
    const db = new MemoryD1();
    const paper = seed(db);
    await replacePages(
      db.asD1(),
      paper.id,
      [{ pdf_page: 1, body_text: excerpt, footnote_text: '', text_source: 'pdfjs', quality: 'ok' }],
      null,
      actor,
    );
    paper.page_count = 1;
    const warned = await saveStyleCardsBatch(
      db.asD1(),
      paper,
      [
        {
          section_type: 'introduction',
          abstract_skeleton: '面对[外部压力]，菲律宾通过[制度缓冲机制]维持战略回旋空间。',
          original_excerpt: excerpt,
          excerpt_pdf_page: 1,
          connectors: [],
        },
      ],
      { actor: 'ai', client: 'mcp' },
      { require_move: false },
    );
    expect(warned.saved_count).toBe(1);
    db.sqlite.prepare("UPDATE style_cards SET validation_warnings = '[\"专名残留\"]', review_status = 'draft' WHERE id = ?").run(warned.results[0]!.id);

    const cleanId = 'sc_clean';
    const now = new Date().toISOString();
    db.sqlite
      .prepare(
        `INSERT INTO style_cards (
           id, paper_id, language, section_type, abstract_skeleton, original_excerpt, excerpt_pdf_page,
           connectors, created_by, review_status, validation_warnings, created_at, updated_at
         ) VALUES (?, 'pp_sc', 'zh', 'conclusion', '[结论]因此应当区分[机制]与[结果]。', ?, 1, '[]', 'ai', 'draft', '[]', ?, ?)`,
      )
      .run(cleanId, excerpt + '（干净卡片占位，不参与摘录核验）', now, now);

    const res = await approveDraftStyleCardsForPaper(db.asD1(), paper.id, actor);
    expect(res.skipped).toBe(1);
    expect(res.approved).toBe(1);
    expect((await getStyleCard(db.asD1(), warned.results[0]!.id!))?.review_status).toBe('draft');
    expect((await getStyleCard(db.asD1(), cleanId))?.review_status).toBe('approved');
  });

  it('excerpt_not_found 时报告其他页命中位置', async () => {
    const db = new MemoryD1();
    const paper = seed(db);
    await replacePages(
      db.asD1(),
      paper.id,
      [
        { pdf_page: 1, body_text: '第一页只讨论问题的提出与研究设计安排。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
        { pdf_page: 2, body_text: '第二页继续铺垫文献争论。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
        { pdf_page: 3, body_text: excerpt, footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
      ],
      null,
      actor,
    );
    const res = await saveStyleCardsBatch(
      db.asD1(),
      paper,
      [
        {
          section_type: 'introduction',
          abstract_skeleton: '既有解释虽触及[结构压力]，却未能廓清[认知机制]如何塑造[战略选择]。',
          original_excerpt: excerpt,
          excerpt_pdf_page: 1,
          connectors: [],
        },
      ],
      actor,
      { require_move: false },
    );
    expect(res.results[0]?.ok).toBe(false);
    expect(res.results[0]?.code).toBe('excerpt_not_found');
    expect(res.results[0]?.found_pdf_page).toBe(3);
    expect(res.results[0]?.found_in).toBe('body');
  });
});
