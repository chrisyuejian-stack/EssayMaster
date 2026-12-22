// 外部文献雷达：解析 CNKI 等平台导出的题录文本（RefWorks / EndNote / NoteExpress / RIS / 纯文本）。
// 纯函数，无 IO，便于单测。

export type RadarFormat = 'refworks' | 'endnote' | 'noteexpress' | 'ris' | 'plain';
export const RADAR_FORMATS = ['auto', 'refworks', 'endnote', 'noteexpress', 'ris', 'plain'] as const;

export interface RadarRecord {
  title: string;
  authors: string[];
  journal: string | null;
  pub_year: number | null;
  abstract: string | null;
  keywords: string[];
  raw: string;
}

export function detectRadarFormat(text: string): RadarFormat {
  if (/^\{(Reference Type|Title)\}\s*[:：]/m.test(text)) return 'noteexpress';
  if (/^TY {2}- /m.test(text)) return 'ris';
  if (/^RT\s+\S/m.test(text) && /^T1\s+\S/m.test(text)) return 'refworks';
  if (/^%[0TAJ]\s+\S/m.test(text)) return 'endnote';
  return 'plain';
}

/** 标题归一化（去标点空白、小写），用于去重。 */
export const normalizeTitle = (t: string): string => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

const splitList = (s: string): string[] =>
  s
    .split(/[;；,，、|]+/)
    .map((x) => x.trim())
    .filter(Boolean);

const parseYear = (s: string | undefined): number | null => {
  const m = s?.match(/(19|20)\d{2}/);
  return m ? Number(m[0]) : null;
};

type FieldMap = Record<string, 'title' | 'authors' | 'journal' | 'year' | 'abstract' | 'keywords'>;

interface TaggedSpec {
  lineRe: RegExp;
  /** 出现即开启新记录的标签 */
  startTags: string[];
  /** 出现即结束当前记录的标签 */
  endTags?: string[];
  map: FieldMap;
}

const SPECS: Record<Exclude<RadarFormat, 'plain'>, TaggedSpec> = {
  refworks: {
    lineRe: /^([A-Z][A-Z0-9])\s+(.*)$/,
    startTags: ['RT'],
    map: { T1: 'title', A1: 'authors', AU: 'authors', JF: 'journal', JO: 'journal', YR: 'year', K1: 'keywords', AB: 'abstract' },
  },
  endnote: {
    lineRe: /^%(\S)\s+(.*)$/,
    startTags: ['0'],
    map: { T: 'title', A: 'authors', J: 'journal', D: 'year', K: 'keywords', X: 'abstract' },
  },
  noteexpress: {
    lineRe: /^\{([^}]+)\}\s*[:：]\s*(.*)$/,
    startTags: ['Reference Type'],
    map: { Title: 'title', Author: 'authors', Journal: 'journal', Year: 'year', Keywords: 'keywords', Abstract: 'abstract' },
  },
  ris: {
    lineRe: /^([A-Z][A-Z0-9]) {2}- ?(.*)$/,
    startTags: ['TY'],
    endTags: ['ER'],
    map: { TI: 'title', T1: 'title', AU: 'authors', A1: 'authors', JO: 'journal', T2: 'journal', JF: 'journal', PY: 'year', Y1: 'year', KW: 'keywords', AB: 'abstract', N2: 'abstract' },
  },
};

function emptyRec(): { fields: Partial<Record<FieldMap[string], string[]>>; raw: string[] } {
  return { fields: {}, raw: [] };
}

function finalize(rec: ReturnType<typeof emptyRec>): RadarRecord | null {
  const f = rec.fields;
  const title = (f.title ?? []).join(' ').trim();
  if (!title) return null;
  return {
    title,
    authors: [...new Set((f.authors ?? []).flatMap(splitList))].slice(0, 30),
    journal: (f.journal ?? [])[0]?.trim() || null,
    pub_year: parseYear((f.year ?? [])[0]),
    abstract: (f.abstract ?? []).join(' ').trim() || null,
    keywords: [...new Set((f.keywords ?? []).flatMap(splitList))].slice(0, 30),
    raw: rec.raw.join('\n').slice(0, 8000),
  };
}

function parseTagged(text: string, spec: TaggedSpec): RadarRecord[] {
  const out: RadarRecord[] = [];
  let cur = emptyRec();
  let lastField: FieldMap[string] | null = null;
  const flush = () => {
    const r = finalize(cur);
    if (r) out.push(r);
    cur = emptyRec();
    lastField = null;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line.trim()) {
      // 空行：若当前记录已有标题则视为记录结束
      if (cur.fields.title?.length) flush();
      lastField = null;
      continue;
    }
    const m = line.match(spec.lineRe);
    if (m) {
      const tag = m[1]!;
      const val = (m[2] ?? '').trim();
      if (spec.startTags.includes(tag) && cur.raw.length) flush();
      cur.raw.push(line);
      if (spec.endTags?.includes(tag)) {
        flush();
        continue;
      }
      const field = spec.map[tag];
      if (field) {
        (cur.fields[field] ??= []).push(val);
        lastField = field;
      } else {
        lastField = null;
      }
    } else {
      cur.raw.push(line);
      // 续行：追加到上一字段
      if (lastField) {
        const arr = cur.fields[lastField]!;
        arr[arr.length - 1] = `${arr[arr.length - 1]} ${line.trim()}`;
      }
    }
  }
  flush();
  return out;
}

function parsePlain(text: string): RadarRecord[] {
  return text
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const title = lines[0]!.replace(/^\[?\d+\]?[.、\s]+/, '').replace(/\[J\].*$/, '').trim();
      const rest = lines.slice(1).join(' ');
      const kw = rest.match(/关键词[:：]\s*([^\n]+?)(?:摘要[:：]|$)/);
      const ab = rest.match(/摘要[:：]\s*(.+)$/);
      return {
        title,
        authors: [],
        journal: null,
        pub_year: parseYear(block),
        abstract: (ab?.[1] ?? rest).trim() || null,
        keywords: kw ? splitList(kw[1]!) : [],
        raw: block.slice(0, 8000),
      } satisfies RadarRecord;
    })
    .filter((r) => r.title.length >= 2);
}

export function parseRadarText(text: string, format: RadarFormat | 'auto' = 'auto'): { format: RadarFormat; records: RadarRecord[] } {
  const fmt = format === 'auto' ? detectRadarFormat(text) : format;
  const records = fmt === 'plain' ? parsePlain(text) : parseTagged(text, SPECS[fmt]);
  return { format: fmt, records };
}

// ---------------------------------------------------------------------------
// 文本相似度（查新用，确定性、无模型）
// ---------------------------------------------------------------------------

/** 高频但缺乏区分度的中文双字组。 */
const STOP_BIGRAMS = new Set([
  '研究', '国际', '关系', '问题', '分析', '理论', '视角', '基于', '以及', '一个', '我们', '进行', '发展', '影响', '作用', '机制',
  '的是', '中的', '政治', '世界', '国家', '路径', '逻辑', '框架', '解释', '因素', '变化', '探讨', '为例', '对于', '本文',
]);

export function bigrams(text: string): Set<string> {
  const s = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ');
  const out = new Set<string>();
  for (const seg of s.split(' ')) {
    const chars = [...seg];
    for (let i = 0; i + 1 < chars.length; i++) {
      const g = chars[i]! + chars[i + 1]!;
      if (!STOP_BIGRAMS.has(g)) out.add(g);
    }
  }
  return out;
}

/** query 的双字组被 doc 覆盖的比例（0–1）。 */
export function containment(query: Set<string>, doc: Set<string>): number {
  if (!query.size) return 0;
  let hit = 0;
  for (const g of query) if (doc.has(g)) hit++;
  return hit / query.size;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const g of a) if (b.has(g)) inter++;
  return inter / (a.size + b.size - inter);
}
