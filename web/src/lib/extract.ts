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

const DROP_CAP_STR_RE = /^["“‘'([（【]?[\u3400-\u9fffA-Za-z]$/;

function buildLines(items: Item[]): Line[] {
  if (!items.length) return [];

  // 识别首字下沉（Drop-Cap）：大字号单字位于紧邻 2 行以上正常字号文本左侧且纵向覆盖它们
  const dropCaps = new Set<Item>();
  const dropCapAssignments: { dc: Item; candidates: Item[] }[] = [];
  for (const it of items) {
    const s = it.str.trim();
    if (!DROP_CAP_STR_RE.test(s) || it.size < 16) continue;
    const rightNeighbors = items.filter(
      (o) =>
        o !== it &&
        o.size <= it.size * 0.65 &&
        o.x >= it.x + it.w * 0.55 &&
        o.x - (it.x + it.w) <= it.size * 1.1 &&
        o.y >= it.y - o.size * 0.6 &&
        o.y <= it.y + it.size * 1.15,
    );
    const distinctYs: number[] = [];
    for (const n of rightNeighbors) {
      if (!distinctYs.some((y) => Math.abs(y - n.y) < Math.max(2, n.size * 0.5))) {
        distinctYs.push(n.y);
      }
    }
    if (distinctYs.length >= 2) {
      dropCaps.add(it);
      dropCapAssignments.push({ dc: it, candidates: rightNeighbors });
    }
  }

  const normalItems = dropCaps.size ? items.filter((i) => !dropCaps.has(i)) : items;
  const sorted = [...normalItems].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: { items: Item[]; y: number; size: number; xOverride?: number }[] = [];
  for (const it of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last.y - it.y) < Math.max(2, Math.min(last.size, it.size) * 0.45)) {
      last.items.push(it);
      last.size = Math.max(last.size, it.size);
    } else {
      lines.push({ items: [it], y: it.y, size: it.size });
    }
  }

  // 将首字下沉字符并入其右侧最顶部的首行，并修正环绕在首字下沉右侧的次行左边界以避免误判为新段缩进
  const minLineLeft = lines.length ? Math.min(...lines.map((l) => Math.min(...l.items.map((i) => i.x)))) : 0;
  for (const { dc } of dropCapAssignments) {
    const matchingLines = lines
      .filter(
        (l) =>
          l.size <= dc.size * 0.68 &&
          l.y >= dc.y - l.size * 0.6 &&
          l.y <= dc.y + dc.size * 1.15 &&
          Math.min(...l.items.map((i) => i.x)) >= dc.x + dc.w * 0.55 &&
          Math.min(...l.items.map((i) => i.x)) - (dc.x + dc.w) <= dc.size * 1.1,
      )
      .sort((a, b) => b.y - a.y);
    if (matchingLines.length) {
      const topLine = matchingLines[0]!;
      const firstX = Math.min(...topLine.items.map((i) => i.x));
      const tightWidth = CJK_RE.test(dc.str) ? dc.w : Math.max(dc.w, firstX - dc.x - topLine.size * 0.1);
      topLine.items.unshift({
        str: dc.str,
        x: dc.x,
        y: topLine.y,
        w: Math.max(1, tightWidth),
        size: topLine.size,
      });
      const colLeft = Math.min(minLineLeft, dc.x);
      for (const wrapped of matchingLines.slice(1)) {
        wrapped.xOverride = colLeft;
      }
    } else {
      lines.push({ items: [dc], y: dc.y, size: dc.size });
      lines.sort((a, b) => b.y - a.y);
    }
  }

  // 将方正书版等排版中上浮 0.25~0.75 字号的上标注号（①、∗、[1] 等）按 x 坐标并回基线所在行
  const merged: { items: Item[]; y: number; size: number; xOverride?: number }[] = [];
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
    const x = l.xOverride ?? its[0]!.x;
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
  const isNarrowMetaSidebar =
    right - left < 150 &&
    filtered.some((l) => /^(?:Keywords?|Key\s+words?|A\s*R\s*T\s*I\s*C\s*L\s*E\s+I\s*N\s*F\s*O)\b/i.test(l.text.trim()));
  let inSidebarKeywords = false;
  let out = '';
  let prev: Line | null = null;
  for (const l of filtered) {
    const trimmed = l.text.trim();
    if (!prev) {
      out = l.text;
    } else {
      const sameLargeTitle = prev.size >= 16 && Math.abs(l.size - prev.size) <= 1.2 && prev.y - l.y < prev.size * 2.6;
      const indent = !sameLargeTitle && l.x - left > l.size * 1.2;
      const prevShort = !sameLargeTitle && right - prev.right > prev.size * 2;
      const heading = HEADING_RE.test(l.text);
      const sizeJump = Math.abs(l.size - prev.size) > 1.2;
      const bigGap = prev.y - l.y > Math.max(prev.size, l.size) * 2.2;
      const sidebarKwItem = isNarrowMetaSidebar && inSidebarKeywords && /^[A-Z0-9“"‘']/.test(trimmed);
      if (indent || prevShort || heading || sizeJump || bigGap || sidebarKwItem) out += `\n${l.text}`;
      else if (isLatinEnd(out) && isLatinStart(l.text)) out += out.endsWith('-') ? l.text : ` ${l.text}`;
      else out += l.text;
    }
    if (isNarrowMetaSidebar && /^(?:Keywords?|Key\s+words?)\b/i.test(trimmed)) inSidebarKeywords = true;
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

/** 跨全篇上半页统计正文字号众数，兼容 8pt 英文双栏（Elsevier/Springer）与 10.5pt 中文排版，避免首页大标题或长脚注误导。 */
function inferDocBodySize(rawPages: { H: number; content: Item[] }[]): number {
  const sampleMode = (pages: { H: number; content: Item[] }[]) => {
    const bodyWindow = new Map<number, number>();
    const allUpper = new Map<number, number>();
    let winTotal = 0;
    let upperTotal = 0;
    for (const p of pages) {
      for (const i of p.content) {
        if (i.y < p.H * 0.38 || i.y > p.H * 0.86) continue;
        const w = charVisualWeight(i.str);
        const k = Math.round(i.size * 10) / 10;
        if (i.size >= 6.0 && i.size <= 18.0) {
          allUpper.set(k, (allUpper.get(k) ?? 0) + w);
          upperTotal += w;
        }
        // 7.3~13.0pt 覆盖英文双栏正文(7.8~9.5pt)与中英文单栏正文(9.5~12pt)，同时排除 6.4pt 脚注/参考文献与 >=13.4pt 标题
        if (i.size >= 7.3 && i.size <= 13.0) {
          bodyWindow.set(k, (bodyWindow.get(k) ?? 0) + w);
          winTotal += w;
        }
      }
    }
    const bestWin = [...bodyWindow.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const bestUpper = [...allUpper.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    return { bestWin, bestUpper, winTotal, upperTotal };
  };

  if (rawPages.length >= 4) {
    const interior = sampleMode(rawPages.slice(1, rawPages.length - 1));
    if (interior.bestWin !== null && interior.winTotal >= 300 && interior.winTotal >= interior.upperTotal * 0.15) {
      return interior.bestWin;
    }
  }
  const all = sampleMode(rawPages);
  if (all.bestWin !== null && all.winTotal > 0 && all.winTotal >= all.upperTotal * 0.12) {
    return all.bestWin;
  }
  if (all.bestUpper !== null && all.upperTotal > 0) {
    return all.bestUpper;
  }
  return bodyFontSize(rawPages.flatMap((p) => p.content));
}

interface GutterOptions {
  loFrac?: number;
  hiFrac?: number;
  minBins?: number;
  minLeftRatio?: number;
  minRightRatio?: number;
}

/** 检测分栏竖向空白带。默认搜索页面中部对称双栏 [0.38, 0.62]，也可用于识别首页侧栏 [0.18, 0.38]。 */
function detectGutter(items: Item[], pageWidth: number, minChars = 200, opts: GutterOptions = {}): number | null {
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
  const lo = Math.floor(BINS * (opts.loFrac ?? 0.38));
  const hi = Math.ceil(BINS * (opts.hiFrac ?? 0.62));
  const minBins = opts.minBins ?? 1;
  const minLeft = opts.minLeftRatio ?? 0.22;
  const minRight = opts.minRightRatio ?? 0.22;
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
  if (!best || best[1] - best[0] < minBins) return null;
  const leftMass = cover.slice(0, best[0]).reduce((s, v) => s + v, 0);
  const rightMass = cover.slice(best[1]).reduce((s, v) => s + v, 0);
  if (leftMass < total * minLeft || rightMass < total * minRight) return null;
  return (((best[0] + best[1]) / 2) * pageWidth) / BINS;
}

const STRONG_FN_MARKER_RE =
  /^(?:[①-⑳]|〔\d{1,3}〕|［\d{1,3}］|[*∗＊※†‡]\s*\S|[\[【［]?(?:作者简介|作者介绍|基金项目|收稿日期|致谢|通讯作者|通信作者)|本文(?:系|是|为|受|获|得到)\S*(?:基金|项目|课题|资助|成果)|[Ee]-?mail\s+address(?:es)?\s*:)/;
const NUMERIC_FN_MARKER_RE =
  /^(?:\[\d{1,3}\]\s+\S|\(\d{1,3}\)\s*\S|（\d{1,3}）\s*\S|\d{1,3}(?:[.)、）]\s+|\s+)(?:[A-Z\u3400-\u9fff“"‘'《(（]|https?:\/\/|(?:ibid|id\.|op\.\s*cit|loc\.\s*cit|cf\.|see\b|for\b|on\b|in\b|e\.g\.)))/;
const NON_FN_LINE_RE =
  /^(?:\d+\.\d+|\d+\s*(?:%|km|m|cm|mm|kg|g|t|s|ms|Hz|kHz|MHz|GHz|USD|EUR|RMB|million|billion|years?|months?|days?)\b)|\.{4,}\s*\d+\s*$/i;

function isFootnoteMarkerLine(txt: string): boolean {
  if (!txt || NON_FN_LINE_RE.test(txt)) return false;
  return STRONG_FN_MARKER_RE.test(txt) || NUMERIC_FN_MARKER_RE.test(txt);
}

const FRONT_MATTER_HARD_STOP_RE =
  /^(?:[\[【［]?(?:内容提要|内容摘要|摘\s*要|关\s*键\s*词|中图分类号|文献标识码|文章编号)\b|A\s*B\s*S\s*T\s*R\s*A\s*C\s*T\b|Abstract\b|A\s*R\s*T\s*I\s*C\s*L\s*E\s+I\s*N\s*F\s*O\b|Article\s+(?:info|history)\b|Keywords?\b|Key\s+words\b|Highlights\b|Graphical\s+abstract\b)/i;
const TABLE_CAPTION_RE =
  /^(?:(?:表|图|框|附表|附图|Table|Fig\.?|Figure|Box|Exhibit|Appendix)\s*[A-Z]?\d+|Table\b.*\(continued\)|Abbreviations\b|Nomenclature\b)/i;
const TABLE_SOURCE_RE = /^(?:资料来源|数据来源|注\s*[:：]|Source\s*[:.]|Notes?\s*[:.])/i;
const REFERENCES_HEADING_RE =
  /^(?:(?:\d+\.?\s+|[一二三四五六七八九十]+、\s*)?(?:References|Bibliography|Works\s+Cited|Literature\s+Cited|参\s*考\s*文\s*献))\s*$/i;
const TOC_HEADING_RE = /^(?:Table\s+of\s+Contents|Contents|目\s*录)\s*$/i;

/** 在单栏（或双栏中的某一栏）内自底向上分离小字号页下注，排除表格、目录、首页摘要与文末参考文献。 */
function splitFootnotesFromRegion(
  regionItems: Item[],
  docBodySize: number,
  pageHeight: number,
  pdfPage: number,
  opts: { inReferences?: boolean; hasBodyAboveInPage?: boolean } = {},
): { bodyLines: Line[]; fnLines: Line[]; enteredReferences: boolean } {
  const lines = buildLines(regionItems);
  if (!lines.length) return { bodyLines: [], fnLines: [], enteredReferences: false };

  const refHeadingIdx = lines.findIndex((l) => REFERENCES_HEADING_RE.test(l.text.trim()));
  if (opts.inReferences) {
    return { bodyLines: lines, fnLines: [], enteredReferences: true };
  }

  const dotLeaderCount = lines.filter((l) => /\.{4,}\s*\d+\s*$/.test(l.text.trim())).length;
  if (dotLeaderCount >= 3 || lines.some((l) => TOC_HEADING_RE.test(l.text.trim()))) {
    return { bodyLines: lines, fnLines: [], enteredReferences: refHeadingIdx >= 0 };
  }

  const threshold = docBodySize * 0.935;
  let fnStart = lines.length;
  for (let k = lines.length - 1; k >= 0; k--) {
    const l = lines[k]!;
    const txt = l.text.trim();
    if (l.y > pageHeight * 0.80) break;
    if (refHeadingIdx >= 0 && k <= refHeadingIdx) break;
    if (pdfPage === 1 && FRONT_MATTER_HARD_STOP_RE.test(txt)) break;
    if (pdfPage === 1 && /^DOI\b/i.test(txt)) {
      const hasFnAbove = lines
        .slice(0, k)
        .some((u) => u.y <= pageHeight * 0.55 && u.size < threshold && isFootnoteMarkerLine(u.text.trim()));
      if (!hasFnAbove) break;
    }
    if (l.size < threshold) {
      fnStart = k;
    } else {
      // 容忍脚注块内部偶发单行字号异常（只要上方紧邻 1~2 行仍是带注号的小字号行）
      const upper = lines.slice(Math.max(0, k - 2), k);
      const hasUpperFn = upper.some(
        (u) => u.y <= pageHeight * 0.78 && u.size < threshold && isFootnoteMarkerLine(u.text.trim()),
      );
      if (hasUpperFn) fnStart = k;
      else break;
    }
  }

  const enteredReferences = refHeadingIdx >= 0;
  if (fnStart >= lines.length) return { bodyLines: lines, fnLines: [], enteredReferences };

  // 文末参考文献标题之后的小字号条目全部属于正文参考文献，绝不归入页下注
  if (refHeadingIdx >= 0 && fnStart > refHeadingIdx) {
    return { bodyLines: lines, fnLines: [], enteredReferences: true };
  }

  // 若整栏从页面顶部 (>68% H) 起就没有任何正常正文字号行，说明该栏整体为小字号参考文献续页/附录/通栏表
  if (!opts.hasBodyAboveInPage && lines[0]!.y > pageHeight * 0.68 && !lines.slice(0, fnStart).some((u) => u.size >= threshold)) {
    return { bodyLines: lines, fnLines: [], enteredReferences };
  }

  // 若候选小字号块紧跟在表/图/框/缩略语标题之下（含跨整页续表 Table X (continued)），则主体为图表内容而非页下注
  let lastTableCapIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (!TABLE_CAPTION_RE.test(lines[i]!.text.trim())) continue;
    const bodyLinesBetween = i < fnStart ? lines.slice(i + 1, fnStart).filter((u) => u.size >= threshold).length : 0;
    if (i >= fnStart - 2 || bodyLinesBetween < 2) {
      lastTableCapIdx = i;
    }
  }
  if (lastTableCapIdx >= 0) {
    let realFnAfterTable = -1;
    for (let i = lastTableCapIdx + 1; i < lines.length; i++) {
      const cur = lines[i]!;
      const prev = lines[i - 1]!;
      if (
        cur.y <= pageHeight * 0.24 &&
        prev.y - cur.y >= docBodySize * 1.35 &&
        STRONG_FN_MARKER_RE.test(cur.text.trim())
      ) {
        realFnAfterTable = i;
        break;
      }
    }
    if (realFnAfterTable < 0) return { bodyLines: lines, fnLines: [], enteredReferences };
    fnStart = Math.max(fnStart, realFnAfterTable);
  }

  while (fnStart < lines.length && TABLE_SOURCE_RE.test(lines[fnStart]!.text.trim())) {
    fnStart++;
  }

  let candidateFn = lines.slice(fnStart);
  if (!candidateFn.length) return { bodyLines: lines, fnLines: [], enteredReferences };

  const firstMarkerIdx = candidateFn.findIndex((l) => isFootnoteMarkerLine(l.text.trim()));
  if (firstMarkerIdx < 0) return { bodyLines: lines, fnLines: [], enteredReferences };

  // 若候选块顶部存在无注号小字号行，仅在跨页脚注续行（非首页、位于页面底部 <=35% H 且行距紧凑）时保留，否则裁回正文
  if (firstMarkerIdx > 0) {
    const leading = candidateFn.slice(0, firstMarkerIdx + 1);
    let maxGap = 0;
    for (let i = 1; i < leading.length; i++) {
      maxGap = Math.max(maxGap, leading[i - 1]!.y - leading[i]!.y);
    }
    const isCrossPageContinuation =
      pdfPage > 1 && candidateFn[0]!.y <= pageHeight * 0.35 && maxGap <= docBodySize * 1.7;
    if (!isCrossPageContinuation) {
      fnStart += firstMarkerIdx;
      candidateFn = lines.slice(fnStart);
    }
  }

  // 西文页面/分栏的数字脚注不会出现在上半页（避免将正文内小字号编号列表误判为页下注）
  const regionHasCjk = lines.some((l) => CJK_RE.test(l.text));
  if (!regionHasCjk && candidateFn[0]!.y > pageHeight * 0.48 && !STRONG_FN_MARKER_RE.test(candidateFn[0]!.text.trim())) {
    const lowerIdx = candidateFn.findIndex((l) => l.y <= pageHeight * 0.45 && isFootnoteMarkerLine(l.text.trim()));
    if (lowerIdx < 0) return { bodyLines: lines, fnLines: [], enteredReferences };
    fnStart += lowerIdx;
    candidateFn = lines.slice(fnStart);
  }

  return { bodyLines: lines.slice(0, fnStart), fnLines: candidateFn, enteredReferences };
}

const PAGE_NO_RE = /^[·•●○\-—–―|｜\s]*(\d{1,4})[·•●○\-—–―|｜\s]*$/;
const PAGE_NO_EDGE_RE =
  /^[·•●○\-—–―|｜]*\s*(\d{1,4})\s*[·•●○\-—–―|｜]*\s+\S.*|.*\S\s+[·•●○\-—–―|｜]*\s*(\d{1,4})\s*[·•●○\-—–―|｜]*$/;

function pageNumberFrom(text: string): number | null {
  const t = normalizeFullwidthAlnum(text)
    .replace(/(?<=[·•●○\-—–―|｜\d])\s+(?=[·•●○\-—–―|｜\d])/g, '')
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
  let extOrExotic = 0;
  let cjk = 0;
  let common = 0;
  for (const ch of chars) {
    const cp = ch.codePointAt(0)!;
    if ((cp >= 0xe000 && cp <= 0xf8ff) || cp === 0xfffd || cp < 0x20 || (cp >= 0xf0000 && cp <= 0x10ffff)) bad++;
    else if (
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x2e80 && cp <= 0x2fdf) ||
      (cp >= 0x1100 && cp <= 0x19ff) ||
      (cp >= 0x0590 && cp <= 0x0dff)
    ) {
      extOrExotic++;
    }
    if (CJK_RE.test(ch)) {
      cjk++;
      if (COMMON_ZH.has(ch)) common++;
    }
  }
  if ((bad + extOrExotic) / chars.length > 0.08) return 'garbled';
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
    // 过滤方正/知网 PDF 偶发的零宽度隐形汉字重影（如与脚注 "*" 同坐标的 w=0 幻影字）
    if (CJK_RE.test(str.trim()) && raw.width < size * 0.05) continue;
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

function lineBridgesGutter(l: Line, g: number, docBodySize: number): boolean {
  if (l.items.some((it) => it.x < g - 2.5 && it.x + it.w > g + 2.5)) return true;
  const left = l.items.filter((it) => it.x + it.w / 2 < g);
  const right = l.items.filter((it) => it.x + it.w / 2 >= g);
  if (left.length > 0 && right.length > 0) {
    const leftMax = Math.max(...left.map((i) => i.x + i.w));
    const rightMin = Math.min(...right.map((i) => i.x));
    if (rightMin - leftMax < Math.max(7.5, Math.min(docBodySize, l.size) * 0.92)) return true;
  }
  return false;
}

/** 分离《世界知识》等期刊排在页面最外侧窄栏的小字号边注（旁注 ①、②），避免与正文栏水平混排。 */
function extractOuterMarginNotes(
  items: Item[],
  W: number,
  docBodySize: number,
): { mainItems: Item[]; marginFnLines: Line[] } {
  if (items.length < 15) return { mainItems: items, marginFnLines: [] };
  const threshold = docBodySize * 0.935;
  if (!items.some((i) => i.size >= threshold)) return { mainItems: items, marginFnLines: [] };

  const sides: { loFrac: number; hiFrac: number; minLeftRatio: number; minRightRatio: number; pickLeft: boolean }[] = [
    { loFrac: 0.10, hiFrac: 0.22, minLeftRatio: 0.015, minRightRatio: 0.70, pickLeft: true },
    { loFrac: 0.78, hiFrac: 0.90, minLeftRatio: 0.70, minRightRatio: 0.015, pickLeft: false },
  ];

  for (const side of sides) {
    const mg = detectGutter(items, W, 160, {
      loFrac: side.loFrac,
      hiFrac: side.hiFrac,
      minBins: 1,
      minLeftRatio: side.minLeftRatio,
      minRightRatio: side.minRightRatio,
    });
    if (mg === null) continue;
    if (items.some((it) => it.x < mg - 2 && it.x + it.w > mg + 2)) continue;
    const stripItems = items.filter((i) => (side.pickLeft ? i.x + i.w / 2 < mg : i.x + i.w / 2 >= mg));
    const mainItems = items.filter((i) => (side.pickLeft ? i.x + i.w / 2 >= mg : i.x + i.w / 2 < mg));
    const stripLines = buildLines(stripItems);
    if (
      stripLines.length >= 2 &&
      stripLines.every((l) => l.size < threshold) &&
      stripLines.some((l) => STRONG_FN_MARKER_RE.test(l.text.trim()))
    ) {
      return { mainItems, marginFnLines: stripLines };
    }
  }
  return { mainItems: items, marginFnLines: [] };
}

/** 跨全篇纯双栏页推算标准分栏中线比例（如 0.501），防止局部多列表格列缝喧宾夺主。 */
function inferDocGutterRatio(rawPages: RawPageData[], docBodySize: number): number | null {
  const ratios: number[] = [];
  for (const p of rawPages) {
    const { mainItems } = extractOuterMarginNotes(p.content, p.W, docBodySize);
    const g = detectGutter(mainItems, p.W, 320);
    if (g !== null) ratios.push(g / p.W);
  }
  if (!ratios.length) return null;
  ratios.sort((a, b) => a - b);
  const median = ratios[Math.floor(ratios.length / 2)]!;
  const close = ratios.filter((r) => Math.abs(r - median) <= 0.03);
  if (close.length >= 2 || (rawPages.length <= 2 && close.length >= 1)) {
    return close.reduce((s, v) => s + v, 0) / close.length;
  }
  return null;
}

interface TwoColPartition {
  gutter: number;
  above: Item[];
  leftCol: Item[];
  rightCol: Item[];
  below: Item[];
}

function partitionTwoColumns(
  items: Item[],
  W: number,
  H: number,
  docBodySize: number,
  opts: { preferredGutter?: number; strictGutter?: number; allowSmallOnly?: boolean } = {},
): TwoColPartition | null {
  const prelimLines = buildLines(items);
  if (prelimLines.length < 3) return null;
  const threshold = docBodySize * 0.935;
  const pageHasBodyFont = items.some((i) => i.size >= threshold);

  const probes: { g: number | null; bot: number; top: number }[] = [];
  const fullG = detectGutter(items, W, 200);
  if (fullG !== null) probes.push({ g: fullG, bot: 0, top: H });
  if (opts.preferredGutter !== undefined) {
    probes.push({ g: opts.preferredGutter, bot: 0, top: H });
  }
  for (const f of [0.68, 0.56, 0.44, 0.32, 0.20]) {
    const bandUp = items.filter((i) => i.y >= H * f);
    probes.push({ g: detectGutter(bandUp, W, 120), bot: H * f, top: H });
  }
  for (const f of [0.82, 0.70, 0.58, 0.45, 0.32]) {
    const bandLo = items.filter((i) => i.y <= H * f);
    probes.push({ g: detectGutter(bandLo, W, 120), bot: 0, top: H * f });
  }
  for (const [a, b] of [
    [0.20, 0.78],
    [0.28, 0.68],
    [0.35, 0.82],
  ]) {
    const bandMid = items.filter((i) => i.y >= H * a! && i.y <= H * b!);
    probes.push({ g: detectGutter(bandMid, W, 120), bot: H * a!, top: H * b! });
  }

  let bestCandidate: { score: number; part: TwoColPartition } | null = null;

  for (const p of probes) {
    if (p.g === null) continue;
    if (opts.strictGutter !== undefined && Math.abs(p.g - opts.strictGutter) > W * 0.06) continue;
    const g = p.g;

    // 遇到跨栏桥接行，或紧接在表格标题（Table X / 表 X）下的纯小字号表格区时切断双栏连续段
    const nonBridge: boolean[] = new Array<boolean>(prelimLines.length).fill(false);
    let inSmallTable = false;
    for (let idx = 0; idx < prelimLines.length; idx++) {
      const l = prelimLines[idx]!;
      const bridges = lineBridgesGutter(l, g, docBodySize);
      if (TABLE_CAPTION_RE.test(l.text.trim())) {
        const nextFew = prelimLines.slice(idx + 1, idx + 5);
        if (bridges || nextFew.some((n) => lineBridgesGutter(n, g, docBodySize)) || (pageHasBodyFont && nextFew.length >= 2 && nextFew.every((n) => n.size < threshold))) {
          inSmallTable = true;
        }
      } else if (inSmallTable && l.size >= threshold && !bridges) {
        inSmallTable = false;
      }
      nonBridge[idx] = !bridges && !inSmallTable;
    }

    let curStart = -1;
    for (let idx = 0; idx <= prelimLines.length; idx++) {
      const ok = idx < prelimLines.length && nonBridge[idx];
      if (ok && curStart < 0) curStart = idx;
      if (!ok && curStart >= 0) {
        const curEnd = idx - 1;
        const overlapsSeed = prelimLines[curStart]!.y >= p.bot - 2 && prelimLines[curEnd]!.y <= p.top + 2;
        if (overlapsSeed && curEnd - curStart >= 2) {
          const topIdx = curStart;
          let botIdx = curEnd;
          if (botIdx + 1 < prelimLines.length && botIdx > topIdx && TABLE_CAPTION_RE.test(prelimLines[botIdx]!.text.trim())) {
            botIdx--;
          }
          const topLine = prelimLines[topIdx]!;
          const botLine = prelimLines[botIdx]!;
          const twoColTop = topIdx === 0 ? H + 10 : (prelimLines[topIdx - 1]!.y + topLine.y) / 2;
          const twoColBot = botIdx === prelimLines.length - 1 ? -10 : (botLine.y + prelimLines[botIdx + 1]!.y) / 2;

          const mid = items.filter((i) => i.y >= twoColBot && i.y <= twoColTop);
          const leftCol = mid.filter((i) => i.x + i.w / 2 < g);
          const rightCol = mid.filter((i) => i.x + i.w / 2 >= g);
          const leftWeight = leftCol.reduce((s, i) => s + charVisualWeight(i.str), 0);
          const rightWeight = rightCol.reduce((s, i) => s + charVisualWeight(i.str), 0);
          const bodyWeight = mid
            .filter((i) => i.size >= threshold)
            .reduce((s, i) => s + charVisualWeight(i.str), 0);

          if (
            leftWeight >= 60 &&
            rightWeight >= 60 &&
            leftWeight >= (leftWeight + rightWeight) * 0.18 &&
            rightWeight >= (leftWeight + rightWeight) * 0.18 &&
            (!pageHasBodyFont || opts.allowSmallOnly || bodyWeight >= 80)
          ) {
            const prefBonus =
              opts.preferredGutter !== undefined && Math.abs(g - opts.preferredGutter) <= W * 0.025 ? 1.15 : 1.0;
            const score = (bodyWeight * 3 + leftWeight + rightWeight) * prefBonus;
            if (!bestCandidate || score > bestCandidate.score) {
              bestCandidate = {
                score,
                part: {
                  gutter: g,
                  above: items.filter((i) => i.y > twoColTop),
                  leftCol,
                  rightCol,
                  below: items.filter((i) => i.y < twoColBot),
                },
              };
            }
          }
        }
        curStart = -1;
      }
    }
  }

  return bestCandidate?.part ?? null;
}

/** 识别英文期刊（如 Elsevier/Springer）首页上半部“左侧窄栏 ARTICLE INFO/Keywords + 右侧宽栏 ABSTRACT”的非对称分栏。 */
function splitPageOneFrontMatter(aboveItems: Item[], W: number): Line[][] {
  if (!aboveItems.length) return [];
  const pLines = buildLines(aboveItems);
  const maxProbe = Math.min(18, Math.max(0, pLines.length - 3));
  for (let k = 0; k <= maxProbe; k++) {
    const yCutoff = k === 0 ? Infinity : (pLines[k - 1]!.y + pLines[k]!.y) / 2;
    const sub = aboveItems.filter((i) => i.y <= yCutoff);
    const sg = detectGutter(sub, W, 80, {
      loFrac: 0.18,
      hiFrac: 0.38,
      minBins: 3,
      minLeftRatio: 0.03,
      minRightRatio: 0.45,
    });
    if (sg === null) continue;
    if (sub.some((it) => it.x < sg - 2.5 && it.x + it.w > sg + 2.5)) continue;
    const leftLines = buildLines(sub.filter((i) => i.x + i.w / 2 < sg));
    const rightLines = buildLines(sub.filter((i) => i.x + i.w / 2 >= sg));
    if (leftLines.length >= 3 && rightLines.length >= 3) {
      const topLines = buildLines(aboveItems.filter((i) => i.y > yCutoff));
      return [topLines, leftLines, rightLines].filter((ls) => ls.length > 0);
    }
  }
  return [pLines];
}

function finalizePage(
  raw: RawPageData,
  docBodySize: number,
  inReferencesAtStart = false,
  docGutterRatio: number | null = null,
) {
  const { pdfPage, W, H, content, pageNo, header_text } = raw;

  // 先剥离外侧窄栏小字号边注（如《世界知识》旁注），再检测正文双栏并在各栏内部自底向上分离页下注
  const { mainItems, marginFnLines } = extractOuterMarginNotes(content, W, docBodySize);
  const preferredGutter = docGutterRatio !== null ? docGutterRatio * W : undefined;
  const part = partitionTwoColumns(mainItems, W, H, docBodySize, {
    preferredGutter,
    allowSmallOnly: inReferencesAtStart,
  });

  let body: string;
  let footnote: string;
  let orderedFirstPageLines: Line[] = [];
  let inRefs = inReferencesAtStart;

  if (part === null) {
    const split = splitFootnotesFromRegion(mainItems, docBodySize, H, pdfPage, { inReferences: inRefs });
    if (split.enteredReferences) inRefs = true;
    body = linesToParagraphs(split.bodyLines);
    footnote = [split.fnLines, marginFnLines]
      .map((lines) => linesToParagraphs(lines))
      .filter(Boolean)
      .join('\n');
    if (pdfPage === 1) orderedFirstPageLines = [...split.bodyLines, ...split.fnLines, ...marginFnLines];
  } else {
    const aboveBlocks = pdfPage === 1 ? splitPageOneFrontMatter(part.above, W) : part.above.length ? [buildLines(part.above)] : [];
    for (const blk of aboveBlocks) {
      if (blk.some((l) => REFERENCES_HEADING_RE.test(l.text.trim()))) inRefs = true;
    }

    const leftSplit = splitFootnotesFromRegion(part.leftCol, docBodySize, H, pdfPage, { inReferences: inRefs });
    if (leftSplit.enteredReferences) inRefs = true;
    const rightSplit = splitFootnotesFromRegion(part.rightCol, docBodySize, H, pdfPage, { inReferences: inRefs });
    if (rightSplit.enteredReferences) inRefs = true;

    const bodyBlocks: Line[][] = [...aboveBlocks, leftSplit.bodyLines, rightSplit.bodyLines];
    const fnBlocks: Line[][] = [leftSplit.fnLines, rightSplit.fnLines];
    const hasUpperBody = leftSplit.bodyLines.length > 0 || rightSplit.bodyLines.length > 0;

    // 若中部通栏图表下方仍有双栏正文，继续拆分下半部双栏
    const subPart =
      part.below.length >= 25
        ? partitionTwoColumns(part.below, W, H, docBodySize, {
            preferredGutter: part.gutter,
            strictGutter: part.gutter,
            allowSmallOnly: inRefs,
          })
        : null;
    if (subPart !== null) {
      if (subPart.above.length) {
        const midLines = buildLines(subPart.above);
        if (midLines.some((l) => REFERENCES_HEADING_RE.test(l.text.trim()))) inRefs = true;
        bodyBlocks.push(midLines);
      }
      const left2 = splitFootnotesFromRegion(subPart.leftCol, docBodySize, H, pdfPage, { inReferences: inRefs });
      if (left2.enteredReferences) inRefs = true;
      const right2 = splitFootnotesFromRegion(subPart.rightCol, docBodySize, H, pdfPage, { inReferences: inRefs });
      if (right2.enteredReferences) inRefs = true;
      const below2 = splitFootnotesFromRegion(subPart.below, docBodySize, H, pdfPage, {
        inReferences: inRefs,
        hasBodyAboveInPage: hasUpperBody || left2.bodyLines.length > 0 || right2.bodyLines.length > 0,
      });
      if (below2.enteredReferences) inRefs = true;
      bodyBlocks.push(left2.bodyLines, right2.bodyLines, below2.bodyLines);
      fnBlocks.push(left2.fnLines, right2.fnLines, below2.fnLines);
    } else if (part.below.length) {
      const belowSplit = splitFootnotesFromRegion(part.below, docBodySize, H, pdfPage, {
        inReferences: inRefs,
        hasBodyAboveInPage: hasUpperBody,
      });
      if (belowSplit.enteredReferences) inRefs = true;
      bodyBlocks.push(belowSplit.bodyLines);
      fnBlocks.push(belowSplit.fnLines);
    }
    if (marginFnLines.length) fnBlocks.push(marginFnLines);

    body = bodyBlocks
      .map((lines) => linesToParagraphs(lines))
      .filter(Boolean)
      .join('\n');
    footnote = fnBlocks
      .map((lines) => linesToParagraphs(lines))
      .filter(Boolean)
      .join('\n');
    if (pdfPage === 1) {
      orderedFirstPageLines = [...bodyBlocks.flat(), ...fnBlocks.flat()];
    }
  }

  const quality = assessQuality(body + footnote);
  const firstLines =
    pdfPage === 1
      ? orderedFirstPageLines.map((l) => ({ text: cleanExtractedText(l.text), size: l.size, y: l.y / H }))
      : [];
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
    inReferencesAfter: inRefs,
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
  const docGutterRatio = inferDocGutterRatio(rawPages, docBodySize);
  const pages: ExtractedPage[] = [];
  let firstPageLines: ExtractResult['first_page_lines'] = [];
  let inReferences = false;
  for (const raw of rawPages) {
    const r = finalizePage(raw, docBodySize, inReferences, docGutterRatio);
    pages.push(r.page);
    inReferences = r.inReferencesAfter;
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
