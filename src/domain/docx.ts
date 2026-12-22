// 零外部依赖的学术级 Word (.docx / OOXML) 生成器（兼容 Cloudflare Workers workerd 与 Node 22）。
// 支持：中英双语封面题要、分级标题、首行缩进 2 字符正文、楷体引文块、学术三线表、原生 Word 页下注（w:footnotes）与悬挂缩进参考文献。

const encoder = new TextEncoder();

// ---------------------------------------------------------------------------
// 1. XML 1.0 安全转义（剔除非法控制字符，防止损坏 OOXML）
// ---------------------------------------------------------------------------

// eslint-disable-next-line no-control-regex
const ILLEGAL_XML_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g;

export function sanitizeXmlText(raw: string): string {
  return raw.replace(ILLEGAL_XML_CHARS_RE, '');
}

export function escapeXml(raw: string): string {
  return sanitizeXmlText(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function wText(raw: string): string {
  const clean = sanitizeXmlText(raw);
  const preserve = /^\s|\s$|\s{2,}/.test(clean);
  return `<w:t${preserve ? ' xml:space="preserve"' : ''}>${escapeXml(clean)}</w:t>`;
}

// ---------------------------------------------------------------------------
// 2. PKZIP 归档器（CRC32 + Web Standard deflate-raw / STORE）
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function deflateRaw(data: Uint8Array): Promise<{ compressed: Uint8Array; method: 0 | 8 }> {
  if (data.byteLength <= 64 || typeof CompressionStream === 'undefined') {
    return { compressed: data, method: 0 };
  }
  try {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    await writer.write(data as unknown as BufferSource);
    await writer.close();
    const out = new Uint8Array(await new Response(cs.readable).arrayBuffer());
    if (out.byteLength >= data.byteLength) {
      return { compressed: data, method: 0 };
    }
    return { compressed: out, method: 8 };
  } catch {
    return { compressed: data, method: 0 };
  }
}

function dosDateTime(d = new Date()): { time: number; date: number } {
  const year = Math.min(Math.max(d.getUTCFullYear(), 1980), 2107);
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hours = d.getUTCHours();
  const mins = d.getUTCMinutes();
  const secs = Math.floor(d.getUTCSeconds() / 2);
  return {
    time: ((hours << 11) | (mins << 5) | secs) & 0xffff,
    date: (((year - 1980) << 9) | (month << 5) | day) & 0xffff,
  };
}

export async function createZipArchive(files: { name: string; content: string | Uint8Array }[], now = new Date()): Promise<Uint8Array> {
  const { time, date } = dosDateTime(now);
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = encoder.encode(f.name);
    const raw = typeof f.content === 'string' ? encoder.encode(f.content) : f.content;
    const crc = crc32(raw);
    const { compressed, method } = await deflateRaw(raw);

    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8
    lv.setUint16(8, method, true);
    lv.setUint16(10, time, true);
    lv.setUint16(12, date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, compressed.byteLength, true);
    lv.setUint32(22, raw.byteLength, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    localChunks.push(local, compressed);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, time, true);
    cv.setUint16(14, date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compressed.byteLength, true);
    cv.setUint32(24, raw.byteLength, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralChunks.push(central);

    offset += local.byteLength + compressed.byteLength;
  }

  const centralSize = centralChunks.reduce((a, c) => a + c.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const total = offset + centralSize + eocd.byteLength;
  const result = new Uint8Array(total);
  let pos = 0;
  for (const chunk of localChunks) {
    result.set(chunk, pos);
    pos += chunk.byteLength;
  }
  for (const chunk of centralChunks) {
    result.set(chunk, pos);
    pos += chunk.byteLength;
  }
  result.set(eocd, pos);
  return result;
}

// ---------------------------------------------------------------------------
// 3. 学术 Markdown 行内与块级解析（统一承接脚注占位符）
// ---------------------------------------------------------------------------

/** 内部引注锚点标记：\uFFF9FN:12\uFFFA 代表第 12 号原生 Word 页下注。 */
export const INTERNAL_FN_TOKEN_PREFIX = '\uFFF9FN:';
export const INTERNAL_FN_TOKEN_SUFFIX = '\uFFFA';

export function makeInternalFootnoteToken(id: number): string {
  return `${INTERNAL_FN_TOKEN_PREFIX}${id}${INTERNAL_FN_TOKEN_SUFFIX}`;
}

export type DocxInlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'italic'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'footnote_ref'; id: number };

export type DocxBlock =
  | { kind: 'heading'; level: 1 | 2 | 3; tokens: DocxInlineToken[] }
  | { kind: 'paragraph'; tokens: DocxInlineToken[]; no_indent?: boolean }
  | { kind: 'blockquote'; tokens: DocxInlineToken[] }
  | { kind: 'list_item'; ordered: boolean; marker: string; tokens: DocxInlineToken[] }
  | { kind: 'table'; headers: DocxInlineToken[][]; rows: DocxInlineToken[][][] };

const INLINE_PATTERN = new RegExp(
  `(${INTERNAL_FN_TOKEN_PREFIX}(\\d+)${INTERNAL_FN_TOKEN_SUFFIX}|\\*\\*([^*\\n]+)\\*\\*|\\*([^*\\n]+)\\*|\`([^\`\\n]+)\`)`,
  'g',
);

const FOOTNOTE_TOKEN_RE = new RegExp(`${INTERNAL_FN_TOKEN_PREFIX}(\\d+)${INTERNAL_FN_TOKEN_SUFFIX}`, 'g');

/** 将加粗/斜体/代码片段中的内部脚注锚点拆出，避免 Word 丢失页下注引用。 */
function pushStyledWithFootnotes(tokens: DocxInlineToken[], kind: 'bold' | 'italic' | 'code', raw: string): void {
  FOOTNOTE_TOKEN_RE.lastIndex = 0;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = FOOTNOTE_TOKEN_RE.exec(raw)) !== null) {
    if (m.index > last) tokens.push({ kind, text: raw.slice(last, m.index) });
    tokens.push({ kind: 'footnote_ref', id: Number(m[1]) });
    last = m.index + m[0]!.length;
  }
  if (last < raw.length) tokens.push({ kind, text: raw.slice(last) });
}

export function parseInlineTokens(line: string): DocxInlineToken[] {
  const tokens: DocxInlineToken[] = [];
  let last = 0;
  INLINE_PATTERN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_PATTERN.exec(line)) !== null) {
    if (m.index > last) {
      tokens.push({ kind: 'text', text: line.slice(last, m.index) });
    }
    if (m[2] !== undefined) {
      tokens.push({ kind: 'footnote_ref', id: Number(m[2]) });
    } else if (m[3] !== undefined) {
      pushStyledWithFootnotes(tokens, 'bold', m[3]);
    } else if (m[4] !== undefined) {
      pushStyledWithFootnotes(tokens, 'italic', m[4]);
    } else if (m[5] !== undefined) {
      pushStyledWithFootnotes(tokens, 'code', m[5]);
    }
    last = m.index + m[0]!.length;
  }
  if (last < line.length) {
    tokens.push({ kind: 'text', text: line.slice(last) });
  }
  return tokens;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|')) return false;
  const cells = trimmed
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

/** 将已替换内部脚注锚点的章节正文 Markdown 解析为结构化块序列。 */
export function parseAcademicMarkdownBlocks(md: string): DocxBlock[] {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const blocks: DocxBlock[] = [];
  let paraBuffer: string[] = [];
  let quoteBuffer: string[] = [];

  const flushPara = () => {
    if (!paraBuffer.length) return;
    const joined = paraBuffer.join('').trim();
    paraBuffer = [];
    if (joined) blocks.push({ kind: 'paragraph', tokens: parseInlineTokens(joined) });
  };
  const flushQuote = () => {
    if (!quoteBuffer.length) return;
    const joined = quoteBuffer.join(' ').trim();
    quoteBuffer = [];
    if (joined) blocks.push({ kind: 'blockquote', tokens: parseInlineTokens(joined) });
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    if (!trimmed) {
      flushPara();
      flushQuote();
      continue;
    }

    // Markdown 表格（表头 + 分隔线 + 数据行）
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      flushPara();
      flushQuote();
      const headerCells = splitTableRow(trimmed).map(parseInlineTokens);
      i += 2;
      const rows: DocxInlineToken[][][] = [];
      while (i < lines.length && lines[i]!.trim().includes('|') && !isTableSeparatorLine(lines[i]!)) {
        const rowCells = splitTableRow(lines[i]!).map(parseInlineTokens);
        while (rowCells.length < headerCells.length) rowCells.push([]);
        rows.push(rowCells.slice(0, headerCells.length));
        i++;
      }
      i--;
      blocks.push({ kind: 'table', headers: headerCells, rows });
      continue;
    }

    // 标题（章节内部 # / ## 归一为一级节标题，### 为二级，#### 为三级）
    const hm = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (hm) {
      flushPara();
      flushQuote();
      const hashes = hm[1]!.length;
      const level: 1 | 2 | 3 = hashes <= 2 ? 1 : hashes === 3 ? 2 : 3;
      blocks.push({ kind: 'heading', level, tokens: parseInlineTokens(hm[2]!.trim()) });
      continue;
    }

    // 块引用
    const qm = /^>\s?(.*)$/.exec(trimmed);
    if (qm) {
      flushPara();
      quoteBuffer.push(qm[1]!.trim());
      continue;
    }
    flushQuote();

    // 无序 / 有序列表
    const ulm = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (ulm) {
      flushPara();
      blocks.push({ kind: 'list_item', ordered: false, marker: '• ', tokens: parseInlineTokens(ulm[1]!.trim()) });
      continue;
    }
    const olm = /^(\d+)\.\s+(.+)$/.exec(trimmed);
    if (olm) {
      flushPara();
      blocks.push({ kind: 'list_item', ordered: true, marker: `${olm[1]}. `, tokens: parseInlineTokens(olm[2]!.trim()) });
      continue;
    }

    // 常规自然段行合并（中文相邻行不额外插空格，拉丁字母之间补单空格）
    if (paraBuffer.length > 0) {
      const prev = paraBuffer[paraBuffer.length - 1]!;
      const needSpace = /[A-Za-z0-9,;:.]$/.test(prev) && /^[A-Za-z0-9(]/.test(trimmed);
      paraBuffer.push(needSpace ? ` ${trimmed}` : trimmed);
    } else {
      paraBuffer.push(trimmed);
    }
  }

  flushPara();
  flushQuote();
  return blocks;
}

// ---------------------------------------------------------------------------
// 4. OOXML 组件拼装（document.xml / footnotes.xml / styles.xml / settings.xml）
// ---------------------------------------------------------------------------

export interface DocxFootnoteItem {
  id: number;
  text: string;
}

export interface DocxManuscriptPayload {
  language: 'zh' | 'en';
  title: string;
  author?: string | null;
  affiliation?: string | null;
  fund_note?: string | null;
  abstract_zh?: string | null;
  keywords_zh?: string[];
  title_en?: string | null;
  abstract_en?: string | null;
  keywords_en?: string[];
  include_en_front_matter?: boolean;
  blocks: DocxBlock[];
  footnotes: DocxFootnoteItem[];
  bibliography?: {
    heading: string;
    entries: string[];
  } | null;
  created_at_iso?: string;
}

function renderInlineRuns(tokens: DocxInlineToken[], extraRPr = ''): string {
  const out: string[] = [];
  for (const t of tokens) {
    if (t.kind === 'footnote_ref') {
      out.push(`<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteReference w:id="${t.id}"/></w:r>`);
    } else if (t.kind === 'bold') {
      out.push(`<w:r><w:rPr>${extraRPr}<w:b/><w:bCs/></w:rPr>${wText(t.text)}</w:r>`);
    } else if (t.kind === 'italic') {
      out.push(`<w:r><w:rPr>${extraRPr}<w:i/><w:iCs/></w:rPr>${wText(t.text)}</w:r>`);
    } else if (t.kind === 'code') {
      out.push(
        `<w:r><w:rPr>${extraRPr}<w:rFonts w:ascii="Courier New" w:hAnsi="Courier New" w:eastAsia="宋体"/></w:rPr>${wText(t.text)}</w:r>`,
      );
    } else if (t.text) {
      out.push(`<w:r>${extraRPr ? `<w:rPr>${extraRPr}</w:rPr>` : ''}${wText(t.text)}</w:r>`);
    }
  }
  return out.join('');
}

function renderParagraph(styleId: string, runsXml: string, extraPPr = ''): string {
  return `<w:p><w:pPr><w:pStyle w:val="${styleId}"/>${extraPPr}</w:pPr>${runsXml}</w:p>`;
}

function renderLabeledMetaParagraph(label: string, content: string): string {
  return renderParagraph(
    'AbstractText',
    `<w:r><w:rPr><w:b/><w:bCs/></w:rPr>${wText(label)}</w:r><w:r>${wText(content)}</w:r>`,
  );
}

function renderAcademicTable(headers: DocxInlineToken[][], rows: DocxInlineToken[][][]): string {
  // 学术期刊标准三线表：顶线 1.5pt（sz=12），栏目底线 0.75pt（sz=6），底线 1.5pt（sz=12），无竖线
  const tblPr = `<w:tblPr>
    <w:tblW w:w="5000" w:type="pct"/>
    <w:jc w:val="center"/>
    <w:tblBorders>
      <w:top w:val="single" w:sz="12" w:space="0" w:color="000000"/>
      <w:left w:val="none" w:sz="0" w:space="0" w:color="auto"/>
      <w:bottom w:val="single" w:sz="12" w:space="0" w:color="000000"/>
      <w:right w:val="none" w:sz="0" w:space="0" w:color="auto"/>
      <w:insideH w:val="none" w:sz="0" w:space="0" w:color="auto"/>
      <w:insideV w:val="none" w:sz="0" w:space="0" w:color="auto"/>
    </w:tblBorders>
    <w:tblCellMar>
      <w:top w:w="80" w:type="dxa"/>
      <w:left w:w="120" w:type="dxa"/>
      <w:bottom w:w="80" w:type="dxa"/>
      <w:right w:w="120" w:type="dxa"/>
    </w:tblCellMar>
  </w:tblPr>`;

  const headerCellsXml = headers
    .map(
      (cell) => `<w:tc>
        <w:tcPr><w:tcBorders><w:bottom w:val="single" w:sz="6" w:space="0" w:color="000000"/></w:tcBorders></w:tcPr>
        <w:p><w:pPr><w:pStyle w:val="TableCell"/><w:jc w:val="center"/></w:pPr>${renderInlineRuns(cell, '<w:b/><w:bCs/>')}</w:p>
      </w:tc>`,
    )
    .join('');

  const bodyRowsXml = rows
    .map(
      (row) =>
        `<w:tr>${row
          .map(
            (cell) =>
              `<w:tc><w:tcPr/><w:p><w:pPr><w:pStyle w:val="TableCell"/></w:pPr>${renderInlineRuns(cell)}</w:p></w:tc>`,
          )
          .join('')}</w:tr>`,
    )
    .join('');

  return `<w:tbl>${tblPr}<w:tr><w:trPr><w:tblHeader/></w:trPr>${headerCellsXml}</w:tr>${bodyRowsXml}</w:tbl>`;
}

function buildDocumentXml(doc: DocxManuscriptPayload): string {
  const parts: string[] = [];

  // 1. 论文主标题
  parts.push(renderParagraph('PaperTitle', `<w:r>${wText(doc.title)}</w:r>`));

  // 2. 作者、单位与基金注
  if (doc.author?.trim()) {
    parts.push(renderParagraph('AuthorLine', `<w:r>${wText(doc.author.trim())}</w:r>`));
  }
  if (doc.affiliation?.trim()) {
    parts.push(renderParagraph('AffiliationLine', `<w:r>${wText(doc.affiliation.trim())}</w:r>`));
  }
  if (doc.fund_note?.trim()) {
    const label = doc.language === 'en' ? 'Funding / Note: ' : '【基金项目与作者注】';
    parts.push(renderLabeledMetaParagraph(label, doc.fund_note.trim()));
  }

  // 3. 中文摘要与关键词
  if (doc.abstract_zh?.trim()) {
    parts.push(renderLabeledMetaParagraph('【内容提要】', doc.abstract_zh.trim()));
  }
  if (doc.keywords_zh && doc.keywords_zh.length > 0) {
    parts.push(renderLabeledMetaParagraph('【关键词】', doc.keywords_zh.join('；')));
  }

  // 4. 英文标题、摘要与关键词（英文期刊始终展示；中文期刊填有英文题要且未显式关闭时展示）
  const showEn =
    doc.include_en_front_matter !== false &&
    Boolean(doc.title_en?.trim() || doc.abstract_en?.trim() || (doc.keywords_en && doc.keywords_en.length > 0));
  if (showEn) {
    if (doc.title_en?.trim() && doc.title_en.trim() !== doc.title.trim()) {
      parts.push(renderParagraph('EnTitle', `<w:r><w:rPr><w:b/><w:bCs/></w:rPr>${wText(doc.title_en.trim())}</w:r>`));
    }
    if (doc.abstract_en?.trim()) {
      parts.push(renderLabeledMetaParagraph('Abstract: ', doc.abstract_en.trim()));
    }
    if (doc.keywords_en && doc.keywords_en.length > 0) {
      parts.push(renderLabeledMetaParagraph('Keywords: ', doc.keywords_en.join('; ')));
    }
  }

  // 5. 正文各章节
  for (const b of doc.blocks) {
    if (b.kind === 'heading') {
      const style = b.level === 1 ? 'Heading1' : b.level === 2 ? 'Heading2' : 'Heading3';
      parts.push(renderParagraph(style, renderInlineRuns(b.tokens)));
    } else if (b.kind === 'paragraph') {
      const extraPPr = b.no_indent ? '<w:ind w:firstLine="0" w:firstLineChars="0"/>' : '';
      parts.push(renderParagraph('Normal', renderInlineRuns(b.tokens), extraPPr));
    } else if (b.kind === 'blockquote') {
      parts.push(renderParagraph('Quote', renderInlineRuns(b.tokens)));
    } else if (b.kind === 'list_item') {
      const markerRun = `<w:r>${wText(b.marker)}</w:r>`;
      parts.push(renderParagraph('ListParagraph', markerRun + renderInlineRuns(b.tokens)));
    } else if (b.kind === 'table') {
      parts.push(renderAcademicTable(b.headers, b.rows));
    }
  }

  // 6. 文末参考文献表（当引注模式包含参考文献时）
  if (doc.bibliography && doc.bibliography.entries.length > 0) {
    parts.push(renderParagraph('Heading1', `<w:r>${wText(doc.bibliography.heading)}</w:r>`));
    for (const entry of doc.bibliography.entries) {
      parts.push(renderParagraph('Bibliography', `<w:r>${wText(entry)}</w:r>`));
    }
  }

  // 标准 A4 页面设置（上下 2.54cm = 1440 twips，左右 3.17cm = 1800 twips）
  const sectPr = `<w:sectPr>
    <w:pgSz w:w="11906" w:h="16838"/>
    <w:pgMar w:top="1440" w:right="1800" w:bottom="1440" w:left="1800" w:header="851" w:footer="992" w:gutter="0"/>
  </w:sectPr>`;

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    ${parts.join('\n    ')}
    ${sectPr}
  </w:body>
</w:document>`;
}

function buildFootnotesXml(footnotes: DocxFootnoteItem[]): string {
  const itemsXml = footnotes
    .map(
      (fn) => `<w:footnote w:id="${fn.id}">
    <w:p>
      <w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr>
      <w:r><w:rPr><w:rStyle w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>
      <w:r>${wText(` ${fn.text}`)}</w:r>
    </w:p>
  </w:footnote>`,
    )
    .join('\n  ');

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:type="separator" w:id="-1">
    <w:p><w:r><w:separator/></w:r></w:p>
  </w:footnote>
  <w:footnote w:type="continuationSeparator" w:id="0">
    <w:p><w:r><w:continuationSeparator/></w:r></w:p>
  </w:footnote>
  ${itemsXml}
</w:footnotes>`;
}

function buildStylesXml(lang: 'zh' | 'en'): string {
  const firstLineTwips = lang === 'en' ? '720' : '480';
  const firstLineChars = lang === 'en' ? '' : ' w:firstLineChars="200"';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体" w:cs="Times New Roman"/>
        <w:sz w:val="24"/>
        <w:szCs w:val="24"/>
        <w:lang w:val="en-US" w:eastAsia="zh-CN"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:spacing w:after="0" w:line="360" w:lineRule="auto"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>

  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:pPr>
      <w:spacing w:before="0" w:after="0" w:line="360" w:lineRule="auto"/>
      <w:ind w:firstLine="${firstLineTwips}"${firstLineChars}/>
      <w:jc w:val="both"/>
    </w:pPr>
  </w:style>

  <w:style w:type="paragraph" w:styleId="PaperTitle">
    <w:name w:val="Paper Title"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:spacing w:before="120" w:after="160" w:line="360" w:lineRule="auto"/>
      <w:ind w:firstLine="0" w:firstLineChars="0"/>
      <w:jc w:val="center"/>
    </w:pPr>
    <w:rPr>
      <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="黑体"/>
      <w:b/><w:bCs/>
      <w:sz w:val="36"/><w:szCs w:val="36"/>
    </w:rPr>
  </w:style>

  <w:style w:type="paragraph" w:styleId="AuthorLine">
    <w:name w:val="Author Line"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:spacing w:before="0" w:after="60" w:line="300" w:lineRule="auto"/>
      <w:ind w:firstLine="0" w:firstLineChars="0"/>
      <w:jc w:val="center"/>
    </w:pPr>
    <w:rPr>
      <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="楷体"/>
      <w:sz w:val="24"/><w:szCs w:val="24"/>
    </w:rPr>
  </w:style>

  <w:style w:type="paragraph" w:styleId="AffiliationLine">
    <w:name w:val="Affiliation Line"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:spacing w:before="0" w:after="140" w:line="280" w:lineRule="auto"/>
      <w:ind w:firstLine="0" w:firstLineChars="0"/>
      <w:jc w:val="center"/>
    </w:pPr>
    <w:rPr>
      <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="楷体"/>
      <w:sz w:val="21"/><w:szCs w:val="21"/>
    </w:rPr>
  </w:style>

  <w:style w:type="paragraph" w:styleId="EnTitle">
    <w:name w:val="English Title"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:spacing w:before="160" w:after="80" w:line="300" w:lineRule="auto"/>
      <w:ind w:firstLine="0" w:firstLineChars="0"/>
      <w:jc w:val="center"/>
    </w:pPr>
    <w:rPr>
      <w:sz w:val="26"/><w:szCs w:val="26"/>
    </w:rPr>
  </w:style>

  <w:style w:type="paragraph" w:styleId="AbstractText">
    <w:name w:val="Abstract Text"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:spacing w:before="60" w:after="80" w:line="300" w:lineRule="auto"/>
      <w:ind w:left="240" w:right="240" w:firstLine="0" w:firstLineChars="0"/>
      <w:jc w:val="both"/>
    </w:pPr>
    <w:rPr>
      <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="楷体"/>
      <w:sz w:val="21"/><w:szCs w:val="21"/>
    </w:rPr>
  </w:style>

  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:pPr>
      <w:keepNext/>
      <w:spacing w:before="240" w:after="120" w:line="360" w:lineRule="auto"/>
      <w:ind w:firstLine="0" w:firstLineChars="0"/>
      <w:jc w:val="${lang === 'zh' ? 'center' : 'left'}"/>
      <w:outlineLvl w:val="0"/>
    </w:pPr>
    <w:rPr>
      <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="黑体"/>
      <w:b/><w:bCs/>
      <w:sz w:val="28"/><w:szCs w:val="28"/>
    </w:rPr>
  </w:style>

  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:pPr>
      <w:keepNext/>
      <w:spacing w:before="180" w:after="80" w:line="360" w:lineRule="auto"/>
      <w:ind w:firstLine="0" w:firstLineChars="0"/>
      <w:jc w:val="left"/>
      <w:outlineLvl w:val="1"/>
    </w:pPr>
    <w:rPr>
      <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="楷体"/>
      <w:b/><w:bCs/>
      <w:sz w:val="24"/><w:szCs w:val="24"/>
    </w:rPr>
  </w:style>

  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:pPr>
      <w:keepNext/>
      <w:spacing w:before="120" w:after="60" w:line="360" w:lineRule="auto"/>
      <w:ind w:firstLine="${firstLineTwips}"${firstLineChars}/>
      <w:jc w:val="left"/>
      <w:outlineLvl w:val="2"/>
    </w:pPr>
    <w:rPr>
      <w:b/><w:bCs/>
      <w:sz w:val="24"/><w:szCs w:val="24"/>
    </w:rPr>
  </w:style>

  <w:style w:type="paragraph" w:styleId="Quote">
    <w:name w:val="Quote"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:spacing w:before="80" w:after="80" w:line="300" w:lineRule="auto"/>
      <w:ind w:left="480" w:right="240" w:firstLine="0" w:firstLineChars="0"/>
      <w:jc w:val="both"/>
    </w:pPr>
    <w:rPr>
      <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="楷体"/>
      <w:sz w:val="21"/><w:szCs w:val="21"/>
    </w:rPr>
  </w:style>

  <w:style w:type="paragraph" w:styleId="ListParagraph">
    <w:name w:val="List Paragraph"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:ind w:left="480" w:hanging="240" w:firstLine="0" w:firstLineChars="0"/>
    </w:pPr>
  </w:style>

  <w:style w:type="paragraph" w:styleId="TableCell">
    <w:name w:val="Table Cell"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:spacing w:before="20" w:after="20" w:line="260" w:lineRule="auto"/>
      <w:ind w:firstLine="0" w:firstLineChars="0"/>
      <w:jc w:val="left"/>
    </w:pPr>
    <w:rPr>
      <w:sz w:val="21"/><w:szCs w:val="21"/>
    </w:rPr>
  </w:style>

  <w:style w:type="paragraph" w:styleId="Bibliography">
    <w:name w:val="Bibliography"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:spacing w:before="0" w:after="60" w:line="300" w:lineRule="auto"/>
      <w:ind w:left="420" w:hanging="420" w:firstLine="0" w:firstLineChars="0"/>
      <w:jc w:val="both"/>
    </w:pPr>
    <w:rPr>
      <w:sz w:val="21"/><w:szCs w:val="21"/>
    </w:rPr>
  </w:style>

  <w:style w:type="paragraph" w:styleId="FootnoteText">
    <w:name w:val="footnote text"/>
    <w:pPr>
      <w:spacing w:before="0" w:after="20" w:line="240" w:lineRule="auto"/>
      <w:ind w:left="240" w:hanging="240" w:firstLine="0" w:firstLineChars="0"/>
      <w:jc w:val="both"/>
    </w:pPr>
    <w:rPr>
      <w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="宋体"/>
      <w:sz w:val="18"/><w:szCs w:val="18"/>
    </w:rPr>
  </w:style>

  <w:style w:type="character" w:styleId="FootnoteReference">
    <w:name w:val="footnote reference"/>
    <w:rPr>
      <w:vertAlign w:val="superscript"/>
    </w:rPr>
  </w:style>
</w:styles>`;
}

function buildSettingsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnotePr>
    <w:numFmt w:val="decimal"/>
    <w:footnote w:id="-1"/>
    <w:footnote w:id="0"/>
  </w:footnotePr>
  <w:compat>
    <w:useFELayout/>
  </w:compat>
</w:settings>`;
}

function buildContentTypesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
  <Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`;
}

function buildRootRelsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`;
}

function buildDocumentRelsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>
</Relationships>`;
}

function buildCorePropsXml(title: string, author: string | null | undefined, iso: string): string {
  const creator = author?.trim() || 'EssayMaster';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
                   xmlns:dc="http://purl.org/dc/elements/1.1/"
                   xmlns:dcterms="http://purl.org/dc/terms/"
                   xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(title)}</dc:title>
  <dc:creator>${escapeXml(creator)}</dc:creator>
  <cp:lastModifiedBy>EssayMaster</cp:lastModifiedBy>
  <dcterms:created xsi:type="dcterms:W3CDTF">${escapeXml(iso)}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">${escapeXml(iso)}</dcterms:modified>
</cp:coreProperties>`;
}

function buildAppPropsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>EssayMaster Academic Pipeline</Application>
</Properties>`;
}

/** 生成完整的 .docx 二进制字节流。 */
export async function buildManuscriptDocx(payload: DocxManuscriptPayload): Promise<Uint8Array> {
  const iso = payload.created_at_iso ?? new Date().toISOString();
  const files = [
    { name: '[Content_Types].xml', content: buildContentTypesXml() },
    { name: '_rels/.rels', content: buildRootRelsXml() },
    { name: 'docProps/core.xml', content: buildCorePropsXml(payload.title, payload.author, iso) },
    { name: 'docProps/app.xml', content: buildAppPropsXml() },
    { name: 'word/_rels/document.xml.rels', content: buildDocumentRelsXml() },
    { name: 'word/styles.xml', content: buildStylesXml(payload.language) },
    { name: 'word/settings.xml', content: buildSettingsXml() },
    { name: 'word/footnotes.xml', content: buildFootnotesXml(payload.footnotes) },
    { name: 'word/document.xml', content: buildDocumentXml(payload) },
  ];
  return createZipArchive(files, new Date(iso));
}
