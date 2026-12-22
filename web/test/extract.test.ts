// 提取逻辑回归测试。夹具 PDF 不入 Git：
//   python3 scripts/make-test-pdf.py /tmp/em-test.pdf   （需 reportlab、pillow、Noto CJK 字体）
//   EM_TEST_PDF=/tmp/em-test.pdf npm test
// 也可把真实知网 PDF 路径设为 EM_REAL_PDF，打印提取结果供人工检查。
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeAll } from 'vitest';
import * as pdfjs from 'pdfjs-dist';
import { cleanExtractedText, extractPdf, type ExtractResult } from '../src/lib/extract';
import { detectMeta, formatAuthorsForInput, parseAuthorsInput } from '../src/lib/metadata';
import { buildSamplePagesForAi } from '../src/lib/reprocess';
import { aiMetaResponseSchema } from '../../src/ai/deepseek';
import type { Journal } from '../src/api';

function makeMockPdfDoc(
  pagesSpec: {
    width?: number;
    height?: number;
    items: { str: string; x: number; y: number; w: number; size: number }[];
  }[],
) {
  return {
    numPages: pagesSpec.length,
    async getPage(n: number) {
      const spec = pagesSpec[n - 1]!;
      const width = spec.width ?? 595;
      const height = spec.height ?? 794;
      return {
        getViewport: () => ({ width, height, viewBox: [0, 0, width, height] }),
        getTextContent: async () => ({
          items: spec.items.map((it) => ({
            str: it.str,
            width: it.w,
            transform: [it.size, 0, 0, it.size, it.x, it.y],
          })),
        }),
        cleanup: () => {},
      };
    },
  };
}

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

describe('作者输入框括号深度感知解析与 DeepSeek Schema 容错', () => {
  it('保留中文单位内的顿号与英文单位内的逗号及嵌套括号', () => {
    const zh = parseAuthorsInput('高程（中国社会科学院大学副校长、教授）、张立锟（同济大学政治与国际关系学院博士生）');
    expect(zh).toEqual([
      { name: '高程', affiliation: '中国社会科学院大学副校长、教授' },
      { name: '张立锟', affiliation: '同济大学政治与国际关系学院博士生' },
    ]);
    expect(parseAuthorsInput(formatAuthorsForInput(zh))).toEqual(zh);

    const en = parseAuthorsInput(
      'Mariana Mazzucato（Professor, Science Policy Research Unit (SPRU), University of Sussex, UK）, Douglas K.R. Robinson（LISIS, France）',
    );
    expect(en).toEqual([
      {
        name: 'Mariana Mazzucato',
        affiliation: 'Professor, Science Policy Research Unit (SPRU), University of Sussex, UK',
      },
      { name: 'Douglas K.R. Robinson', affiliation: 'LISIS, France' },
    ]);
    expect(parseAuthorsInput(formatAuthorsForInput(en))).toEqual(en);
  });

  it('aiMetaResponseSchema 兼容 null 数组、字符串年份与字符串作者/关键词', () => {
    const parsedNulls = aiMetaResponseSchema.parse({
      title: '美国国家治理底层逻辑失衡及其影响',
      subtitle: null,
      authors: null,
      keywords: null,
      pub_year: '2026年',
      printed_page_offset: '21',
      language: '中文',
    });
    expect(parsedNulls.authors).toEqual([]);
    expect(parsedNulls.keywords).toEqual([]);
    expect(parsedNulls.pub_year).toBe(2026);
    expect(parsedNulls.printed_page_offset).toBe(21);
    expect(parsedNulls.language).toBe('zh');

    const parsedStrings = aiMetaResponseSchema.parse({
      title: 'NASA Low Earth Orbit Microgravity Strategy',
      authors: ['National Aeronautics and Space Administration (NASA)'],
      keywords: 'Microgravity; Low Earth Orbit, Commercial Space Stations',
      pub_year: '2024',
      language: 'English',
    });
    expect(parsedStrings.authors).toEqual([{ name: 'National Aeronautics and Space Administration (NASA)' }]);
    expect(parsedStrings.keywords).toEqual(['Microgravity', 'Low Earth Orbit', 'Commercial Space Stations']);
    expect(parsedStrings.pub_year).toBe(2024);
    expect(parsedStrings.language).toBe('en');
  });

  it('buildSamplePagesForAi 对封面极短的战略报告自动扩展前 5 页采样', () => {
    const mkPages = (p1Chars: number, total: number): ExtractResult => ({
      page_count: total,
      offset: { value: 0, votes: total, candidates: total },
      first_page_lines: [],
      pages: Array.from({ length: total }, (_, idx) => ({
        pdf_page: idx + 1,
        body_text: idx === 0 ? 'A'.repeat(p1Chars) : idx === 1 ? 'B'.repeat(80) : 'Body content '.repeat(120),
        footnote_text: '',
        text_source: 'pdfjs' as const,
        quality: 'ok' as const,
        detected_page_number: idx + 1,
        header_text: '',
      })),
    });
    expect(buildSamplePagesForAi(mkPages(45, 12)).map((p) => p.pdf_page)).toEqual([1, 2, 3, 4, 5, 11, 12]);
    expect(buildSamplePagesForAi(mkPages(2000, 12)).map((p) => p.pdf_page)).toEqual([1, 2, 3, 11, 12]);
  });
});

describe('8pt 英文双栏/表格/参考文献与中文首字下沉/外侧边注版面回归', () => {
  it('正确提取 8pt Elsevier 双栏正文，隔离首页侧栏、底部大表与文末 References 不入脚注', async () => {
    const mkColLines = (x: number, yTop: number, count: number, prefix: string, size = 8.0) =>
      Array.from({ length: count }, (_, k) => ({
        str: `${prefix} line ${k + 1} with commercial space station analysis in low Earth orbit.`,
        x,
        y: yTop - k * 11,
        w: 245,
        size,
      }));

    const mockDoc = makeMockPdfDoc([
      // Page 1: ScienceDirect banner + Title + Authors + ARTICLE INFO | ABSTRACT + 2-col 8pt body + bottom * Corresponding author
      {
        items: [
          { str: 'Contents lists available at ScienceDirect', x: 38, y: 720, w: 180, size: 7 },
          { str: 'Acta Astronautica', x: 38, y: 700, w: 160, size: 16 },
          { str: 'journal homepage: www.elsevier.com/locate/actaastro', x: 38, y: 684, w: 230, size: 7 },
          { str: 'Toward the LEO economy: Commercial stations in orbit', x: 38, y: 650, w: 430, size: 13.4 },
          { str: 'Alessandro Paravano, Brendan Rosseau', x: 38, y: 626, w: 220, size: 10.6 },
          { str: 'Politecnico di Milano, Milan, Italy', x: 38, y: 608, w: 190, size: 6.4 },
          // Left sidebar ARTICLE INFO + Keywords (x=38..130)
          { str: 'A R T I C L E   I N F O', x: 38, y: 580, w: 90, size: 7 },
          { str: 'Keywords:', x: 38, y: 564, w: 50, size: 6.4 },
          { str: 'Microgravity', x: 38, y: 552, w: 60, size: 6.4 },
          { str: 'Space debris', x: 38, y: 540, w: 60, size: 6.4 },
          { str: 'Orbital economy', x: 38, y: 528, w: 75, size: 6.4 },
          // Right ABSTRACT block (x=202..555)
          { str: 'A B S T R A C T', x: 202, y: 580, w: 70, size: 7 },
          ...Array.from({ length: 5 }, (_, k) => ({
            str: `In 2021 NASA established commercial LEO platforms for microgravity research sentence ${k + 1}.`,
            x: 202,
            y: 564 - k * 11,
            w: 350,
            size: 7.2,
          })),
          // Lower two-column 8pt body
          ...mkColLines(38, 450, 14, 'P1Left', 8.0),
          ...mkColLines(308, 450, 14, 'P1Right', 8.0),
          // Genuine page-1 bottom footnote
          { str: '* Corresponding author.', x: 42, y: 120, w: 110, size: 6.4 },
          { str: 'E-mail addresses: paravano@polimi.it (A. Paravano).', x: 42, y: 108, w: 320, size: 6.4 },
        ],
      },
      // Page 2: Upper 2-col 8pt body + lower full-width 6.4pt Table 1 with [22] citation cell
      {
        items: [
          ...mkColLines(38, 720, 15, 'P2Left', 8.0),
          ...mkColLines(308, 720, 15, 'P2Right', 8.0),
          { str: 'Table 1', x: 38, y: 515, w: 45, size: 7.2 },
          { str: 'Consortia characteristics and value streams across commercial space stations.', x: 38, y: 503, w: 340, size: 7.2 },
          { str: '[22] Axiom Space consortium partners and orbital manufacturing modules', x: 44, y: 485, w: 230, size: 6.4 },
          { str: 'Northrop Grumman Starlab partnership notes', x: 335, y: 485, w: 210, size: 6.4 },
          { str: '[24] Blue Origin Orbital Reef commercial research park', x: 44, y: 470, w: 230, size: 6.4 },
          { str: 'Nanoracks and Voyager Space operations', x: 335, y: 470, w: 210, size: 6.4 },
        ],
      },
      // Page 3: Pure 2-col 8pt body + References start in right column
      {
        items: [
          ...mkColLines(38, 720, 30, 'P3Left', 8.0),
          ...mkColLines(308, 720, 12, 'P3Right', 8.0),
          { str: 'References', x: 308, y: 560, w: 60, size: 8.5 },
          ...Array.from({ length: 12 }, (_, k) => ({
            str: `[${k + 1}] Author ${k + 1}, Commercial space stations in LEO, Acta Astronautica (2024).`,
            x: 308,
            y: 540 - k * 12,
            w: 245,
            size: 6.4,
          })),
        ],
      },
      // Page 4: Continuation of 6.4pt References across entire page
      {
        items: [
          ...Array.from({ length: 25 }, (_, k) => ({
            str: `[${k + 13}] Reference entry ${k + 13} on orbital economics, Space Policy (2023).`,
            x: 38,
            y: 720 - k * 12,
            w: 245,
            size: 6.4,
          })),
          ...Array.from({ length: 25 }, (_, k) => ({
            str: `[${k + 38}] Reference entry ${k + 38} on public-private partnerships, Research Policy (2022).`,
            x: 308,
            y: 720 - k * 12,
            w: 245,
            size: 6.4,
          })),
        ],
      },
    ]);

    const res = await extractPdf(mockDoc as never);
    // Page 1: ARTICLE INFO keywords do not interleave into ABSTRACT; only * Corresponding author is in footnote_text
    expect(res.pages[0]!.body_text).toContain('In 2021 NASA established commercial LEO platforms for microgravity research sentence 1.');
    expect(res.pages[0]!.body_text).not.toContain('Keywords: In 2021');
    expect(res.pages[0]!.footnote_text).toContain('* Corresponding author.');
    expect(res.pages[0]!.footnote_text).toContain('E-mail addresses:');
    expect(res.pages[0]!.footnote_text).not.toContain('In 2021 NASA');

    // Page 2: Upper 2-col does not interleave Left & Right; Table 1 stays 100% in body_text
    const p2Body = res.pages[1]!.body_text;
    expect(p2Body.indexOf('P2Left line 10')).toBeLessThan(p2Body.indexOf('P2Right line 1'));
    expect(p2Body).toContain('[22] Axiom Space');
    expect(res.pages[1]!.footnote_text).toBe('');

    // Pages 3 & 4: References stay 100% in body_text, zero in footnote_text
    expect(res.pages[2]!.body_text).toContain('[1] Author 1');
    expect(res.pages[2]!.footnote_text).toBe('');
    expect(res.pages[3]!.body_text).toContain('[13] Reference entry 13');
    expect(res.pages[3]!.body_text).toContain('[38] Reference entry 38');
    expect(res.pages[3]!.footnote_text).toBe('');

    // Local detectMeta skips "Acta Astronautica" masthead and parses paper title + subtitle
    const meta = detectMeta(res, []);
    expect(meta.title).toBe('Toward the LEO economy');
    expect(meta.subtitle).toBe('Commercial stations in orbit');
    expect(meta.journal_hint).toBe('Acta Astronautica');
    expect(meta.authors.map((a) => a.name)).toEqual(['Alessandro Paravano', 'Brendan Rosseau']);
    expect(meta.keywords).toContain('Microgravity');
    expect(meta.abstract).toContain('In 2021 NASA established');
  });

  it('正确归位中文双栏首字下沉，并将页面外侧小字号边注剥离进页下注', async () => {
    const mockDoc = makeMockPdfDoc([
      {
        height: 808,
        items: [
          // Left body column with 26.6pt drop-cap "底" spanning first 2 lines
          { str: '层逻辑指的是对客观事物发展背', x: 154, y: 694, w: 142, size: 10 },
          { str: '底', x: 127, y: 680, w: 26.6, size: 26.6 },
          { str: '后因果关系和运行机理的基本认', x: 154, y: 678, w: 142, size: 10 },
          { str: '知，国家治理的底层逻辑至关重要。', x: 108, y: 661, w: 188, size: 10 },
          ...Array.from({ length: 12 }, (_, k) => ({
            str: `左栏正文第${k + 4}行持续讨论国家治理逻辑与制度能力。`,
            x: 108,
            y: 644 - k * 17,
            w: 188,
            size: 10,
          })),
          // Right column with 13pt Title + 8pt Author bio + 10pt continuation body
          { str: '美国国家治理底层逻辑失衡及其影响', x: 326, y: 675, w: 208, size: 13 },
          { str: '贾庆国，全国政协常委，北京大学国际关系学院教授', x: 338, y: 646, w: 184, size: 8 },
          ...Array.from({ length: 12 }, (_, k) => ({
            str: `右栏正文第${k + 1}行深入剖析市场竞争与权力制衡异化。`,
            x: 313,
            y: 612 - k * 17,
            w: 235,
            size: 10,
          })),
          // Outer-left narrow margin-note strip (x=33..92, size=8)
          { str: '①阚静文：《特', x: 33, y: 610, w: 58, size: 8 },
          { str: '朗普执政一年间》，', x: 33, y: 596, w: 58, size: 8 },
          { str: '2026年1月20日。', x: 33, y: 582, w: 58, size: 8 },
        ],
      },
    ]);

    const res = await extractPdf(mockDoc as never);
    expect(res.pages[0]!.body_text).toContain('底层逻辑指的是对客观事物发展背后因果关系和运行机理的基本认知');
    expect(res.pages[0]!.body_text).not.toContain('阚静文');
    expect(res.pages[0]!.footnote_text).toContain('①阚静文');

    const meta = detectMeta(res, []);
    expect(meta.title).toBe('美国国家治理底层逻辑失衡及其影响');
    expect(meta.authors).toEqual([{ name: '贾庆国' }]);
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
