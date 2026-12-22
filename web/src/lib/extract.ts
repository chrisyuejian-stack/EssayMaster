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
// 页眉装饰线（如方正书版映射出的连续 ■、─ 等）
const DECOR_LINE_RE = /^[■□▪▫▬▭▮▯─━═_￣－—–―·•●○◆◇\s]{3,}$/;
const isNoiseLine = (text: string) =>
  DECOR_LINE_RE.test(text) || NOISE_RE.test(text) || (WEAK_NOISE_RE.test(text) && text.length <= 40);
const CJK_RE = /[\u3400-\u9fff]/;
const CJK_PUNCT_RE = /[\u3000-\u303f\uff00-\uffef“”‘’]/;

/** 全角数字与全角英文字母转半角（保留全角中文标点）。 */
function normalizeFullwidthAlnum(s: string): string {
  return s.replace(/[\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

/** 修复方正书版等排版在中文字符间、网址、DOI、分类号中插入的多余空格。 */
export function cleanExtractedText(raw: string): string {
  if (!raw) return '';
  let s = normalizeFullwidthAlnum(raw);

  // 1. 修复被换行切断、全角符号或被插入空格的 URL 与 DOI
  s = s.replace(/https?[ \t]*[:：][ \t]*[/／][ \t]*[/／][ \t]*/gi, (m) =>
    m.toLowerCase().startsWith('https') ? 'https://' : 'http://',
  );
  // 将 URL 内部混入的全角斜杠/句点/连字符/百分号转半角（仅当后接 ASCII 字母数字或斜杠结尾时转换，避免误伤句末中文冒号/问号）
  const normUrlChars = (u: string) =>
    u.replace(/[／．－—–＿％？＝＆：](?=[ \t]*[A-Za-z0-9_%~/-])|／/g, (c) => {
      const map: Record<string, string> = {
        '／': '/',
        '．': '.',
        '－': '-',
        '—': '-',
        '–': '-',
        '＿': '_',
        '％': '%',
        '？': '?',
        '＝': '=',
        '＆': '&',
        '：': ':',
      };
      return map[c] ?? c;
    });
  s = s.replace(
    /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%／．－—–＿％？＝＆： \t]+(?:\n[ \t]*[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%／．－—–＿％？＝＆：]+)*/g,
    (span) => {
      // 仅对跨分隔符空格做收敛，遇到空格后紧跟普通英文句子则自然停止
      const normalized = normUrlChars(span);
      let joined = normalized;
      let prev = '';
      while (joined !== prev) {
        prev = joined;
        joined = joined.replace(
          /(https?:\/\/[^\s\n]+?)(?:([/:_\-?=&#])[ \t]*\n[ \t]*(?=[A-Za-z0-9])|[ \t]*\n[ \t]*(?=[A-Za-z0-9/_.-]+[ \t]*[/:._\-]))/g,
          '$1$2',
        );
      }
      return joined.replace(
        /https?:\/\/[A-Za-z0-9%_~#[\]@!$'()*+,;=\-]+(?:[ \t]*(?:[/:_\-?=&#%][ \t]*[A-Za-z0-9%_~#[\]@!$'()*+,;=\-]+|\.[ \t]*(?:[a-z0-9][A-Za-z0-9%_~#[\]@!$'()*+,;=\-]*|(?:PDF|HTML?|SHTML|ASPX|JSP|DOCX?|XLSX?|ZIP)\b)))+(?:[ \t]*\/)?/g,
        (u) => u.replace(/[ \t]+/g, ''),
      );
    },
  );
  s = s.replace(
    /(?<=^|[^A-Za-z0-9])10[ \t]*\.[ \t]*\d{4,9}[ \t]*\/[ \t]*[A-Za-z0-9;()]+(?:[ \t]*[/.:\-_][ \t]*[A-Za-z0-9;()]+)*/g,
    (doi) => doi.replace(/[ \t]+/g, ''),
  );

  // 2. 逐行清理中文字符间排版空格（保留短行多作者之间的单空格，如"张三 李四"）
  const cjkGapRe =
    /(?<=[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff01-\uff60“”‘’—…·《》〈〉【】〔〕（）])[ \t]+(?=[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff01-\uff60“”‘’—…·《》〈〉【】〔〕（）])/g;

  return s
    .split('\n')
    .map((line) => {
      const trimmed = line.replace(/[ \t]+/g, ' ').trim();
      if (!trimmed) return '';
      if (/^[\u4e00-\u9fff·]{2,4}(?: [\u4e00-\u9fff·]{2,4}){1,5}$/.test(trimmed)) return trimmed;
      return trimmed
        .replace(cjkGapRe, '')
        .replace(/(?<=\d)[ \t]+(?=[年月日期卷页章节条款个种次倍%])/g, '')
        .replace(/(?<=[第约共近超达])[ \t]+(?=\d)/g, '')
        .replace(/([([“‘《【〔（])[ \t]+/g, '$1')
        .replace(/[ \t]+([)\]}”’》】〕），。；：？！,.;:!?%])/g, '$1')
        .replace(/(\b[A-Z]?\d+)\.[ \t]+(\d+\b)/g, '$1.$2');
    })
    .join('\n');
}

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
const isCjkEnd = (s: string) => /[\u3400-\u9fff\u3000-\u303f\uff01-\uff60“”‘’—…《》【】（）]$/.test(s);
const isCjkStart = (s: string) => /^[\u3400-\u9fff\u3000-\u303f\uff01-\uff60“”‘’—…《》【】（）]/.test(s);

function joinItems(items: Item[]): string {
  let out = '';
  let prev: Item | null = null;
  for (const it of items) {
    if (prev) {
      const gap = it.x - (prev.x + prev.w);
      const bothCjk = isCjkEnd(out) && isCjkStart(it.str);
      // 中文字符两端对齐拉宽字距时不插空格；仅在超大间距（如页眉左右分栏、双作者名）或西文词间插空格
      const veryBig = gap > Math.max(prev.size, it.size) * (bothCjk ? 2.2 : 1.5);
      const latinWordGap = gap > prev.size * 0.25 && (isLatinEnd(out) || isLatinStart(it.str)) && !bothCjk;
      if ((veryBig || latinWordGap) && !out.endsWith(' ')) out += ' ';
    }
    out += it.str;
    prev = it;
  }
  return out.replace(/\s+/g, ' ').trim();
}

const SUPERSCRIPT_ONLY_RE = /^([①-⑳]+|\[\d{1,3}\]|〔\d{1,3}〕|[*∗＊※†‡]+|\d{1,2})$/;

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
  // 将方正书版等排版中上浮 0.25~0.75 字号的上标注号（①、∗、[1] 等）按 x 坐标并回基线所在行
  const merged: { items: Item[]; y: number; size: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const cur = lines[i]!;
    const next = lines[i + 1];
    const allSup = cur.items.every((it) => SUPERSCRIPT_ONLY_RE.test(it.str.trim()));
    if (allSup && next && cur.size <= next.size * 0.88 && cur.y - next.y > 0 && cur.y - next.y <= next.size * 0.78) {
      next.items.push(...cur.items);
      continue;
    }
    merged.push(cur);
  }
  return merged.map((l) => {
    const its = l.items.sort((a, b) => a.x - b.x);
    const x = its[0]!.x;
    const right = Math.max(...its.map((i) => i.x + i.w));
    // 行字号取字符数加权众数，避免上标/注号干扰
    const sizeCount = new Map<number, number>();
    for (const i of its) {
      if (SUPERSCRIPT_ONLY_RE.test(i.str.trim()) && its.length > 1) continue;
      const k = Math.round(i.size * 2) / 2;
      sizeCount.set(k, (sizeCount.get(k) ?? 0) + i.str.length);
    }
    const size = [...sizeCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? l.size;
    return { items: its, x, right, y: l.y, size, text: joinItems(its) };
  });
}

const HEADING_RE =
  /^([一二三四五六七八九十]+、|（[一二三四五六七八九十]+）|\([一二三四五六七八九十]+\)|\d+\.\s|第[一二三四五六七八九十]+[章节部分])/;

/** 把行拼成段落：中文行间不加空格，遇缩进、短行、标题样式时换段。 */
function linesToParagraphs(lines: Line[]): string {
  // 过滤夹在双行标题中间的独立星号上标行（如 "∗" / "*"），避免把主标题切成两段
  const filtered = lines.filter((l, idx) => {
    if (!/^[*∗＊※†‡]+$/.test(l.text.trim())) return true;
    const prev = lines[idx - 1];
    const next = lines[idx + 1];
    return !(prev && next && Math.abs(prev.size - next.size) < 1.5 && prev.size > 14);
  });
  if (!filtered.length) return '';
  const xs = filtered.map((l) => l.x).sort((a, b) => a - b);
  const rights = filtered.map((l) => l.right).sort((a, b) => a - b);
  const left = xs[Math.floor(xs.length * 0.2)] ?? 0;
  const right = rights[Math.floor(rights.length * 0.8)] ?? 0;
  let out = '';
  let prev: Line | null = null;
  for (const l of filtered) {
    if (!prev) {
      out = l.text;
    } else {
      const sameLargeTitle = prev.size >= 16 && Math.abs(l.size - prev.size) <= 1.2 && prev.y - l.y < prev.size * 2.6;
      const indent = !sameLargeTitle && l.x - left > l.size * 1.2;
      const prevShort = !sameLargeTitle && right - prev.right > prev.size * 2;
      const heading = HEADING_RE.test(l.text);
      const sizeJump = Math.abs(l.size - prev.size) > 1.2;
      const bigGap = prev.y - l.y > Math.max(prev.size, l.size) * 2.2;
      if (indent || prevShort || heading || sizeJump || bigGap) out += `\n${l.text}`;
      else if (isLatinEnd(out) && isLatinStart(l.text)) out += out.endsWith('-') ? l.text : ` ${l.text}`;
      else out += l.text;
    }
    prev = l;
  }
  return cleanExtractedText(out);
}

// ---------------------------------------------------------------------------
// 版面分析
// ---------------------------------------------------------------------------

function charVisualWeight(str: string): number {
  let w = 0;
  for (const ch of str) w += CJK_RE.test(ch) ? 2 : 1;
  return w;
}

function bodyFontSize(items: Item[]): number {
  const count = new Map<number, number>();
  for (const i of items) {
    const k = Math.round(i.size * 10) / 10;
    count.set(k, (count.get(k) ?? 0) + charVisualWeight(i.str));
  }
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 10;
}

/** 跨全篇上半页统计正文字号众数，避免单页大量西文长脚注反超正文字数导致字号误判。 */
function inferDocBodySize(rawPages: { H: number; content: Item[] }[]): number {
  const upperCount = new Map<number, number>();
  for (const p of rawPages) {
    for (const i of p.content) {
      if (i.y >= p.H * 0.42 && i.y <= p.H * 0.86 && i.size >= 8.8 && i.size <= 14.5) {
        const k = Math.round(i.size * 10) / 10;
        upperCount.set(k, (upperCount.get(k) ?? 0) + charVisualWeight(i.str));
      }
    }
  }
  const best = [...upperCount.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (best) return best;
  return bodyFontSize(rawPages.flatMap((p) => p.content));
}

/** 检测双栏：在页面中部寻找没有文字覆盖的竖向空白带。返回分栏 x 坐标或 null。 */
function detectGutter(items: Item[], pageWidth: number, minChars = 200): number | null {
  const BINS = 120;
  const cover = new Array<number>(BINS).fill(0);
  let total = 0;
  for (const i of items) {
    const a = Math.max(0, Math.floor((i.x / pageWidth) * BINS));
    const b = Math.min(BINS - 1, Math.floor(((i.x + i.w) / pageWidth) * BINS));
    const w = charVisualWeight(i.str);
    for (let k = a; k <= b; k++) cover[k] = (cover[k] ?? 0) + w;
    total += w;
  }
  if (total < minChars) return null;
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
  if (leftMass < total * 0.22 || rightMass < total * 0.22) return null;
  return (((best[0] + best[1]) / 2) * pageWidth) / BINS;
}

const FN_MARKER_RE =
  /^([①-⑳]|\[\d{1,3}\]|［\d{1,3}］|〔\d{1,3}〕|\(\d{1,3}\)|（\d{1,3}）|\d{1,3}[\s.、)）]|[*∗＊※†‡]|[\[【［]?(?:作者简介|基金项目|收稿日期|致谢))/;
const FRONT_MATTER_STOP_RE = /^[\[【［]?(?:内容提要|内容摘要|摘\s*要|关\s*键\s*词|中图分类号|文献标识码|文章编号|DOI)\b/i;
const TABLE_CAPTION_RE = /^(?:表|图)\s*\d+/;
const TABLE_SOURCE_RE = /^(?:资料来源|数据来源|注\s*[:：])/;

/** 在单栏（或双栏中的某一栏）内自底向上分离小字号页下注。 */
function splitFootnotesFromRegion(
  regionItems: Item[],
  docBodySize: number,
  pageHeight: number,
  pdfPage: number,
): { bodyLines: Line[]; fnLines: Line[] } {
  const lines = buildLines(regionItems);
  if (!lines.length) return { bodyLines: [], fnLines: [] };
  const threshold = docBodySize * 0.935;
  let fnStart = lines.length;
  for (let k = lines.length - 1; k >= 0; k--) {
    const l = lines[k]!;
    const txt = l.text.trim();
    if (l.y > pageHeight * 0.80) break;
    if (TABLE_CAPTION_RE.test(txt)) break;
    if (pdfPage === 1 && FRONT_MATTER_STOP_RE.test(txt)) {
      // 仅当上方不再有带注号的小字号页下注行时才停止（避免脚注内折行的 "DOI: 10.xxx" 误触首页题录停止线）
      const hasFnAbove = lines
        .slice(0, k)
        .some((u) => u.y <= pageHeight * 0.78 && u.size < threshold && FN_MARKER_RE.test(u.text.trim()));
      if (!hasFnAbove) break;
    }
    if (l.size < threshold) {
      fnStart = k;
    } else {
      // 容忍脚注块内部偶发单行字号异常（只要上方紧邻 1~2 行仍是带注号的小字号行）
      const upper = lines.slice(Math.max(0, k - 2), k);
      const hasUpperFn = upper.some((u) => u.y <= pageHeight * 0.78 && u.size < threshold && FN_MARKER_RE.test(u.text.trim()));
      if (hasUpperFn) fnStart = k;
      else break;
    }
  }
  let candidateFn = lines.slice(fnStart);
  while (candidateFn.length && TABLE_SOURCE_RE.test(candidateFn[0]!.text.trim())) {
    fnStart++;
    candidateFn = lines.slice(fnStart);
  }
  const hasMarker = candidateFn.some((l) => FN_MARKER_RE.test(l.text.trim()));
  if (!hasMarker) return { bodyLines: lines, fnLines: [] };
  return { bodyLines: lines.slice(0, fnStart), fnLines: candidateFn };
}

const PAGE_NO_RE = /^[·•●○\-—–―\s]*(\d{1,4})[·•●○\-—–―\s]*$/;
const PAGE_NO_EDGE_RE = /^[·•●○\-—–―]*(\d{1,4})[·•●○\-—–―]*\s+\S.*|.*\S\s+[·•●○\-—–―]*(\d{1,4})[·•●○\-—–―]*$/;

function pageNumberFrom(text: string): number | null {
  const t = normalizeFullwidthAlnum(text)
    .replace(/(?<=[·•●○\-—–―\d])\s+(?=[·•●○\-—–―\d])/g, '')
    .trim();
  const m = t.match(PAGE_NO_RE);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && (n < 1900 || n > 2100)) return n;
  }
  const e = normalizeFullwidthAlnum(text.trim()).match(PAGE_NO_EDGE_RE);
  if (e) {
    const n = Number(e[1] ?? e[2]);
    if (n >= 1 && (n < 1900 || n > 2100)) return n;
  }
  return null;
}

/** 判断位于顶部区域 (0.885 < y/H <= 0.93) 的首行是否为期刊书眉（running header）。 */
function isRunningHeaderLine(topLine: Line, nextLine: Line | undefined, bodySize: number, pageWidth: number): boolean {
  if (topLine.size > bodySize * 1.16) return false;
  if (HEADING_RE.test(topLine.text.trim())) return false;
  const gap = nextLine ? topLine.y - nextLine.y : 999;
  const explicitIssue = /年第\s*\d+\s*期|\bNo\.\s*\d+[,\s]+(?:19|20)\d{2}\b|\bVol\.\s*\d+/i.test(topLine.text);
  if (gap < topLine.size * (explicitIssue ? 1.05 : 1.35)) return false;
  const lineSpan = topLine.right - topLine.x;
  const cleanLen = topLine.text.replace(/\s+/g, '').length;
  if (cleanLen <= 30 || explicitIssue) return true;
  return lineSpan < pageWidth * 0.65;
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
// 单页提取（两阶段：先收集各页文字与全局正文字号，再做分栏与页下注分离）
// ---------------------------------------------------------------------------

interface RawPageData {
  pdfPage: number;
  W: number;
  H: number;
  content: Item[];
  pageNo: number | null;
  header_text: string;
}

async function collectRawPage(page: PDFPageProxy, pdfPage: number): Promise<RawPageData> {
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

  // 整行水印与页眉装饰线过滤（先粗分行再判断）
  const prelim = buildLines(items);
  const noisy = new Set<Item>();
  for (const l of prelim) if (isNoiseLine(l.text)) for (const i of l.items) noisy.add(i);
  const clean = items.filter((i) => !noisy.has(i));
  const estBodySize = bodyFontSize(clean);
  const cleanLines = buildLines(clean);

  // 页眉识别：顶部 >93% 必归页眉；若无 >93% 行，检查位于 88.5%~93% 的首行是否为期刊书眉
  const headerItemSet = new Set<Item>(clean.filter((i) => i.y > H * 0.93));
  if (headerItemSet.size === 0 && cleanLines.length > 1) {
    const top = cleanLines[0]!;
    if (top.y > H * 0.885 && isRunningHeaderLine(top, cleanLines[1], estBodySize, W)) {
      for (const i of top.items) headerItemSet.add(i);
    }
  }

  // 页脚识别：底部 <6.5% 必归页脚；此外位于底部 11% 内且整行仅为页码（如 ·78·、—１３９—、●68●）的行归入页脚
  const footerItemSet = new Set<Item>(clean.filter((i) => i.y < H * 0.065));
  for (let k = cleanLines.length - 1; k >= 0; k--) {
    const l = cleanLines[k]!;
    if (l.y >= H * 0.11) break;
    if (pageNumberFrom(l.text) !== null || /^[·•●○\-—–―\s]+$/.test(l.text)) {
      for (const i of l.items) footerItemSet.add(i);
    }
  }

  const headerLines = buildLines([...headerItemSet]);
  const footerLines = buildLines([...footerItemSet]);
  let pageNo: number | null = null;
  const hfLines = [...footerLines, ...headerLines];
  const candidates = hfLines
    .map((l) => l.text)
    .concat(hfLines.flatMap((l) => [l.items[0]!.str, l.items[l.items.length - 1]!.str]));
  for (const t of candidates) {
    const n = pageNumberFrom(t);
    if (n !== null) {
      pageNo = n;
      break;
    }
  }
  const header_text = cleanExtractedText([...headerLines, ...footerLines].map((l) => l.text).join('\n'));
  const content = clean.filter((i) => !headerItemSet.has(i) && !footerItemSet.has(i));
  return { pdfPage, W, H, content, pageNo, header_text };
}

function finalizePage(raw: RawPageData, docBodySize: number) {
  const { pdfPage, W, H, content, pageNo, header_text } = raw;

  // 先检测双栏（含首页上半页通栏摘要 + 下半页双栏正文的情况），再在各栏内部自底向上分离脚注
  let gutter = detectGutter(content, W, 200);
  let bandTop = H;
  if (gutter === null) {
    for (const frac of [0.75, 0.62, 0.5, 0.4]) {
      const band = content.filter((i) => i.y <= H * frac);
      const g = detectGutter(band, W, 140);
      if (g !== null) {
        gutter = g;
        bandTop = H * frac;
        break;
      }
    }
  }

  let body: string;
  let footnote: string;
  if (gutter === null) {
    const { bodyLines, fnLines } = splitFootnotesFromRegion(content, docBodySize, H, pdfPage);
    body = linesToParagraphs(bodyLines);
    footnote = linesToParagraphs(fnLines);
  } else {
    const g = gutter;
    let above: Item[];
    let leftCol: Item[];
    let rightCol: Item[];
    let below: Item[];

    if (bandTop < H) {
      // 上半页通栏（标题/摘要/关键词/DOI），下半页双栏
      const lowerZone = content.filter((i) => i.y <= bandTop && !(i.x < g - 4 && i.x + i.w > g + docBodySize));
      const maxColY = Math.max(...lowerZone.map((i) => i.y), 0) + docBodySize * 0.4;
      above = content.filter((i) => i.y > maxColY);
      const rest = content.filter((i) => i.y <= maxColY);
      below = rest.filter((i) => i.x < g - 4 && i.x + i.w > g + docBodySize);
      const belowSet = new Set(below);
      leftCol = rest.filter((i) => !belowSet.has(i) && i.x + i.w / 2 < g);
      rightCol = rest.filter((i) => !belowSet.has(i) && i.x + i.w / 2 >= g);
    } else {
      const spanning = content.filter((i) => i.x < g - 4 && i.x + i.w > g + docBodySize);
      const spanSet = new Set(spanning);
      leftCol = content.filter((i) => !spanSet.has(i) && i.x + i.w / 2 < g);
      rightCol = content.filter((i) => !spanSet.has(i) && i.x + i.w / 2 >= g);
      const colTop = Math.max(...[...leftCol, ...rightCol].map((i) => i.y), 0);
      above = spanning.filter((i) => i.y >= colTop);
      below = spanning.filter((i) => i.y < colTop);
    }

    const leftSplit = splitFootnotesFromRegion(leftCol, docBodySize, H, pdfPage);
    const rightSplit = splitFootnotesFromRegion(rightCol, docBodySize, H, pdfPage);
    const belowSplit = splitFootnotesFromRegion(below, docBodySize, H, pdfPage);

    body = [buildLines(above), leftSplit.bodyLines, rightSplit.bodyLines, belowSplit.bodyLines]
      .map((lines) => linesToParagraphs(lines))
      .filter(Boolean)
      .join('\n');
    footnote = [leftSplit.fnLines, rightSplit.fnLines, belowSplit.fnLines]
      .map((lines) => linesToParagraphs(lines))
      .filter(Boolean)
      .join('\n');
  }

  const quality = assessQuality(body + footnote);
  const firstLines =
    pdfPage === 1 ? buildLines(content).map((l) => ({ text: cleanExtractedText(l.text), size: l.size, y: l.y / H })) : [];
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
  const rawPages: RawPageData[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    rawPages.push(await collectRawPage(page, n));
    page.cleanup();
    onProgress?.(n, doc.numPages);
  }
  const docBodySize = inferDocBodySize(rawPages);
  const pages: ExtractedPage[] = [];
  let firstPageLines: ExtractResult['first_page_lines'] = [];
  for (const raw of rawPages) {
    const r = finalizePage(raw, docBodySize);
    pages.push(r.page);
    if (raw.pdfPage === 1) firstPageLines = r.firstLines;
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
