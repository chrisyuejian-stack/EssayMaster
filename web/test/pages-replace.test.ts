import { describe, expect, it } from 'vitest';
import { replacePages } from '../../src/db/papers';
import { saveStyleCardsBatch, reverifyStyleCardsForPaper, getStyleCard } from '../../src/db/style';
import type { PaperRow } from '../../src/db/papers';
import { printedPageForUpload } from '../src/lib/reprocess';
import { MemoryD1 } from './d1-memory';

const actor = { actor: 'user' as const, client: 'test' };

function seedPaper(db: MemoryD1, id = 'pp_test'): PaperRow {
  const now = new Date().toISOString();
  db.sqlite
    .prepare(
      `INSERT INTO papers (id, file_sha256, title, authors, keywords, language, page_count, status, status_updated_at, created_at, updated_at)
       VALUES (?, ?, '测试论文', '[]', '[]', 'zh', 2, 'text_ready', ?, ?, ?)`,
    )
    .run(id, 'a'.repeat(64), now, now, now);
  return {
    id,
    file_sha256: 'a'.repeat(64),
    title: '测试论文',
    title_en: null,
    subtitle: null,
    authors: [],
    journal_id: null,
    journal_name: null,
    pub_year: 2024,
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
    page_count: 2,
    printed_page_offset: 10,
    r2_key: null,
    file_size: null,
    status: 'text_ready',
    status_updated_at: now,
    created_at: now,
    updated_at: now,
  };
}

describe('per-page printed_page 映射', () => {
  it('优先使用该页识别页码，仅在缺失时回退 offset', () => {
    expect(printedPageForUpload(86, 3, 10)).toBe('86');
    expect(printedPageForUpload(null, 3, 10)).toBe('13');
    expect(printedPageForUpload(null, 3, null)).toBeUndefined();
  });
});

describe('atomic replacePages 与 manual 页保留', () => {
  it('UPSERT 写入且默认不覆盖 text_source=manual 的页面', async () => {
    const db = new MemoryD1();
    seedPaper(db);
    db.sqlite
      .prepare(
        `INSERT INTO paper_pages (paper_id, pdf_page, printed_page, body_text, footnote_text, text_source, quality)
         VALUES ('pp_test', 1, '11', '人工修订正文内容足够长用于保留', '', 'manual', 'ok'),
                ('pp_test', 2, '12', '旧的第二页', '', 'pdfjs', 'ok'),
                ('pp_test', 3, '13', '将被删除的多余页', '', 'pdfjs', 'ok')`,
      )
      .run();

    const result = await replacePages(
      db.asD1(),
      'pp_test',
      [
        { pdf_page: 1, printed_page: '99', body_text: '机器重提取不应覆盖人工页', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
        { pdf_page: 2, printed_page: '86', body_text: '新的第二页正文', footnote_text: '注', text_source: 'pdfjs', quality: 'ok' },
      ],
      10,
      actor,
    );
    expect(result.preserved_manual).toBe(1);

    const p1 = db.sqlite.prepare('SELECT body_text, printed_page, text_source FROM paper_pages WHERE paper_id = ? AND pdf_page = 1').get('pp_test') as {
      body_text: string;
      printed_page: string;
      text_source: string;
    };
    expect(p1.text_source).toBe('manual');
    expect(p1.body_text).toContain('人工修订');
    expect(p1.printed_page).toBe('11');

    const p2 = db.sqlite.prepare('SELECT body_text, printed_page FROM paper_pages WHERE paper_id = ? AND pdf_page = 2').get('pp_test') as {
      body_text: string;
      printed_page: string;
    };
    expect(p2.body_text).toBe('新的第二页正文');
    expect(p2.printed_page).toBe('86');

    const leftover = db.sqlite.prepare('SELECT pdf_page FROM paper_pages WHERE paper_id = ? AND pdf_page = 3').get('pp_test');
    expect(leftover).toBeUndefined();
  });

  it('overwrite_manual=true 时覆盖人工页', async () => {
    const db = new MemoryD1();
    seedPaper(db);
    db.sqlite
      .prepare(
        `INSERT INTO paper_pages (paper_id, pdf_page, printed_page, body_text, footnote_text, text_source, quality)
         VALUES ('pp_test', 1, '11', '人工修订', '', 'manual', 'ok')`,
      )
      .run();
    await replacePages(
      db.asD1(),
      'pp_test',
      [{ pdf_page: 1, printed_page: '11', body_text: '覆盖后的正文', footnote_text: '', text_source: 'pdfjs', quality: 'ok' }],
      10,
      actor,
      { overwrite_manual: true },
    );
    const p1 = db.sqlite.prepare('SELECT body_text, text_source FROM paper_pages WHERE pdf_page = 1').get() as { body_text: string; text_source: string };
    expect(p1.body_text).toBe('覆盖后的正文');
    expect(p1.text_source).toBe('pdfjs');
  });
});

describe('重提取后复核 style_cards', () => {
  it('原文失配的卡片退回草稿并写入 validation_warnings', async () => {
    const db = new MemoryD1();
    const paper = seedPaper(db);
    await replacePages(
      db.asD1(),
      paper.id,
      [
        {
          pdf_page: 1,
          printed_page: '11',
          body_text: '既有解释虽触及体系结构压力与国内政治因素，却未能廓清单元层次认知变量如何经由具体的传导机制塑造国家的战略选择。',
          footnote_text: '',
          text_source: 'pdfjs',
          quality: 'ok',
        },
        { pdf_page: 2, printed_page: '12', body_text: '第二页讨论战略调整的幅度与国内动员能力之间的关系。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
      ],
      10,
      actor,
    );
    const saved = await saveStyleCardsBatch(
      db.asD1(),
      paper,
      [
        {
          section_type: 'introduction',
          abstract_skeleton: '既有解释虽触及[宏观结构压力]，却未能廓清[单元认知机制]如何塑造[战略选择]。',
          original_excerpt: '既有解释虽触及体系结构压力与国内政治因素，却未能廓清单元层次认知变量如何经由具体的传导机制塑造国家的战略选择。',
          excerpt_pdf_page: 1,
          connectors: [],
        },
      ],
      actor,
      { require_move: false },
    );
    expect(saved.saved_count).toBe(1);
    const cardId = saved.results[0]!.id!;
    db.sqlite.prepare("UPDATE style_cards SET review_status = 'approved' WHERE id = ?").run(cardId);

    await replacePages(
      db.asD1(),
      paper.id,
      [
        { pdf_page: 1, printed_page: '11', body_text: '重提取后第一页正文已经完全改写，不再包含原先摘录的示范句。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
        { pdf_page: 2, printed_page: '12', body_text: '第二页讨论战略调整的幅度与国内动员能力之间的关系。', footnote_text: '', text_source: 'pdfjs', quality: 'ok' },
      ],
      10,
      actor,
    );
    const summary = await reverifyStyleCardsForPaper(db.asD1(), paper.id, 2);
    expect(summary.reverified).toBe(1);
    expect(summary.stale).toBe(1);
    const card = await getStyleCard(db.asD1(), cardId);
    expect(card?.review_status).toBe('draft');
    expect(card?.validation_warnings.some((w) => w.includes('excerpt_stale'))).toBe(true);
  });
});
