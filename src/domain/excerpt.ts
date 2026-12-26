import type { PageRow } from '../db/papers';

export type PageExcerptSource = Pick<PageRow, 'pdf_page' | 'body_text' | 'footnote_text'>;

export type ExcerptSourceType = 'body' | 'footnote';

export type ExcerptCheckResult =
  | {
      ok: true;
      matched_pdf_page: number;
      matched_in: 'body' | 'footnote' | 'cross_page';
      adjusted_from?: number;
    }
  | {
      ok: false;
      code: 'page_out_of_range' | 'excerpt_too_short' | 'ellipsis_elision' | 'excerpt_not_found';
      reason: string;
      found_pdf_page?: number;
      found_in?: ExcerptSourceType;
      nearest_snippet?: string;
    };

/** 全角英数字转半角。 */
function halfwidthAlnum(s: string): string {
  return s.replace(/[\uff10-\uff19\uff21-\uff3a\uff41-\uff5a]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

/**
 * 归一化文本以做逐字子串核验：
 * 1. 转半角英数字并小写；
 * 2. 剥离行内上标注号（①-⑳、[1]、〔2〕、∗ 等），使摘录保留或省略注号均能匹配；
 * 3. 仅保留汉字、字母与常规数字，忽略全部空白、换行连字符与中英文标点差异。
 */
export function normalizeForExcerptMatch(raw: string): string {
  return halfwidthAlnum(raw)
    .toLowerCase()
    .replace(/\[\d{1,3}\]|［\d{1,3}］|〔\d{1,3}〕|[①-⑳]|[⁰¹²³⁴⁵⁶⁷⁸⁹]+|[*∗＊※†‡]+/g, '')
    .replace(/[^\p{Script=Han}a-z0-9]+/gu, '');
}

/**
 * 在指定页（或相邻页 / 跨页边界）核验 original_excerpt 是否逐字存在于原文正文或页下注中。
 */
export function verifyExcerptOnPages(
  excerpt: string,
  pageNum: number,
  pages: PageExcerptSource[],
  pageCount: number,
): ExcerptCheckResult {
  if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > Math.max(pageCount, 1)) {
    return {
      ok: false,
      code: 'page_out_of_range',
      reason: `excerpt_pdf_page=${pageNum} 超出本文 PDF 页码范围（1..${pageCount}）。`,
    };
  }

  const normExcerpt = normalizeForExcerptMatch(excerpt);
  const normCleanedExcerpt = normalizeForExcerptMatch(cleanExcerptText(excerpt));
  const hasCjk = /\p{Script=Han}/u.test(normExcerpt);
  const minLen = hasCjk ? 8 : 20;
  if (normExcerpt.length < minLen) {
    return {
      ok: false,
      code: 'excerpt_too_short',
      reason: `original_excerpt 有效文字过短（归一化后仅 ${normExcerpt.length} 字，需不少于 ${minLen} 字），请摘录完整示范句。`,
    };
  }

  const byPage = new Map<number, { body: string; fn: string; cleanBody: string; cleanFn: string }>();
  for (const p of pages) {
    byPage.set(p.pdf_page, {
      body: normalizeForExcerptMatch(p.body_text ?? ''),
      fn: normalizeForExcerptMatch(p.footnote_text ?? ''),
      cleanBody: normalizeForExcerptMatch(cleanExcerptText(p.body_text ?? '')),
      cleanFn: normalizeForExcerptMatch(cleanExcerptText(p.footnote_text ?? '')),
    });
  }

  const matchesHay = (hay: string, cleanHay: string): boolean =>
    hay.includes(normExcerpt) ||
    (normCleanedExcerpt.length >= minLen && (hay.includes(normCleanedExcerpt) || cleanHay.includes(normCleanedExcerpt)));

  const checkSingle = (n: number): 'body' | 'footnote' | null => {
    const pg = byPage.get(n);
    if (!pg) return null;
    if (matchesHay(pg.body, pg.cleanBody)) return 'body';
    if (matchesHay(pg.fn, pg.cleanFn)) return 'footnote';
    if (matchesHay(pg.body + pg.fn, pg.cleanBody + pg.cleanFn)) return 'body';
    return null;
  };

  // 1. 优先匹配指定页
  const direct = checkSingle(pageNum);
  if (direct) return { ok: true, matched_pdf_page: pageNum, matched_in: direct };

  // 2. 相邻单页（容忍跨页阅读时页码标偏 ±1 页）
  for (const adj of [pageNum - 1, pageNum + 1]) {
    if (adj < 1 || adj > pageCount) continue;
    const hit = checkSingle(adj);
    if (hit) return { ok: true, matched_pdf_page: adj, matched_in: hit, adjusted_from: pageNum };
  }

  // 3. 跨页连续句（上一页末尾接本页开头，或本页末尾接下一页开头）
  const prev = byPage.get(pageNum - 1);
  const cur = byPage.get(pageNum);
  const next = byPage.get(pageNum + 1);
  if (prev && cur && ((prev.body + cur.body).includes(normExcerpt) || (prev.fn + cur.fn).includes(normExcerpt))) {
    return { ok: true, matched_pdf_page: pageNum, matched_in: 'cross_page' };
  }
  if (cur && next && ((cur.body + next.body).includes(normExcerpt) || (cur.fn + next.fn).includes(normExcerpt))) {
    return { ok: true, matched_pdf_page: pageNum, matched_in: 'cross_page' };
  }

  if (/…|\.{3,}|⋯/.test(excerpt)) {
    return {
      ok: false,
      code: 'ellipsis_elision',
      reason: `original_excerpt 未在第 ${pageNum} 页（及相邻页）匹配成功，且摘录中含有省略号。original_excerpt 必须是连续原句（不可用“……”删节中间字词）；带省略号的关联词搭配请放入 connectors 字段。`,
    };
  }

  const elsewhere = findExcerptElsewhere(normExcerpt, pages, pageNum);
  if (elsewhere) {
    const where = elsewhere.found_in === 'footnote' ? '页下注' : '正文';
    return {
      ok: false,
      code: 'excerpt_not_found',
      reason: `original_excerpt 未能在 PDF 第 ${pageNum} 页（及相邻页）匹配，但在第 ${elsewhere.found_pdf_page} 页${where}中找到相同原句。请将 excerpt_pdf_page 改为 ${elsewhere.found_pdf_page} 后重试。`,
      found_pdf_page: elsewhere.found_pdf_page,
      found_in: elsewhere.found_in,
    };
  }

  const nearest = nearestPageSnippet(excerpt, pages.find((p) => p.pdf_page === pageNum) ?? pages.find((p) => p.pdf_page === pageNum - 1) ?? pages[0]);
  return {
    ok: false,
    code: 'excerpt_not_found',
    reason: nearest
      ? `original_excerpt 未能在 PDF 第 ${pageNum} 页（及相邻页）的正文或页下注中逐字匹配。目标页最接近的原文片段：「${nearest}」。请对照该片段复制真实连续原句。`
      : `original_excerpt 未能在 PDF 第 ${pageNum} 页（及相邻页）的正文或页下注中逐字匹配。请先调用 read_paper_pages 读取对应页，复制真实连续原句。`,
    ...(nearest ? { nearest_snippet: nearest } : {}),
  };
}

function findExcerptElsewhere(
  normExcerpt: string,
  pages: PageExcerptSource[],
  requestedPage: number,
): { found_pdf_page: number; found_in: ExcerptSourceType } | null {
  for (const p of pages) {
    if (Math.abs(p.pdf_page - requestedPage) <= 1) continue;
    const body = normalizeForExcerptMatch(p.body_text ?? '');
    const fn = normalizeForExcerptMatch(p.footnote_text ?? '');
    if (body.includes(normExcerpt)) return { found_pdf_page: p.pdf_page, found_in: 'body' };
    if (fn.includes(normExcerpt)) return { found_pdf_page: p.pdf_page, found_in: 'footnote' };
    if ((body + fn).includes(normExcerpt)) return { found_pdf_page: p.pdf_page, found_in: 'body' };
  }
  return null;
}

function longestContainedSlice(needle: string, haystack: string): { slice: string; index: number } | null {
  const src = needle.trim();
  if (src.length < 4 || !haystack) return null;
  let best: { slice: string; index: number } | null = null;
  let lo = 4;
  let hi = src.length;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    let found: { slice: string; index: number } | null = null;
    for (let i = 0; i + mid <= src.length; i++) {
      const sub = src.slice(i, i + mid);
      const idx = haystack.indexOf(sub);
      if (idx >= 0) {
        found = { slice: sub, index: idx };
        break;
      }
    }
    if (found) {
      best = found;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function clipSnippet(text: string, index: number, matchLen: number, radius = 36): string {
  const s = Math.max(0, index - radius);
  const e = Math.min(text.length, index + matchLen + radius);
  return `${s > 0 ? '…' : ''}${text.slice(s, e)}${e < text.length ? '…' : ''}`;
}

function nearestPageSnippet(excerpt: string, page: PageExcerptSource | undefined): string | undefined {
  if (!page) return undefined;
  const body = page.body_text ?? '';
  const fn = page.footnote_text ?? '';
  const bodyHit = longestContainedSlice(excerpt, body);
  const fnHit = longestContainedSlice(excerpt, fn);
  const pick =
    bodyHit && fnHit ? (bodyHit.slice.length >= fnHit.slice.length ? { hit: bodyHit, text: body } : { hit: fnHit, text: fn }) : bodyHit ? { hit: bodyHit, text: body } : fnHit ? { hit: fnHit, text: fn } : null;
  if (pick) return clipSnippet(pick.text, pick.hit.index, pick.hit.slice.length);
  const fallback = (body || fn).trim();
  return fallback ? `${fallback.slice(0, 80)}${fallback.length > 80 ? '…' : ''}` : undefined;
}

export interface SkeletonValidationResult {
  ok: boolean;
  normalized_skeleton: string;
  placeholders: string[];
  warnings: string[];
  code?: 'missing_placeholder' | 'skeleton_too_bare';
  reason?: string;
}

const GENERIC_CASE_WORDS = new Set([
  '大国',
  '小国',
  '强国',
  '弱国',
  '中等强国',
  '霸权国',
  '崛起国',
  '守成国',
  '国际',
  '国家',
  '地区',
  '区域',
  '全球',
  '世界',
  '体系',
  '双边',
  '多边',
  '同盟',
  '联盟',
  '伙伴',
  '组织',
  '制度',
  '政府',
  '外交',
  '安全',
  '经济',
  '战略',
  '政策',
  '危机',
  '冲突',
  '合作',
  '竞争',
  '谈判',
  '改革',
]);

const COMMON_PROPER_NOUN_RE =
  /(?:美国|中国|俄罗斯|苏联|日本|德国|英国|法国|印度|朝鲜|韩国|越南|菲律宾|印度尼西亚|印尼|马来西亚|新加坡|泰国|缅甸|澳大利亚|加拿大|巴西|伊朗|以色列|沙特|土耳其|乌克兰|欧盟|东盟|北约|联合国|世贸组织|世界银行|国际货币基金组织|亚投行|一带一路|门罗主义|冷战|二战|(?<![这统同])一战(?![略场线役])|特朗普|拜登|奥巴马|普京)(?![^\[]*\])/g;

/** 英文句法骨架里常见的句首/功能词，避免把普通大写词一律当成人名。 */
const ENGLISH_SKELETON_STOPWORDS = new Set(
  [
    'The',
    'This',
    'That',
    'These',
    'Those',
    'There',
    'Here',
    'Then',
    'Than',
    'Thus',
    'Hence',
    'However',
    'Although',
    'Though',
    'Because',
    'Since',
    'While',
    'When',
    'Where',
    'After',
    'Before',
    'Until',
    'Unless',
    'Whether',
    'Instead',
    'Rather',
    'Meanwhile',
    'Moreover',
    'Furthermore',
    'Nevertheless',
    'Nonetheless',
    'Therefore',
    'Indeed',
    'Still',
    'Yet',
    'Also',
    'Even',
    'Only',
    'Just',
    'Both',
    'Each',
    'Some',
    'Many',
    'Most',
    'Such',
    'Same',
    'Other',
    'Another',
    'Their',
    'What',
    'Which',
    'Who',
    'Whom',
    'Whose',
    'With',
    'From',
    'Into',
    'Over',
    'Under',
    'About',
    'Against',
    'Between',
    'Among',
    'Through',
    'During',
    'Without',
    'Within',
    'Across',
    'Upon',
    'Once',
    'First',
    'Second',
    'Third',
    'Finally',
    'Overall',
    'Importantly',
    'Notably',
    'A',
    'An',
    'For',
    'Nor',
    'But',
    'And',
    'Or',
    'If',
    'As',
    'By',
    'On',
    'In',
    'At',
    'To',
    'Of',
    'International',
    'Domestic',
    'Foreign',
    'Global',
    'Regional',
    'National',
    'Bilateral',
    'Multilateral',
    'States',
    'State',
    'Power',
    'Powers',
    'Interest',
    'Interests',
    'Security',
    'Dilemma',
    'Scholars',
    'Scholar',
    'English',
    'School',
    'Schools',
    'Liberal',
    'Liberalism',
    'Constructivist',
    'Constructivism',
    'Realist',
    'Realism',
    'Institutional',
    'Institutionalism',
    'Institution',
    'Institutions',
    'Research',
    'Studies',
    'Study',
    'Recent',
    'Current',
    'Existing',
    'Previous',
    'Prior',
    'Earlier',
    'Later',
    'Subsequent',
    'Related',
    'Relevant',
    'Major',
    'Main',
    'Central',
    'Core',
    'Key',
    'Primary',
    'Secondary',
    'General',
    'Specific',
    'Particular',
    'Certain',
    'Various',
    'Several',
    'Numerous',
    'Different',
    'Similar',
    'Common',
    'Traditional',
    'Classical',
    'Modern',
    'Contemporary',
    'Critical',
    'Normative',
    'Empirical',
    'Theoretical',
    'Analytical',
    'Comparative',
    'Historical',
    'Structural',
    'Systemic',
    'Domestic',
    'Behavior',
    'Behaviour',
    'Theory',
    'Theories',
    'Approach',
    'Approaches',
    'Account',
    'Accounts',
    'Argument',
    'Arguments',
    'Claim',
    'Claims',
    'Finding',
    'Findings',
    'Evidence',
    'Analysis',
    'Debate',
    'Literature',
    'Framework',
    'Mechanism',
    'Mechanisms',
    'Process',
    'Processes',
    'Outcome',
    'Outcomes',
    'Constraint',
    'Constraints',
    'Condition',
    'Conditions',
    'Factor',
    'Factors',
    'Norm',
    'Norms',
    'Rule',
    'Rules',
    'Order',
    'System',
    'Systems',
    'Alliance',
    'Alliances',
    'Conflict',
    'Conflicts',
    'Cooperation',
    'Competition',
    'Bargaining',
    'Deterrence',
    'Hegemony',
    'Balance',
    'Polarity',
    'Anarchy',
    'Sovereignty',
    'Legitimacy',
    'Identity',
    'Culture',
    'Perception',
    'Perceptions',
    'Strategy',
    'Strategies',
    'Policy',
    'Policies',
    'Decision',
    'Decisions',
    'Leaders',
    'Leadership',
    'Actors',
    'Actor',
    'Agents',
    'Agent',
    'Units',
    'Level',
    'Levels',
    'Layer',
    'Layers',
    'Dimension',
    'Dimensions',
    'Perspective',
    'Perspectives',
    'Puzzle',
    'Question',
    'Problem',
    'Issue',
    'Issues',
    'Case',
    'Cases',
    'Data',
    'Method',
    'Methods',
    'Design',
    'Model',
    'Models',
    'Hypothesis',
    'Variable',
    'Variables',
    'Result',
    'Results',
    'Effect',
    'Effects',
    'Impact',
    'Impacts',
    'Role',
    'Roles',
    'Path',
    'Paths',
    'Way',
    'Ways',
    'Form',
    'Forms',
    'Type',
    'Types',
    'Kind',
    'Kinds',
    'Part',
    'Parts',
    'Section',
    'Chapter',
    'Article',
    'Paper',
    'Book',
    'Author',
    'Authors',
    'Writer',
    'Writers',
    'Reader',
    'Readers',
    'Analyst',
    'Analysts',
    'Observer',
    'Observers',
    'Critic',
    'Critics',
    'Advocate',
    'Advocates',
    'Opponent',
    'Opponents',
    'Proponent',
    'Proponents',
  ].map((w) => w.toLowerCase()),
);

/** 归因动词前的通用学术主语，避免把「本文认为」「既有研究指出」误判为人名。 */
const GENERIC_ATTRIBUTION_SUBJECTS = new Set([
  '本文',
  '本章',
  '本节',
  '作者',
  '笔者',
  '学者',
  '有学者',
  '研究',
  '文章',
  '我们',
  '他们',
  '她们',
  '有人',
  '论者',
  '学界',
  '前人',
  '双方',
  '各方',
  '对方',
  '决策者',
  '行为体',
  '国家',
  '政府',
  '批评者',
  '支持者',
  '反对者',
  '既有研究',
  '现有研究',
  '已有研究',
  '相关文献',
  '主流观点',
  '上述研究',
  '这些研究',
  '该项研究',
  '此项研究',
  '既有文献',
  '现有文献',
  '现实主义',
  '理想主义',
  '建构主义',
  '自由主义',
  '制度主义',
  '马克思主义',
  '新现实主义',
  '新古典现实主义',
  '后来者',
  '研究者',
  '分析者',
  '评论者',
  '西方学者',
  '国内学者',
  '国外学者',
  '前者',
  '后者',
  '随后',
  '其后',
  '此前',
  '此后',
  '以上',
  '以下',
  '上文',
  '下文',
  '前文',
  '后文',
  '各国',
  '各方',
  '双方',
  '人们',
  '众人',
  '诸位',
]);

const GENERIC_SUBJECT_TAIL_RE =
  /(?:主义|理论|学派|范式|路径|机制|逻辑|框架|视角|层次|层面|维度|学者|研究|文献|观点|作者|论者|学界|研究者|分析者|评论者|后来者|者|解释|分析|观察|经验|证据|材料|文件|数据|结果|结论|发现|统计|报告|评估|测算|判断|假说|命题|论述|讨论|比较|考察|梳理|归纳|推论|模型|传统|脉络|各国|各方|双方|人们)$/u;
const TRAILING_ATTR_ADVERB_RE =
  /(?:随后|其后|此前|此后|已经|已然|曾经|刚刚|正在|仍然|仍旧|明确|进一步|再次|再度|分别|共同|一致|公开|直接|反复|多次|也曾|也已)$/u;
const GENERIC_SUBJECT_MODIFIER_RE =
  /^(?:有的|一些|部分|其他|其它|国内|国外|西方|东方|相关|不少|许多|很多|多数|少数|某些|有些|后来的?|既有|现有|已有|上述|这些|那些|有关|主流|传统|古典)/u;
const KNOWN_SCHOLAR_OR_LEADER_RE =
  /基辛格|米尔斯海默|摩根索|沃尔兹|华尔兹|基欧汉|温特|吉尔平|布热津斯基|亨廷顿|福山|奈伊|葛兰西|阿隆|布赞|杰维斯|谢林|斯奈德|施韦勒|罗斯诺|克拉斯纳|艾利森|秦亚青|阎学通|王缉思|时殷弘|唐世平|王逸舟|王毅|尼克松|里根|克林顿/gu;

function isEnglishAcademicWord(word: string): boolean {
  return ENGLISH_SKELETON_STOPWORDS.has(word.toLowerCase());
}

function latinNameHits(text: string): string[] {
  const hits: string[] = [];
  for (const m of text.matchAll(/\b[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+\b/g)) {
    const parts = m[0].split(/\s+/);
    if (parts.every((p) => !isEnglishAcademicWord(p))) hits.push(m[0]);
  }
  for (const m of text.matchAll(/\b[A-Z][a-z]{2,}\b/g)) {
    if (!isEnglishAcademicWord(m[0])) hits.push(m[0]);
  }
  return hits;
}

const STRONG_ATTRIBUTION_VERB_RE = /认为|指出|强调|写道|主张|批评|论证|坦言|声称/gu;
const WEAK_ATTRIBUTION_VERB_RE = /提出|表示/gu;
const TRAILING_ATTR_VERB_RE = /(?:认为|指出|强调|写道|提出|主张|批评|论证|坦言|表示|声称)$/u;
const GENERIC_SUBJECT_PREFIX_RE = /^(?:本文|本章|本节|作者|笔者|我们|他们|她们|有人|学界)/u;

function stripTrailingAttrAdverbs(han: string): string {
  let cur = han;
  for (let i = 0; i < 3; i++) {
    const next = cur.replace(TRAILING_ATTR_ADVERB_RE, '');
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function isGenericAcademicSubject(han: string): boolean {
  if (!han || han.length < 2) return false;
  const core = stripTrailingAttrAdverbs(han);
  if (!core || core.length < 2) return true;
  return (
    GENERIC_ATTRIBUTION_SUBJECTS.has(han) ||
    GENERIC_ATTRIBUTION_SUBJECTS.has(core) ||
    GENERIC_SUBJECT_TAIL_RE.test(han) ||
    GENERIC_SUBJECT_TAIL_RE.test(core) ||
    GENERIC_SUBJECT_PREFIX_RE.test(han) ||
    GENERIC_SUBJECT_PREFIX_RE.test(core) ||
    GENERIC_SUBJECT_MODIFIER_RE.test(han) ||
    GENERIC_SUBJECT_MODIFIER_RE.test(core) ||
    /^(?:前者|后者|随后|其后|此前|此后|以上|以下|上文|下文|前文|后文)/u.test(han) ||
    /^(?:前者|后者|随后|其后|此前|此后|以上|以下|上文|下文|前文|后文)/u.test(core) ||
    /[虽但却也又还已正将则就]$/u.test(han)
  );
}

function lookbehindHanName(text: string, end: number): string | null {
  const before = text.slice(Math.max(0, end - 8), end);
  const han = before.match(/[\p{Script=Han}]+$/u)?.[0] ?? '';
  if (han.length < 2) return null;
  if (isGenericAcademicSubject(han)) return null;
  const stripped = stripTrailingAttrAdverbs(han);
  if (stripped.length < 2) return null;
  if (isGenericAcademicSubject(stripped)) return null;
  const cand = stripped.length <= 4 ? stripped : stripped.slice(-4);
  if (isGenericAcademicSubject(cand)) return null;
  return cand;
}

function chineseNameHits(text: string): string[] {
  const hits: string[] = [];
  for (const m of text.matchAll(KNOWN_SCHOLAR_OR_LEADER_RE)) {
    hits.push(m[0]);
  }
  for (const m of text.matchAll(/[\p{Script=Han}]{1,8}[·•][\p{Script=Han}]{1,12}/gu)) {
    hits.push(m[0].replace(TRAILING_ATTR_VERB_RE, ''));
  }
  for (const m of text.matchAll(/([\p{Script=Han}]{2,4})(?:教授|先生|女士|博士)/gu)) {
    const name = lookbehindHanName(text, (m.index ?? 0) + m[1]!.length) ?? m[1]!;
    if (!isGenericAcademicSubject(name)) hits.push(name);
  }
  for (const m of text.matchAll(STRONG_ATTRIBUTION_VERB_RE)) {
    const name = lookbehindHanName(text, m.index ?? 0);
    if (name) hits.push(name);
  }
  for (const m of text.matchAll(WEAK_ATTRIBUTION_VERB_RE)) {
    const before = text.slice(Math.max(0, (m.index ?? 0) - 4), m.index ?? 0);
    const han = before.match(/[\p{Script=Han}]+$/u)?.[0] ?? '';
    if (han.length >= 2 && han.length <= 3) {
      const name = lookbehindHanName(text, m.index ?? 0);
      if (name) hits.push(name);
    }
  }
  for (const m of text.matchAll(/[「『“"]([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)?)[」』”"]/gu)) {
    const parts = m[1]!.split(/\s+/);
    if (parts.every((p) => !isEnglishAcademicWord(p))) hits.push(m[1]!);
  }
  return hits;
}

/**
 * 检测去事实化骨架中残留的具体事实（年份、缩写、驼峰机构名、百分比/金额、常见国名/人名/书名，
 * 以及非常见拉丁人名、音译间隔号人名、归因动词前的姓名与带称谓的人名）。
 * 供文法卡 warnings 与跨项目正反例硬校验共用。
 */
export function detectSkeletonFactLeaks(raw: string): string[] {
  const withoutPlaceholders = raw
    .replace(/\[[^\[\]\n]{1,40}\]/g, '')
    .replace(/【[^【】\n]{1,40}】/g, '')
    .replace(/［[^［］\n]{1,40}］/g, '')
    .replace(/……/g, '');
  const leaks: string[] = [];
  const push = (label: string, hits: string[]) => {
    const uniq = [...new Set(hits.map((h) => h.trim()).filter(Boolean))];
    if (uniq.length) leaks.push(`${label}（${uniq.slice(0, 4).join('、')}）`);
  };
  push('具体年份', [...withoutPlaceholders.matchAll(/(?:18|19|20)\d{2}\s*(?:年|年代)?/g)].map((m) => m[0]));
  push('中文年份', [...withoutPlaceholders.matchAll(/[〇零一二三四五六七八九十]{2,4}年/g)].map((m) => m[0]));
  push('机构缩写', [...withoutPlaceholders.matchAll(/[A-Z]{2,}/g)].map((m) => m[0]));
  push('驼峰专名', [...withoutPlaceholders.matchAll(/[A-Z][a-z]+[A-Z][A-Za-z]*/g)].map((m) => m[0]));
  push('百分比或金额', [...withoutPlaceholders.matchAll(/\d+(?:\.\d+)?\s*[%％]|\d+(?:\.\d+)?\s*(?:亿美元|万美元|美元|亿元|万元|人民币)/g)].map((m) => m[0]));
  push('书名篇名', [...withoutPlaceholders.matchAll(/《[^》]+》/g)].map((m) => m[0]));
  push('国名机构或人名', [...withoutPlaceholders.matchAll(COMMON_PROPER_NOUN_RE)].map((m) => m[0]));
  push('拉丁专名', latinNameHits(withoutPlaceholders));
  push('音译或归因人名', chineseNameHits(withoutPlaceholders));
  return leaks;
}

function extractCaseProperTerms(empiricalCases: string[]): string[] {
  const out = new Set<string>();
  for (const raw of empiricalCases) {
    const cleaned = raw.trim();
    if (!cleaned) continue;
    if (cleaned.length >= 2 && cleaned.length <= 16 && !GENERIC_CASE_WORDS.has(cleaned)) {
      out.add(cleaned);
    }
    const parts = cleaned
      .split(/[\s,，、；;/／()（）【】[\]—\-:：]+|(?:与|和|及|对|在|的|之)/)
      .map((p) => p.replace(/(?:案例|事件|时期|阶段|问题|战略|政策|外交|关系|危机|战争|冲突)$/, '').trim())
      .filter((p) => p.length >= 2 && !GENERIC_CASE_WORDS.has(p) && !/^\d+$/.test(p));
    for (const p of parts) out.add(p);
  }
  return [...out];
}

/**
 * 校验并规范化去事实化句法骨架 abstract_skeleton：
 * - 将中文方括号【占位符】统一转为 [占位符]；
 * - 必须至少含 1 个 [占位符]，且剥离占位符后仍保留足够的句法骨架文字；
 * - 检查骨架非占位符部分是否残留了本文案例专有名词、常见国名/机构名或具体年份（返回 warnings 供标记待审）。
 */
export function validateSkeleton(rawSkeleton: string, empiricalCases: string[] = []): SkeletonValidationResult {
  const normalized = rawSkeleton
    .trim()
    .replace(/【([^【】\n]{1,40})】/g, '[$1]')
    .replace(/［([^［］\n]{1,40})］/g, '[$1]');

  const placeholders = [...normalized.matchAll(/\[([^\[\]\n]{1,40})\]/g)].map((m) => m[1]!.trim()).filter(Boolean);
  if (placeholders.length === 0) {
    return {
      ok: false,
      normalized_skeleton: normalized,
      placeholders: [],
      warnings: [],
      code: 'missing_placeholder',
      reason: 'abstract_skeleton 必须至少包含一个 [语义占位符]（例如 [体系层结构压力]、[单元层认知过滤机制]），以完成去事实化抽象。',
    };
  }

  const withoutPlaceholders = normalized.replace(/\[[^\[\]\n]{1,40}\]/g, '');
  const syntaxChars = withoutPlaceholders.replace(/[^\p{Script=Han}A-Za-z]+/gu, '');
  const minSyntax = /\p{Script=Han}/u.test(syntaxChars) ? 4 : 10;
  if (syntaxChars.length < minSyntax) {
    return {
      ok: false,
      normalized_skeleton: normalized,
      placeholders,
      warnings: [],
      code: 'skeleton_too_bare',
      reason: 'abstract_skeleton 除占位符外几乎没有句法连接词与谓语结构，请保留目标期刊完整的转折、递进或立论句式骨架。',
    };
  }

  const warnings: string[] = [];
  const leakedCaseTerms: string[] = [];
  for (const term of extractCaseProperTerms(empiricalCases)) {
    if (withoutPlaceholders.includes(term)) leakedCaseTerms.push(term);
  }
  if (leakedCaseTerms.length > 0) {
    warnings.push(`句法骨架中疑似残留本文经验案例专有名词（${leakedCaseTerms.slice(0, 5).join('、')}），建议替换为抽象语义占位符。`);
  }

  const commonHits = [...new Set([...withoutPlaceholders.matchAll(COMMON_PROPER_NOUN_RE)].map((m) => m[0]))];
  const extraCommon = commonHits.filter((h) => !leakedCaseTerms.includes(h));
  if (extraCommon.length > 0) {
    warnings.push(`句法骨架非占位符处含有具体国名/机构/历史专名（${extraCommon.slice(0, 5).join('、')}），请确认是否应抽象为 [行为体] / [特定历史情境]。`);
  }

  const yearHits = [...new Set([...withoutPlaceholders.matchAll(/(?:18|19|20)\d{2}\s*(?:年|年代)?/g)].map((m) => m[0].trim()))];
  if (yearHits.length > 0) {
    warnings.push(`句法骨架非占位符处含有具体年份（${yearHits.slice(0, 4).join('、')}），建议替换为 [特定时期/关键节点]。`);
  }

  return {
    ok: true,
    normalized_skeleton: normalized,
    placeholders,
    warnings,
  };
}

/**
 * 清理摘录原句中因 PDF 跨页/换行混入的孤立页码行与中文断行换行符。
 */
export function cleanExcerptText(raw: string): string {
  return raw
    .trim()
    .replace(/\r\n?/g, '\n')
    .replace(/([^\n])\n\s*[·—\-|]?\s*\d{1,4}\s*[·—\-|]?\s*\n([^\n])/g, '$1$2')
    .replace(/([\p{Script=Han}，。；：？！、“”‘’（）《》])\s*\n+\s*([\p{Script=Han}，。；：？！、“”‘’（）《》])/gu, '$1$2')
    .replace(/\s*\n+\s*/g, ' ')
    .trim();
}

/**
 * 规范化关联词搭配 connectors：
 * 若客户端误将含 [语义占位符] 的句法骨架整句放入 connectors，自动将占位符折叠为“……”，保持纯句式连接框架。
 */
export function normalizeConnectors(rawConnectors: string[] | undefined): string[] {
  if (!rawConnectors || rawConnectors.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawConnectors) {
    const cleaned = item
      .trim()
      .replace(/\[[^\[\]\n]{1,40}\]|【[^【】\n]{1,40}】|［[^［］\n]{1,40}］/g, '……')
      .replace(/(?:……[\s、，/／]*){2,}/g, '……')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || cleaned === '……' || cleaned === '……。') continue;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}
