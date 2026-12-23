import { normalizeForExcerptMatch } from './excerpt';

/**
 * 证据台账引注语法：
 *   marker  := '[[' item (sep item)* ']]'
 *   item    := 'E' digits
 *   sep     := ',' | '，' | ';' | '；'   （分隔符两侧允许空白）
 * 页码、参见、ibid 等修饰语一律视为非法，避免导出时无法判定脚注形态。
 */
const EVIDENCE_MARKER_RE = /\[\[([^\]]*)\]\]/g;
const EVIDENCE_MARKER_INNER_RE = /^\s*E\d+(?:\s*[,，;；]\s*E\d+)*\s*$/i;
const EVIDENCE_CODE_RE = /E(\d+)/gi;

export interface ParsedEvidenceMarkers {
  codes: string[];
  invalid: string[];
}

export function parseEvidenceCitationMarkers(md: string): ParsedEvidenceMarkers {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const invalid: string[] = [];
  const invalidSeen = new Set<string>();
  let m: RegExpExecArray | null;
  EVIDENCE_MARKER_RE.lastIndex = 0;
  while ((m = EVIDENCE_MARKER_RE.exec(md)) !== null) {
    const raw = m[0]!;
    const inner = m[1] ?? '';
    if (!EVIDENCE_MARKER_INNER_RE.test(inner)) {
      if (!invalidSeen.has(raw)) {
        invalidSeen.add(raw);
        invalid.push(raw);
      }
      continue;
    }
    EVIDENCE_CODE_RE.lastIndex = 0;
    let cm: RegExpExecArray | null;
    while ((cm = EVIDENCE_CODE_RE.exec(inner)) !== null) {
      const code = `E${Number(cm[1])}`;
      if (!seen.has(code)) {
        seen.add(code);
        ordered.push(code);
      }
    }
  }
  return { codes: ordered, invalid };
}

/**
 * 从正文中提取合法 [[E1]] / [[E1, E3]] / [[E2；E5]] 形式的证据台账引用编号（按首次出现顺序去重）。
 * 非法标记中的编号不会被提取，保存分节稿时由 parseEvidenceCitationMarkers 另行拒收。
 */
export function extractEvidenceCodesFromMarkdown(md: string): string[] {
  return parseEvidenceCitationMarkers(md).codes;
}

/**
 * 统计学术正文字数：剥离 Markdown 标题符号与 [[E..]] 占位符后，汉字按 1 字计，英文/数字词按 1 词计。
 */
export function countAcademicWords(md: string): number {
  const cleaned = md
    .replace(/^#{1,6}\s+.*$/gm, '')
    .replace(/\[\[[^\]]*\]\]/g, '')
    .replace(/`[^`]*`/g, '');
  const cjk = (cleaned.match(/\p{Script=Han}/gu) ?? []).length;
  const nonCjk = cleaned.replace(/\p{Script=Han}/gu, ' ');
  const latinWords = (nonCjk.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) ?? []).length;
  return cjk + latinWords;
}

/** 常见通用学术连接短语：重合片段若仅为此类过渡语则不计入照搬报警。 */
const SAFE_CONNECTOR_NORMS = new Set(
  [
    '之所以是因为',
    '在一定程度上',
    '在此背景下',
    '从这个意义上说',
    '从这一意义上讲',
    '由此可见',
    '不仅如此而且',
    '与此形成鲜明对比的是',
    '需要进一步指出的是',
    '进而言之',
    '换言之',
  ].map(normalizeForExcerptMatch),
);

/**
 * 比对分节草稿与文法卡片原句（original_excerpt），检测超过阈值的连续汉字/英文词重合。
 * 先从草稿中剔除已获核验的库内直接引语（verifiedQuotes），避免合法引证被误判为照抄文法卡。
 */
export function detectStyleCardCopyOverlaps(
  draftMd: string,
  cards: { id: string; original_excerpt: string }[],
  verifiedQuotes: string[] = [],
): { card_id: string; overlap: string }[] {
  let maskedDraft = draftMd;
  for (const q of verifiedQuotes) {
    const trimmed = q.trim();
    if (trimmed.length >= 6) {
      maskedDraft = maskedDraft.split(trimmed).join(' ');
    }
  }
  const normDraft = normalizeForExcerptMatch(maskedDraft);
  if (normDraft.length < 12) return [];

  const hits: { card_id: string; overlap: string }[] = [];
  for (const c of cards) {
    const raw = c.original_excerpt.trim();
    const hasCjk = /\p{Script=Han}/u.test(raw);
    if (hasCjk) {
      const normCard = normalizeForExcerptMatch(raw);
      // 连续 >= 11 个汉字/字母数字重合视为疑似照搬原句表述（超过 8 字常规连接词上限并留安全余量）
      const minWindow = 11;
      if (normCard.length < minWindow) continue;
      let longest = '';
      for (let i = 0; i + minWindow <= normCard.length; i++) {
        if (!normDraft.includes(normCard.slice(i, i + minWindow))) continue;
        let len = minWindow;
        while (i + len < normCard.length && normDraft.includes(normCard.slice(i, i + len + 1))) {
          len++;
        }
        const cand = normCard.slice(i, i + len);
        if (!SAFE_CONNECTOR_NORMS.has(cand) && cand.length > longest.length) {
          longest = cand;
        }
        i += len - 1;
      }
      if (longest.length >= minWindow) {
        hits.push({ card_id: c.id, overlap: longest.slice(0, 36) });
      }
    } else {
      // 英文卡片：连续 >= 8 个实词完全重合报警
      const draftWords = maskedDraft
        .toLowerCase()
        .replace(/[^a-z0-9\s]+/g, ' ')
        .split(/\s+/)
        .filter(Boolean)
        .join(' ');
      const cardWords = raw
        .toLowerCase()
        .replace(/[^a-z0-9\s]+/g, ' ')
        .split(/\s+/)
        .filter(Boolean);
      const win = 8;
      if (cardWords.length < win) continue;
      for (let i = 0; i + win <= cardWords.length; i++) {
        const phrase = cardWords.slice(i, i + win).join(' ');
        if (draftWords.includes(phrase)) {
          hits.push({ card_id: c.id, overlap: phrase });
          break;
        }
      }
    }
  }
  return hits;
}

const DRAFT_CLICHES = [
  '值得注意的是',
  '总而言之',
  '综上所述',
  '不难发现',
  '众所周知',
  '毋庸置疑',
  '毫无疑问',
  '显而易见',
  '不可否认的是',
  '在当今世界',
];

/**
 * 旧版一体化检测（保留向后兼容）：AI 模板腔、连续段首同词重复 + 引注卫生。
 * P5 起，产线内文风检测改由 style-memory 仲裁层（evaluateDraftStyle）统一执行，
 * 分节稿保存只调用 detectCitationHygieneWarnings。
 */
export function detectDraftStyleWarnings(md: string): string[] {
  const warnings: string[] = [];
  const clicheHits = DRAFT_CLICHES.filter((p) => md.includes(p));
  if (/首先[\s\S]{0,500}其次/.test(md)) clicheHits.push('首先……其次');
  if (/第一[，,][\s\S]{0,500}第二[，,][\s\S]{0,500}第三[，,]/.test(md)) clicheHits.push('第一，……第二，……第三，');
  if (clicheHits.length) {
    warnings.push(`正文中出现 AI 模板套话：${clicheHits.join('、')}（请改为因果递进或实质命题衔接）。`);
  }

  // 连续自然段以相同四字连接词起首
  const paras = md
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 20 && !p.startsWith('#') && !p.startsWith('>'));
  for (let i = 1; i < paras.length; i++) {
    const a = paras[i - 1]!.slice(0, 4);
    const b = paras[i]!.slice(0, 4);
    if (/^[\u4e00-\u9fff]{4}$/.test(a) && a === b) {
      warnings.push(`相邻两段均以「${a}……」起首，句式趋于机械重复。`);
      break;
    }
  }
  warnings.push(...detectCitationHygieneWarnings(md));
  return warnings;
}

/**
 * 引注卫生检测（学术诚信层，优先于一切文风规则）：手写脚注号、裸作者年份引用、长直接引语未挂 [[E..]]。
 */
export function detectCitationHygieneWarnings(md: string): string[] {
  const warnings: string[] = [];
  // 检测脱离台账的手写角注或裸（作者，年份）引用
  const stripped = md.replace(/\[\[[^\]]*\]\]/g, '');
  if (/\[\^\d+\]|[①-⑳]/.test(stripped)) {
    warnings.push('正文含有手写脚注号（如 [^1] 或 ①）；产线分节稿中一切引注须统一使用 [[E..]] 证据台账占位符。');
  }
  if (/[（(][\u4e00-\u9fffA-Za-z·\s]{2,20}[，,]\s*(?:19|20)\d{2}(?:[：:]\s*\d+)?[)）]/.test(stripped)) {
    warnings.push('检测到未挂 [[E..]] 编号的括号作者年份引用；请将该文献先登记入证据台账并改用 [[E..]] 标注。');
  }

  // 检测带双引号的长直接引语却未紧随 [[E..]]
  const longQuotes = [...md.matchAll(/“([^”\n]{16,})”([^\n]{0,18})/g)];
  for (const qm of longQuotes) {
    const tail = qm[2] ?? '';
    if (!/\[\[[^\]]*E\d+/i.test(tail)) {
      warnings.push(`长直接引语「“${qm[1]!.slice(0, 18)}……”」后未紧跟 [[E..]] 台账编号；如系直接引用文献或档案，必须挂已核验证据编号。`);
      break;
    }
  }

  return warnings;
}
