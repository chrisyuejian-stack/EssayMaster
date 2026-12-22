// 提取逻辑回归测试。夹具 PDF 不入 Git：
//   python3 scripts/make-test-pdf.py /tmp/em-test.pdf   （需 reportlab、pillow、Noto CJK 字体）
//   EM_TEST_PDF=/tmp/em-test.pdf npm test
// 也可把真实知网 PDF 路径设为 EM_REAL_PDF，打印提取结果供人工检查。
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll } from 'vitest';
import * as pdfjs from 'pdfjs-dist';
import { cleanExtractedText, extractPdf, type ExtractResult } from '../src/lib/extract';
import { detectMeta } from '../src/lib/metadata';
import type { Journal } from '../src/api';

describe('方正书版/知网排版空格清理', () => {
  it('清除汉字与中文标点间的拉宽字距空格，保留多作者单空格', () => {
    expect(cleanExtractedText('话 语 既 能 体 现 国 际 秩 序 的 现 状，也 可 以 改 造 国 际 秩 序。')).toBe(
      '话语既能体现国际秩序的现状，也可以改造国际秩序。',
    );
    expect(cleanExtractedText('张三  李四')).toBe('张三 李四');
    expect(cleanExtractedText('（ ＣＥＬＡＣ ）')).toBe('（CELAC）');
    expect(cleanExtractedText('D815. 5')).toBe('D815.5');
  });

  it('修复被空格或全角符号打断的 URL 与 DOI', () => {
    expect(
      cleanExtractedText('https: / / www. whitehouse. gov / briefings-statements / 2025 / 05 / report. shtml。'),
    ).toBe('https://www.whitehouse.gov/briefings-statements/2025/05/report.shtml。');
    expect(
      cleanExtractedText('https：／／ www． whitehouse． gov ／ wp － content ／ uploads ／ 2025． pdf，访问时间：2026年。'),
    ).toBe('https://www.whitehouse.gov/wp-content/uploads/2025.pdf，访问时间：2026年。');
    expect(cleanExtractedText('DOI：10. 16502 / j. cnki. 11-3404 / d. 2026. 04. 010')).toBe(
      'DOI：10.16502/j.cnki.11-3404/d.2026.04.010',
    );
  });
});

const pdfjsRoot = fileURLToPath(new URL('../../node_modules/pdfjs-dist/', import.meta.url));
pdfjs.GlobalWorkerOptions.workerSrc = new URL('../../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;

async function extractFile(path: string): Promise<ExtractResult> {
  const data = new Uint8Array(readFileSync(path));
  const task = pdfjs.getDocument({
    data,
    cMapUrl: `${pdfjsRoot}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${pdfjsRoot}standard_fonts/`,
  } as Parameters<typeof pdfjs.getDocument>[0]);
  const doc = await task.promise;
  try {
    return await extractPdf(doc as never);
  } finally {
    await task.destroy();
  }
}

const journals = [
  { id: 'j-wep', name_zh: '世界经济与政治', name_en: 'World Economics and Politics', language: 'zh', tier: 'CSSCI' },
  { id: 'j-fa', name_zh: '外交评论', name_en: 'Foreign Affairs Review', language: 'zh', tier: 'CSSCI' },
] as Journal[];

const fixture = process.env.EM_TEST_PDF;

describe.skipIf(!fixture || !existsSync(fixture))('合成知网版式 PDF', () => {
  let r: ExtractResult;
  beforeAll(async () => {
    r = await extractFile(fixture!);
  });

  it('逐页提取并推算页码偏移', () => {
    expect(r.page_count).toBe(4);
    expect(r.offset.value).toBe(44);
    expect(r.pages.map((p) => p.detected_page_number).slice(0, 3)).toEqual([45, 46, 47]);
  });

  it('去除知网水印与页眉', () => {
    for (const p of r.pages) {
      expect(p.body_text).not.toMatch(/www\.cnki\.net|Electronic Publishing/i);
      expect(p.body_text).not.toContain('世界经济与政治 2024');
    }
  });

  it('分离页下注', () => {
    const [p1, p2] = r.pages;
    expect(p1!.footnote_text).toContain('国家社会科学基金');
    expect(p1!.body_text).not.toContain('国家社会科学基金');
    expect(p2!.footnote_text).toContain('Neoclassical Realism');
    expect(p2!.body_text).toContain('二、既有研究及其不足');
  });

  it('双栏页先左栏后右栏，且分离单侧栏底页下注', () => {
    const p3 = r.pages[2]!;
    const t = p3.body_text;
    const a = t.indexOf('三、理论框架');
    const b = t.indexOf('四、案例检验');
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThan(a);
    expect(p3.footnote_text).toContain('双栏页右栏底部注释');
    expect(p3.body_text).not.toContain('双栏页右栏底部注释');
  });

  it('纯图像页标记为 empty（触发 OCR）', () => {
    expect(r.pages[3]!.quality).toBe('empty');
    expect(r.pages.slice(0, 3).every((p) => p.quality === 'ok')).toBe(true);
  });

  it('识别首页题录', () => {
    const m = detectMeta(r, journals);
    expect(m.title).toBe('结构压力、认知框架与战略选择');
    expect(m.subtitle).toContain('中等强国');
    expect(m.authors.map((a) => a.name)).toEqual(['张三', '李四']);
    expect(m.journal_id).toBe('j-wep');
    expect(m.pub_year).toBe(2024);
    expect(m.doi).toBe('10.19422/j.cnki.wep.2024.05.003');
    expect(m.keywords).toEqual(['新古典现实主义', '对冲', '战略选择', '认知框架']);
    expect(m.abstract).toMatch(/^冷战结束以来/);
    expect(m.language).toBe('zh');
  });
});

const real = process.env.EM_REAL_PDF;
describe.skipIf(!real || !existsSync(real))('真实 PDF（人工检查）', () => {
  it('打印提取结果', async () => {
    const r = await extractFile(real!);
    const m = detectMeta(r, journals);
    console.log(JSON.stringify({ meta: m, offset: r.offset }, null, 2));
    for (const p of r.pages.slice(0, 3)) {
      console.log(`\n=== PDF 第 ${p.pdf_page} 页 (印刷 ${p.detected_page_number}, ${p.quality}) ===\n${p.body_text.slice(0, 600)}\n--- 注 ---\n${p.footnote_text.slice(0, 300)}`);
    }
    expect(r.page_count).toBeGreaterThan(0);
  });
});
