import { describe, expect, it } from 'vitest';
import { searchFulltext } from '../../src/db/search';
import { listTheoryModels } from '../../src/db/theory';
import { MemoryD1 } from './d1-memory';

function seedSearchCorpus(db: MemoryD1) {
  const now = new Date().toISOString();
  db.sqlite
    .prepare(
      `INSERT INTO papers (id, file_sha256, title, authors, keywords, language, page_count, pub_year, status, status_updated_at, created_at, updated_at)
       VALUES ('pp_a', ?, '论文甲', '[]', '[]', 'zh', 2, 2020, 'text_ready', ?, ?, ?),
              ('pp_b', ?, '论文乙', '[]', '[]', 'zh', 1, 2024, 'text_ready', ?, ?, ?)`,
    )
    .run('b'.repeat(64), now, now, now, 'c'.repeat(64), now, now, now);
  db.sqlite
    .prepare(
      `INSERT INTO paper_pages (paper_id, pdf_page, printed_page, body_text, footnote_text, text_source, quality) VALUES
       ('pp_a', 1, '1', '地区均势正在发生变化，制衡联盟随之重组。体系层次的制度安排同样受到影响。', '', 'pdfjs', 'ok'),
       ('pp_a', 2, '2', '均势均势均势 这一页多次出现短词以便检验排序。', '', 'pdfjs', 'ok'),
       ('pp_b', 1, '1', '霸权护持与威慑信号构成另一组机制，联盟政治仍是核心议题。', '', 'pdfjs', 'ok')`,
    )
    .run();
}

describe('searchFulltext 混合词长与短词回退排序', () => {
  it('长词走 FTS，短词在候选集上继续 LIKE 过滤', async () => {
    const db = new MemoryD1();
    seedSearchCorpus(db);
    const mixed = await searchFulltext(db.asD1(), '制衡联盟 均势');
    expect(mixed.mode).toBe('fts');
    expect(mixed.hits.length).toBeGreaterThan(0);
    expect(mixed.hits.every((h) => h.paper_id === 'pp_a')).toBe(true);

    const shortOnly = await searchFulltext(db.asD1(), '均势');
    expect(shortOnly.mode).toBe('like');
    expect(shortOnly.hits[0]?.paper_id).toBe('pp_a');
    expect(shortOnly.hits[0]?.pdf_page).toBe(2);
  });
});

describe('theory_models_fts 与多词检索', () => {
  it('按空白拆词，长词走 FTS，短词叠加 LIKE', async () => {
    const db = new MemoryD1();
    const now = new Date().toISOString();
    db.sqlite
      .prepare(
        `INSERT INTO papers (id, file_sha256, title, authors, keywords, language, page_count, status, status_updated_at, created_at, updated_at)
         VALUES ('pp_th', ?, '对冲战略论文', '[]', '[]', 'zh', 3, 'theory_done', ?, ?, ?)`,
      )
      .run('d'.repeat(64), now, now, now);
    db.sqlite
      .prepare(
        `INSERT INTO theory_models (
           id, paper_id, label, literature_critique, independent_vars, mechanism_chain, dependent_var,
           scope_conditions, competing_explanations, empirical_cases, created_by, review_status, created_at, updated_at
         ) VALUES (
           'th_1', 'pp_th', '结构压力对冲模型', '既有联盟理论未能解释对冲幅度',
           '[{"name":"体系压力","description":"权力转移"}]',
           '[{"step":"M1","description":"认知过滤之后选择对冲","evidence_pages":[2]}]',
           '对冲强度', '适用于中等强国', '[{"explanation":"追随霸权","how_ruled_out":"案例不符"}]',
           '[]', 'user', 'draft', ?, ?
         )`,
      )
      .run(now, now);

    const long = await listTheoryModels(db.asD1(), { q: '结构压力 对冲幅度' });
    expect(long.total).toBe(1);
    expect(long.items[0]?.id).toBe('th_1');

    const mixed = await listTheoryModels(db.asD1(), { q: '结构压力 对冲' });
    expect(mixed.total).toBe(1);

    const miss = await listTheoryModels(db.asD1(), { q: '结构压力 威慑' });
    expect(miss.total).toBe(0);
  });
});
