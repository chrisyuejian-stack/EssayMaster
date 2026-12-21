// 浏览器端 PDF 文本提取：pdf.js 逐页抽取 → 去水印/页眉页脚 → 分栏重排 → 页下注分离 → 乱码检测 → 必要时 OCR。
import * as pdfjs from 'pdfjs-dist';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export type PageQuality = 'ok' | 'garbled' | 'ocr_low' | 'empty';

export interface ExtractedPage {
  pdf_page: number;
  body_text: string;
  footnote_text: string;
  text_source: 'pdfjs' | 'ocr';
  quality: PageQuality;
  /** 页眉/页脚中识别到的印刷页码 */
  detected_page_number: number | null;
  /** 页眉页脚原文（用于题录识别，不入库） */
  header_text: string;
}

export interface ExtractResult {
  page_count: number;
  pages: ExtractedPage[];
  offset: { value: number | null; votes: number; candidates: number };
  first_page_lines: { text: string; size: number; y: number }[];
}

interface Item {
  str: string;
  x: number;
  y: number;
  w: number;
  size: number;
}

interface Line {
  items: Item[];
  x: number;
  right: number;
  y: number;
  size: number;
  text: string;
}

// 强特征：整行删除。注意不能匹配 DOI 中的 "j.cnki."。
const NOISE_RE = /(China Academic Journal Electronic Publishing House|All rights reserved|www\.cnki\.net|Electronic Publishing House)/i;
// 弱特征：仅当该行很短时删除（避免误删正文中提到"中国知网"的句子）。
const WEAK_NOISE_RE = /(中国知网|知网首发|网络首发|(?<![./\w])CNKI(?![./\w]))/i;
const isNoiseLine = (text: string) => NOISE_RE.test(text) || (WEAK_NOISE_RE.test(text) && text.length <= 40);
const CJK_RE = /[\u3400-\u9fff]/;
const CJK_PUNCT_RE = /[\u3000-\u303f\uff00-\uffef“”‘’]/;

export async function openPdf(data: ArrayBuffer): Promise<{ doc: PDFDocumentProxy; close: () => Promise<void> }> {
  const base = `${location.origin}/pdfjs/`;
  const task = pdfjs.getDocument({
    data,
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    wasmUrl: `${base}wasm/`,
    iccUrl: `${base}iccs/`,
  } as Parameters<typeof pdfjs.getDocument>[0]);
  const doc = await task.promise;
  return { doc, close: () => task.destroy() };
}

// ---------------------------------------------------------------------------
// 文本拼接
// ---------------------------------------------------------------------------

const isLatinEnd = (s: string) => /[A-Za-z0-9,.;:)]$/.test(s);
const isLatinStart = (s: string) => /^[A-Za-z0-9(]/.test(s);

function joinItems(items: Item[]): string {
  let out = '';
  let prev: Item | null = null;
  for (const it of items) {
    if (prev) {
      const gap = it.x - (prev.x + prev.w);
      const big = gap > Math.max(prev.size, it.size) * 1.5;
      if ((big || (gap > prev.size * 0.25 && (isLatinEnd(out) || isLatinStart(it.str)))) && !out.endsWith(' ')) out += ' ';
    }
    out += it.str;
    prev = it;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function buildLines(items: Item[]): Line[] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: { items: Item[]; y: number; size: number }[] = [];
  for (const it of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - it.y) < Math.max(2, Math.min(last.size, it.size) * 0.45)) {
      last.items.push(it);
      last.size = Math.max(last.size, it.size);
    } else {
      lines.push({ items: [it], y: it.y, size: it.size });
    }
  }
  return lines.map((l) => {
    const its = l.items.sort((a, b) => a.x - b.x);
    const x = its[0]!.x;
    const right = Math.max(...its.map((i) => i.x + i.w));
    // 行字号取字符数加权众数，避免上标/注号干扰
    const sizeCount = new Map<number, number>();
    for (const i of its) sizeCount.set(Math.round(i.size * 2) / 2, (sizeCount.get(Math.round(i.size * 2) / 2) ?? 0) + i.str.length);
    const size = [...sizeCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? l.size;
    return { items: its, x, right, y: l.y, size, text: joinItems(its) };
  });
}

/** 把行拼成段落：中文行间不加空格，遇缩进、短行、标题样式时换段。 */
function linesToParagraphs(lines: Line[]): string {
  if (!lines.length) return '';
  const xs = lines.map((l) => l.x).sort((a, b) => a - b);
  const rights = lines.map((l) => l.right).sort((a, b) => a - b);
  const left = xs[Math.floor(xs.length * 0.2)] ?? 0;
  const right = rights[Math.floor(rights.length * 0.8)] ?? 0;
  let out = '';
  let prev: Line | null = null;
  for (const l of lines) {
    if (!prev) {
      out = l.text;
    } else {
      const indent = l.x - left > l.size * 1.2;
      const prevShort = right - prev.right > prev.size * 2;
      const heading = /^([一二三四五六七八九十]+、|（[一二三四五六七八九十]+）|\([一二三四五六七八九十]+\)|\d+\.\s|第[一二三四五六七八九十]+[章节部分])/.test(l.text);
      const sizeJump = Math.abs(l.size - prev.size) > 1.2;
      const bigGap = prev.y - l.y > Math.max(prev.size, l.size) * 2.2;
      if (indent || prevShort || heading || sizeJump || bigGap) out += `\n${l.text}`;
      else if (isLatinEnd(out) && isLatinStart(l.text)) out += out.endsWith('-') ? l.text : ` ${l.text}`;
      else out += l.text;
    }
    prev = l;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 版面分析
// ---------------------------------------------------------------------------

function bodyFontSize(items: Item[]): number {
  const count = new Map<number, number>();
  for (const i of items) {
    const k = Math.round(i.size * 2) / 2;
    count.set(k, (count.get(k) ?? 0) + i.str.length);
  }
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 10;
}

/** 检测双栏：在页面中部寻找没有文字覆盖的竖向空白带。返回分栏 x 坐标或 null。 */
function detectGutter(items: Item[], pageWidth: number): number | null {
  const BINS = 120;
  const cover = new Array<number>(BINS).fill(0);
  let total = 0;
  for (const i of items) {
    const a = Math.max(0, Math.floor((i.x / pageWidth) * BINS));
    const b = Math.min(BINS - 1, Math.floor(((i.x + i.w) / pageWidth) * BINS));
    for (let k = a; k <= b; k++) cover[k] = (cover[k] ?? 0) + i.str.length;
    total += i.str.length;
  }
  if (total < 200) return null;
  const lo = Math.floor(BINS * 0.38);
  const hi = Math.ceil(BINS * 0.62);
  let best: [number, number] | null = null;
  let runStart = -1;
  for (let k = lo; k <= hi + 1; k++) {
    const empty = k <= hi && (cover[k] ?? 0) <= total * 0.002;
    if (empty && runStart < 0) runStart = k;
    if (!empty && runStart >= 0) {
      if (!best || k - runStart > best[1] - best[0]) best = [runStart, k];
      runStart = -1;
    }
  }
  if (!best || best[1] - best[0] < 1) return null;
  const leftMass = cover.slice(0, best[0]).reduce((s, v) => s + v, 0);
  const rightMass = cover.slice(best[1]).reduce((s, v) => s + v, 0);
  if (leftMass < total * 0.25 || rightMass < total * 0.25) return null;
  return (((best[0] + best[1]) / 2) * pageWidth) / BINS;
}

const PAGE_NO_RE = /^[·•\-—–\s]*(\d{1,4})[·•\-—–\s]*$/;
const PAGE_NO_EDGE_RE = /^[·•\-—–]*(\d{1,4})[·•\-—–]*\s+\S.*|.*\S\s+[·•\-—–]*(\d{1,4})[·•\-—–]*$/;

function pageNumberFrom(text: string): number | null {
  const t = text.trim();
  const m = t.match(PAGE_NO_RE);
  if (m) return Number(m[1]);
  const e = t.match(PAGE_NO_EDGE_RE);
  if (e) {
    const n = Number(e[1] ?? e[2]);
    // 排除年份
    if (n < 1900 || n > 2100) return n;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 质量检测
// ---------------------------------------------------------------------------

const COMMON_ZH = new Set('的是在了和与国中为对一有不以这其之及等而上于此也人政治际关系问题研究'.split(''));

export function assessQuality(text: string): PageQuality {
  const chars = [...text.replace(/\s/g, '')];
  if (chars.length < 20) return 'empty';
  let bad = 0;
  let cjk = 0;
  let common = 0;
  for (const ch of chars) {
    const cp = ch.codePointAt(0)!;
    if ((cp >= 0xe000 && cp <= 0xf8ff) || cp === 0xfffd || cp < 0x20 || (cp >= 0xf0000 && cp <= 0x10ffff)) bad++;
    if (CJK_RE.test(ch)) {
      cjk++;
      if (COMMON_ZH.has(ch)) common++;
    }
  }
  if (bad / chars.length > 0.08) return 'garbled';
  // 中文页面：常用字比例异常低，多为字体映射错乱（知网 PDF 常见）
  if (cjk > 150 && common / cjk < 0.06) return 'garbled';
  return 'ok';
}

// ---------------------------------------------------------------------------
// 单页提取
// ---------------------------------------------------------------------------

async function extractPage(page: PDFPageProxy, pdfPage: number) {
  const vp = page.getViewport({ scale: 1 });
  const W = vp.width;
  const H = vp.height;
  const tc = await page.getTextContent();
  const items: Item[] = [];
  for (const raw of tc.items) {
    if (!('str' in raw)) continue;
    const str = raw.str;
    if (!str || !str.trim()) continue;
    const t = raw.transform as number[];
    const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = t;
    // 丢弃旋转文字（斜向水印、侧边栏）
    if (Math.abs(b) > 0.01 * Math.abs(a || 1) || Math.abs(c) > 0.01 * Math.abs(d || 1)) continue;
    const size = Math.hypot(c, d) || Math.abs(a) || 10;
    // 将 PDF 坐标转换到以页面左下角为原点（考虑 viewBox 偏移）
    const x = e - (vp.viewBox?.[0] ?? 0);
    const y = f - (vp.viewBox?.[1] ?? 0);
    if (x > W || y > H || x + raw.width < 0 || y < 0) continue;
    items.push({ str, x, y, w: raw.width, size });
  }

  // 整行水印过滤（先粗分行再判断）
  const prelim = buildLines(items);
  const noisy = new Set<Item>();
  for (const l of prelim) if (isNoiseLine(l.text)) for (const i of l.items) noisy.add(i);
  const clean = items.filter((i) => !noisy.has(i));

  // 页眉页脚：顶部 7%、底部 6% 区域内的行
  const headerItems = clean.filter((i) => i.y > H * 0.93);
  const footerItems = clean.filter((i) => i.y < H * 0.06);
  const headerLines = buildLines(headerItems);
  const footerLines = buildLines(footerItems);
  let pageNo: number | null = null;
  // 先看行首/行尾的独立文本块（如单独的"·45·"），再看整行边缘
  const hfLines = [...headerLines, ...footerLines];
  const edgeTexts = hfLines.flatMap((l) => [l.items[0]!.str, l.items[l.items.length - 1]!.str]);
  for (const t of edgeTexts.concat(hfLines.map((l) => l.text))) {
    const n = pageNumberFrom(t);
    if (n !== null) {
      pageNo = n;
      break;
    }
  }
  const header_text = [...headerLines, ...footerLines].map((l) => l.text).join('\n');

  const content = clean.filter((i) => i.y <= H * 0.93 && i.y >= H * 0.06);
  const bodySize = bodyFontSize(content);

  // 页下注：从底部向上，连续的小字号行（位于页面下半部）
  const allLines = buildLines(content);
  let fnStart = allLines.length;
  for (let k = allLines.length - 1; k >= 0; k--) {
    const l = allLines[k]!;
    if (l.y > H * 0.55) break;
    if (l.size < bodySize * 0.92) fnStart = k;
    else break;
  }
  // 至少要有一行以注号/数字开头才认定为页下注，避免把小字号图表说明误判
  const fnLines = allLines.slice(fnStart);
  const hasMarker = fnLines.some((l) => /^([①-⑳]|\[\d+\]|\d{1,3}[\s.、]|〔\d+〕|\*)/.test(l.text));
  const footnoteSet = new Set<Item>(hasMarker ? fnLines.flatMap((l) => l.items) : []);
  const bodyItems = content.filter((i) => !footnoteSet.has(i));

  // 分栏
  const gutter = detectGutter(bodyItems, W);
  let body: string;
  if (gutter === null) {
    body = linesToParagraphs(buildLines(bodyItems));
  } else {
    const spanning = bodyItems.filter((i) => i.x < gutter && i.x + i.w > gutter + bodySize);
    const spanSet = new Set(spanning);
    const leftCol = bodyItems.filter((i) => !spanSet.has(i) && i.x + i.w / 2 < gutter);
    const rightCol = bodyItems.filter((i) => !spanSet.has(i) && i.x + i.w / 2 >= gutter);
    const colTop = Math.max(...[...leftCol, ...rightCol].map((i) => i.y), 0);
    const above = spanning.filter((i) => i.y >= colTop);
    const below = spanning.filter((i) => i.y < colTop);
    body = [above, leftCol, rightCol, below]
      .map((g) => linesToParagraphs(buildLines(g)))
      .filter(Boolean)
      .join('\n');
  }
  const footnote = hasMarker ? linesToParagraphs(fnLines) : '';
  const quality = assessQuality(body + footnote);
  const firstLines = pdfPage === 1 ? buildLines(content).map((l) => ({ text: l.text, size: l.size, y: l.y / H })) : [];
  return {
    page: {
      pdf_page: pdfPage,
      body_text: body,
      footnote_text: footnote,
      text_source: 'pdfjs' as const,
      quality,
      detected_page_number: pageNo,
      header_text,
    },
    firstLines,
  };
}

/** 依据各页识别到的页码投票推算 offset（印刷页码 − PDF 页码）。 */
export function inferOffset(pages: ExtractedPage[]): ExtractResult['offset'] {
  const votes = new Map<number, number>();
  let candidates = 0;
  for (const p of pages) {
    if (p.detected_page_number === null) continue;
    candidates++;
    const off = p.detected_page_number - p.pdf_page;
    votes.set(off, (votes.get(off) ?? 0) + 1);
  }
  const best = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
  if (!best) return { value: null, votes: 0, candidates };
  return { value: best[0], votes: best[1], candidates };
}

export async function extractPdf(
  doc: PDFDocumentProxy,
  onProgress?: (done: number, total: number) => void,
): Promise<ExtractResult> {
  const pages: ExtractedPage[] = [];
  let firstPageLines: ExtractResult['first_page_lines'] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const r = await extractPage(page, n);
    pages.push(r.page);
    if (n === 1) firstPageLines = r.firstLines;
    page.cleanup();
    onProgress?.(n, doc.numPages);
  }
  return { page_count: doc.numPages, pages, offset: inferOffset(pages), first_page_lines: firstPageLines };
}

// ---------------------------------------------------------------------------
// OCR（Tesseract.js，按需懒加载）
// ---------------------------------------------------------------------------

type OcrWorker = { recognize: (img: HTMLCanvasElement) => Promise<{ data: { text: string; confidence: number } }>; terminate: () => Promise<unknown> };
let ocrWorker: Promise<OcrWorker> | null = null;

async function getOcrWorker(lang: 'zh' | 'en'): Promise<OcrWorker> {
  if (!ocrWorker) {
    ocrWorker = import('tesseract.js').then((m) => m.createWorker(lang === 'en' ? 'eng' : ['chi_sim', 'eng']) as Promise<OcrWorker>);
  }
  return ocrWorker;
}

export async function terminateOcr(): Promise<void> {
  if (ocrWorker) {
    const w = await ocrWorker;
    ocrWorker = null;
    await w.terminate();
  }
}

/** 中文 OCR 结果去掉字间空格。 */
function tidyOcr(text: string): string {
  return text
    .replace(/(?<=[\u3400-\u9fff\u3000-\u303f\uff00-\uffef“”])[ \t]+(?=[\u3400-\u9fff\u3000-\u303f\uff00-\uffef“”])/g, '')
    .replace(/[ \t]+\n/g, '\n')
    // 段内折行：两侧都是中文字符/标点的单个换行直接拼接（空行视为段落分隔，保留）
    .replace(/(?<=[\u3400-\u9fff\u3000-\u303f\uff00-\uffef“”])\n(?=[\u3400-\u9fff\u3000-\u303f\uff00-\uffef“”])/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function ocrPage(doc: PDFDocumentProxy, pdfPage: number, lang: 'zh' | 'en'): Promise<Pick<ExtractedPage, 'body_text' | 'footnote_text' | 'text_source' | 'quality'>> {
  const page = await doc.getPage(pdfPage);
  const vp = page.getViewport({ scale: 2.2 });
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(vp.width);
  canvas.height = Math.ceil(vp.height);
  const ctx = canvas.getContext('2d')!;
  await page.render({ canvasContext: ctx, canvas, viewport: vp } as Parameters<PDFPageProxy['render']>[0]).promise;
  const worker = await getOcrWorker(lang);
  const { data } = await worker.recognize(canvas);
  page.cleanup();
  const text = tidyOcr(data.text);
  const q = assessQuality(text);
  return {
    body_text: text,
    footnote_text: '',
    text_source: 'ocr',
    quality: q === 'empty' ? 'empty' : data.confidence < 70 || q === 'garbled' ? 'ocr_low' : 'ok',
  };
}

export const isCjkText = (s: string) => {
  const chars = [...s.replace(/\s/g, '')];
  if (!chars.length) return false;
  return chars.filter((c) => CJK_RE.test(c) || CJK_PUNCT_RE.test(c)).length / chars.length > 0.2;
};

export async function sha256OfBuffer(buf: ArrayBuffer): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
