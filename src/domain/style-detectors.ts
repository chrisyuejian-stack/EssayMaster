/**
 * P5 行文检测器（纯函数、零依赖导入，可被 Worker、测试与本地种子脚本共用）。
 *
 * 检测器只负责“找出句式命中与密度”；是否告警、告警强度由 style-memory 仲裁层结合
 * 作用域、库内同章节卡片与期刊语料基线决定。文风检测永远不作硬性阻断。
 */

/** 单次扫描文本上限，避免超长草稿把 Worker CPU 耗在检测器上。 */
export const MAX_DETECTOR_SCAN_CHARS = 80_000;
/** 用户正则模式上限（短于历史 400，降低灾难回溯面）。 */
export const MAX_REGEX_PATTERN_CHARS = 200;
const MAX_REGEX_QUANTIFIER = 40;
const MAX_DETECTOR_HITS = 200;
const SAFE_REGEX_FLAGS = /^[imsu]*$/;

export const BUILTIN_DETECTOR_IDS = [
  'cliche_phrases',
  'shouxian_qici',
  'numbered_enumeration',
  'repeated_paragraph_opener',
  'meta_narration',
  'abstract_parallel',
  'dense_enumeration',
  'method_paragraph_in_intro',
  'capital_metonymy',
  'quoted_abstract_and_vague',
] as const;
export type BuiltinDetectorId = (typeof BUILTIN_DETECTOR_IDS)[number];

export const BUILTIN_DETECTOR_META: Record<BuiltinDetectorId, { label: string; description: string }> = {
  cliche_phrases: { label: 'AI 模板套话', description: '检测“值得注意的是”“总而言之”“综上所述”“不难发现”等套话' },
  shouxian_qici: { label: '“首先……其次……”枚举', description: '检测以“首先……其次……”机械串联论证层次' },
  numbered_enumeration: { label: '“第一，……第二，……”枚举', description: '检测连续序数词机械枚举推进正文' },
  repeated_paragraph_opener: { label: '相邻段落同词起首', description: '检测连续自然段以相同四字连接词起首' },
  meta_narration: { label: '元叙事施工步骤句', description: '检测“本文将/拟/旨在”“本研究”“下文将”等施工路标句' },
  abstract_parallel: { label: '三项以上抽象名词并列', description: '检测连续三项以上抽象概念名词顿号并列堆叠' },
  dense_enumeration: { label: '三项以上顿号并列密度', description: '检测句内三项以上顿号并列密度' },
  method_paragraph_in_intro: { label: '引言集中交代方法/资料/时段', description: '检测引言段落集中罗列研究方法、资料来源与时间跨度' },
  capital_metonymy: { label: '首都代指国家（借代）', description: '检测以“华盛顿”“莫斯科”“布鲁塞尔”等首都名代指国家、政府或决策主体的写法（排除大学、条约、峰会与纯地理方位）' },
  quoted_abstract_and_vague: { label: '双引号抽象短语与“相关……”含混指代', description: '检测非专名抽象词/比喻词滥加双引号，以及“相关部门/相关政策/相关国家”等含混指代' },
};

export type DetectorSpec =
  | { type: 'builtin'; id: BuiltinDetectorId; params?: Record<string, unknown> }
  | {
      type: 'regex';
      pattern: string;
      flags?: string;
      label?: string;
      min_in_window?: number;
      window_chars?: number;
    };

export interface DetectorHit {
  /** 命中所在句（或段落开头），供展示与差分对照 */
  excerpt: string;
  /** 在规范化文本中的起始偏移 */
  index: number;
  /** 命中的具体词或结构 */
  match: string;
}

export interface DetectorResult {
  hits: DetectorHit[];
  /** 每千字命中次数 */
  density: number;
  chars: number;
}

export const DRAFT_CLICHE_PHRASES = [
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

const ABSTRACT_NOUN_TAIL =
  /(主体|工具|维度|任务|层面|领域|机制|路径|要素|安排|能力|资源|过程|环节|议程|体系|手段|方式|模式|结构|功能|目标|格局|平台|场景|形态|投入|交付|影响|宣示|供给|权限|需求|运行|研发|采用|监管|科研|治理|部署|应用|保障|管理|动员|协调|整合|建设|规范|标准|议题|关切|诉求|自主|分化|威慑|制衡|追赶|收缩|转型|错位|优先|主导|协同|耦合|锁定|依赖|博弈|竞争|合作|安全|逻辑)$/;

const QUOTED_METAPHOR_RE =
  /^(?:内循环|外循环|减震器|稳定器|撒手锏|组合拳|工具箱|风向标|压舱石|助推器|催化剂|分水岭|天花板|软肋|短板|底盘|基本盘|双刃剑|晴雨表|试金石|排头兵|领头羊|护城河|卡脖子|急先锋|拦路虎|敲门砖|牛鼻子|主心骨|顶梁柱)$/;

const PROPER_QUOTE_AFTER_RE =
  /^(?:号|星|星座|飞船|火箭|卫星|探测器|空间站|轨道站|工程|国家项目|项目|计划|规划|系统|法案|法律|条约|协定|协议|宣言|公报|决议|构想|学说|原则|倡议|工作组|委员会|论坛|峰会|公司|集团|企业|终端|平台|网络|舱段|工位|发射场|行动|专项|演习|战略|主义|理论|假说|学派|范式|条款|模型|效应|陷阱|悖论|困境|秩序)/;

const QUOTED_DEFINITIONAL_AFTER_RE = /^(?:包含|是指|意指|意味着|特指|专指|涵盖|包括)/;

const QUOTED_PROPER_CONCEPT_INNER_RE =
  /(?:主义|条款|协定|法案|公约|宣言|效应|陷阱|困境|联盟|计划|工程|管道|星座)$|^(?:零和博弈|正和博弈|负和博弈|战略收缩|战略克制|战略对冲|大国竞争|权力转移|制度制衡|软制衡|离岸平衡|霸权稳定|复合相互依赖|安全困境|囚徒困境|公私协同|军民融合|去风险|五眼联盟)$/;

/** 咨询腔/公文腔伪概念：即使不加抽象名词后缀，加引号也应检出。 */
const QUOTED_AI_SLOGAN_INNER_RE = /(?:赋能|跃升|闭环|抓手|全方位|提质增效|落地见效|打造闭环)/;

const QUOTED_SPAN_RE =
  /“([^”\n]{2,14})”|「([^」\n]{2,14})」|『([^』\n]{2,14})』|‘([^’\n]{2,14})’|"([^"\n]{2,14})"/g;

const CAPITAL_NAMES_RE =
  /华盛顿|莫斯科|布鲁塞尔|基辅|伦敦|柏林|巴黎|东京|新德里|首尔|平壤|德黑兰|安卡拉|利雅得|耶路撒冷|特拉维夫|堪培拉|渥太华|华沙|马尼拉|北京/g;

const CAPITAL_PROPER_AFTER_RE =
  /^(?:[：:]|市|州|特区|郡|省|县|地区|郊|街头|市民|国立|大学|学院|理工|时报|邮报|日报|晚报|广播|电台|电视台|通讯社|条约|协定|协议|公约|宣言|公报|纪要|共识|路线图|章程|规则|峰会|会议|论坛|对话|谈判|会晤|世博会|奥运会|冬奥会|国际机场|机场|车站|港口|地铁|交易所|法院|法庭|总领馆|大使馆|使馆|代表处|办事处|分部|中心|时间|审判|金融城|公社)/;

/** 首都名后隔着短专名前缀仍属机构专名，如“莫斯科国际关系学院”。 */
const CAPITAL_PROPER_NEAR_RE =
  /^(?:国立|国际|关系|师范|科技|工业|外交|国防|航空|航天|语言|财经|政法|民族|医科|理工){1,4}(?:大学|学院|研究所|研究院)/;

const CAPITAL_LOCATIVE_BEFORE_RE =
  /(?:位于|设在|设于|坐落于|驻|赴|前往|飞抵|抵达|访问|到访|造访|留在|回到|重返|离开|撤出|途经|迁往|迁至|定都|首都|首府|自|从|在|于|至|往|飞到|赶到|来到)$/;

const VAGUE_XIANGGUAN_RE =
  /(?<!利益|高度|密切|直接|正|负|强|弱|互)相关(?:部门|机构|机关|单位|方面|各方|国家|行为体|主体|政府|当局|官员|人员|人士|企业|公司|产业|行业|政策|战略|法案|法律|法规|文件|规定|制度|机制|安排|措施|举措|行动|活动|项目|工程|计划|规划|议题|问题|领域|事务|合作|谈判|协调|技术|能力|系统|设施|设备|资源|数据|信息|材料|报道|研究|文献|学者|专家)/g;

const META_NARRATION_RE =
  /本文(?:将|拟|旨在|试图|力图|尝试|主要|首先|接下来)|本研究|笔者(?:将|拟|试图)|本(?:节|章|部分)(?:将|拟|首先)|下文将|研究从[^。；]{0,20}(?:出发|入手)|分析重心/g;

const METHOD_PARAGRAPH_RE =
  /研究方法|本文采用|采用[^。；]{0,12}(?:方法|分析法|研究法)|过程追踪法|案例研究法|比较案例|文本分析法|话语分析法|资料来源|材料来源|时间跨度|研究时段|时段(?:为|选取|限定)|选取[^。；]{0,12}(?:为样本|作为案例|为案例)/g;

/** 去掉标题行、证据占位符与多余空白，保留正文。 */
export function normalizeForStyle(md: string): string {
  return md
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n')
    .replace(/\[\[[^\]]*\]\]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

export function countChars(text: string): number {
  return text.replace(/\s+/g, '').length;
}

/** 中文句切分：句号、问号、叹号、分号与换行；保留标点。 */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  let buf = '';
  for (const ch of text) {
    if (ch === '\n') {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
    if ('。！？；!?;'.includes(ch)) {
      if (buf.trim()) out.push(buf.trim());
      buf = '';
    }
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}

export function splitParagraphs(text: string): string[] {
  return text
    .split(/\n\s*\n|\n(?=\s{2,}|\u3000)/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/** 返回 index 所在句（用于展示命中上下文）。 */
function sentenceAt(text: string, index: number): string {
  const stops = '。！？；!?;\n';
  let s = index;
  while (s > 0 && !stops.includes(text[s - 1]!)) s--;
  let e = index;
  while (e < text.length && !stops.includes(text[e]!)) e++;
  return text.slice(s, Math.min(text.length, e + 1)).trim().slice(0, 160);
}

function density(hits: number, chars: number): number {
  if (chars <= 0) return 0;
  return Math.round((hits / chars) * 1000 * 100) / 100;
}

/** 顿号并列片段：返回每段并列及其条目。 */
export function findEnumerations(text: string): { span: string; index: number; items: string[] }[] {
  const out: { span: string; index: number; items: string[] }[] = [];
  const re = /(?:[\u4e00-\u9fffA-Za-z0-9“”]{1,15}、)+[\u4e00-\u9fffA-Za-z0-9“”]{1,18}/g;
  for (const m of text.matchAll(re)) {
    const raw = m[0];
    const parts = raw.split('、');
    const last = parts.pop() ?? '';
    // 末项可能以“和/与/及/以及”接续下一项（避开“参与”“涉及”“以及其”等词内用字）
    const tail = last.split(/以及|及其|(?<![参给涉普赋])与|(?<![参给涉普以危])及|(?<![暖缓温柔谐])和/).filter(Boolean);
    const items = [...parts, ...tail].map((s) => s.replace(/[“”]/g, '').trim()).filter(Boolean);
    if (items.length >= 3) out.push({ span: raw, index: m.index ?? 0, items });
  }
  return out;
}

function isAbstractItem(item: string): boolean {
  if (/^多[\u4e00-\u9fff]{1,3}$/.test(item)) return true;
  // 首项常带前文残余，只看末尾 6 字
  const tail = item.slice(-6);
  return ABSTRACT_NOUN_TAIL.test(tail);
}

function numberedEnumerationRe(strict: boolean, minItems: number): RegExp {
  const labels = ['第一', '第二', '第三', '第四', '第五'].slice(0, Math.max(2, Math.min(5, minItems)));
  const sep = strict ? '[，,]' : '(?:[，,、：:]|是)';
  const gap = strict ? '[\\s\\S]{0,500}?' : '[\\s\\S]{0,300}?';
  return new RegExp(labels.map((l) => `${l}${sep}`).join(gap));
}

function runBuiltin(id: BuiltinDetectorId, text: string, params: Record<string, unknown>): DetectorHit[] {
  const hits: DetectorHit[] = [];
  switch (id) {
    case 'cliche_phrases': {
      const phrases = Array.isArray(params.phrases) ? (params.phrases as string[]) : DRAFT_CLICHE_PHRASES;
      for (const p of phrases) {
        let from = 0;
        for (;;) {
          const i = text.indexOf(p, from);
          if (i < 0) break;
          hits.push({ excerpt: sentenceAt(text, i), index: i, match: p });
          from = i + p.length;
        }
      }
      break;
    }
    case 'shouxian_qici': {
      const m = /首先[\s\S]{0,500}?其次/.exec(text);
      if (m) hits.push({ excerpt: sentenceAt(text, m.index), index: m.index, match: '首先……其次' });
      break;
    }
    case 'numbered_enumeration': {
      const strict = params.loose !== true;
      const minItems = typeof params.min_items === 'number' ? params.min_items : strict ? 3 : 2;
      const re = numberedEnumerationRe(strict, minItems);
      const m = re.exec(text);
      if (m) {
        const label = ['第一', '第二', '第三', '第四', '第五'].slice(0, minItems).join('……');
        hits.push({ excerpt: sentenceAt(text, m.index), index: m.index, match: label });
      }
      break;
    }
    case 'repeated_paragraph_opener': {
      const paras = text
        .split(/\n\s*\n/)
        .map((p) => p.trim())
        .filter((p) => p.length > 20 && !p.startsWith('>'));
      let offset = 0;
      for (let i = 1; i < paras.length; i++) {
        const a = paras[i - 1]!.slice(0, 4);
        const b = paras[i]!.slice(0, 4);
        if (/^[\u4e00-\u9fff]{4}$/.test(a) && a === b) {
          offset = text.indexOf(paras[i]!);
          hits.push({ excerpt: paras[i]!.slice(0, 60), index: Math.max(0, offset), match: `${a}……` });
        }
      }
      break;
    }
    case 'meta_narration': {
      for (const m of text.matchAll(META_NARRATION_RE)) {
        hits.push({ excerpt: sentenceAt(text, m.index ?? 0), index: m.index ?? 0, match: m[0] });
      }
      break;
    }
    case 'abstract_parallel': {
      const min = typeof params.min_abstract_items === 'number' ? params.min_abstract_items : 3;
      for (const e of findEnumerations(text)) {
        const abstractItems = e.items.filter(isAbstractItem);
        if (abstractItems.length >= min) {
          hits.push({ excerpt: sentenceAt(text, e.index), index: e.index, match: e.span });
        }
      }
      break;
    }
    case 'dense_enumeration': {
      for (const e of findEnumerations(text)) {
        hits.push({ excerpt: sentenceAt(text, e.index), index: e.index, match: e.span });
      }
      break;
    }
    case 'method_paragraph_in_intro': {
      const seen = new Set<string>();
      for (const m of text.matchAll(METHOD_PARAGRAPH_RE)) {
        const ex = sentenceAt(text, m.index ?? 0);
        if (seen.has(ex)) continue;
        seen.add(ex);
        hits.push({ excerpt: ex, index: m.index ?? 0, match: m[0] });
      }
      break;
    }
    case 'capital_metonymy': {
      for (const m of text.matchAll(CAPITAL_NAMES_RE)) {
        const cap = m[0];
        const idx = m.index ?? 0;
        const before = text.slice(Math.max(0, idx - 6), idx);
        const after = text.slice(idx + cap.length, idx + cap.length + 10);
        const afterWide = text.slice(idx + cap.length, idx + cap.length + 16);
        // 排除《莫斯科条约》、莫斯科国立大学、华盛顿邮报、布鲁塞尔峰会等专名
        if (before.endsWith('《') || CAPITAL_PROPER_AFTER_RE.test(after) || CAPITAL_PROPER_NEAR_RE.test(afterWide)) continue;
        // “在华盛顿看来 / 在莫斯科眼中”仍属借代；其余“位于/在/赴/自/驻……”为纯地理方位
        if (CAPITAL_LOCATIVE_BEFORE_RE.test(before) && !/^(?:看来|眼中|视角)/.test(after)) continue;
        hits.push({ excerpt: sentenceAt(text, idx), index: idx, match: cap });
      }
      break;
    }
    case 'quoted_abstract_and_vague': {
      if (params.include_vague !== false) {
        const vagueHits: DetectorHit[] = [];
        for (const m of text.matchAll(VAGUE_XIANGGUAN_RE)) {
          const idx = m.index ?? 0;
          vagueHits.push({ excerpt: sentenceAt(text, idx), index: idx, match: m[0] });
        }
        const vagueMin = typeof params.vague_min_in_window === 'number' ? params.vague_min_in_window : 1;
        const vagueWin = typeof params.window_chars === 'number' ? params.window_chars : 360;
        hits.push(...filterHitsByWindow(vagueHits, vagueMin, vagueWin));
      }
      if (params.include_quoted !== false) {
        for (const m of text.matchAll(QUOTED_SPAN_RE)) {
          const inner = (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').trim();
          const idx = m.index ?? 0;
          const after = text.slice(idx + m[0].length, idx + m[0].length + 12);
          const before = text.slice(Math.max(0, idx - 6), idx);
          // 排除外文术语对照（如 “准民用基础设施”（квазигражданская...））、专有工程/星座/型号/法规名、专指理论概念与直接引证
          if (/^[（(][A-Za-z\u0400-\u04FF]/.test(after) || /^\s*\[\[/.test(after)) continue;
          if (/(?:称为|定义为|界定为|即所谓|提出所谓)$/.test(before)) continue;
          if (/[A-Za-z0-9\u0400-\u04FF]/.test(inner)) continue;
          const slogan = QUOTED_AI_SLOGAN_INNER_RE.test(inner);
          // 咨询腔伪概念即使后接“战略/计划/系统”等专名后缀也不得豁免；真实专名仍走后缀白名单
          if (!slogan && (PROPER_QUOTE_AFTER_RE.test(after) || QUOTED_DEFINITIONAL_AFTER_RE.test(after))) continue;
          if (!slogan && QUOTED_PROPER_CONCEPT_INNER_RE.test(inner)) continue;
          if (QUOTED_METAPHOR_RE.test(inner) || ABSTRACT_NOUN_TAIL.test(inner) || slogan) {
            hits.push({ excerpt: sentenceAt(text, idx), index: idx, match: m[0] });
          }
        }
      }
      break;
    }
  }
  const capped = hits.length > MAX_DETECTOR_HITS ? hits.slice(0, MAX_DETECTOR_HITS) : hits;
  const minInWindow = typeof params.min_in_window === 'number' ? params.min_in_window : 1;
  const windowChars = typeof params.window_chars === 'number' ? params.window_chars : 320;
  return filterHitsByWindow(capped, minInWindow, windowChars);
}

function filterHitsByWindow(hits: DetectorHit[], minInWindow: number, windowChars: number): DetectorHit[] {
  if (minInWindow <= 1 || hits.length === 0) return hits;
  const sorted = [...hits].sort((a, b) => a.index - b.index);
  return sorted.filter((h) => sorted.filter((o) => Math.abs(o.index - h.index) <= windowChars).length >= minInWindow);
}

function stripRegexLiterals(pattern: string): string {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      out += '  ';
      i++;
      continue;
    }
    if (ch === '[') {
      out += ' ';
      i++;
      while (i < pattern.length && pattern[i] !== ']') {
        if (pattern[i] === '\\') i++;
        out += ' ';
        i++;
      }
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

/** 量化分组内部再含量词，典型如 (a+)+ / (a*)*。 */
export function hasNestedQuantifier(pattern: string): boolean {
  const src = stripRegexLiterals(pattern);
  const stack: boolean[] = [false];
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '(') {
      stack.push(false);
      continue;
    }
    if (ch === ')') {
      const innerQuantified = stack.pop() ?? false;
      if (!stack.length) stack.push(false);
      const next = src[i + 1];
      const groupQuantified = next === '*' || next === '+' || next === '?' || next === '{';
      if (innerQuantified && groupQuantified) return true;
      if (innerQuantified) stack[stack.length - 1] = true;
      continue;
    }
    if (ch === '*' || ch === '+' || ch === '{') {
      stack[stack.length - 1] = true;
    }
  }
  return false;
}

interface QuantifierInfo {
  next: number;
  repeats: boolean;
}

function readQuantifier(src: string, i: number): QuantifierInfo {
  const ch = src[i];
  if (ch === '*' || ch === '+') {
    let next = i + 1;
    if (src[next] === '?' || src[next] === '+') next++;
    return { next, repeats: true };
  }
  if (ch === '?') {
    let next = i + 1;
    if (src[next] === '?' || src[next] === '+') next++;
    return { next, repeats: false };
  }
  if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(src.slice(i));
    if (!m) return { next: i, repeats: false };
    const lo = Number(m[1]);
    const hi = m[2] === undefined ? lo : m[2] === '' ? Number.POSITIVE_INFINITY : Number(m[2]);
    let next = i + m[0].length;
    if (src[next] === '?' || src[next] === '+') next++;
    return { next, repeats: hi > 1 || lo > 1 };
  }
  return { next: i, repeats: false };
}

function skipClass(src: string, i: number): number {
  let j = i + 1;
  if (src[j] === '^') j++;
  if (src[j] === ']') j++;
  while (j < src.length && src[j] !== ']') {
    if (src[j] === '\\') j++;
    j++;
  }
  return Math.min(src.length, j + 1);
}

function groupEnd(src: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '[') {
      i = skipClass(src, i) - 1;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function groupBody(src: string, openIdx: number, closeIdx: number): string {
  let body = src.slice(openIdx + 1, closeIdx);
  if (body.startsWith('?:') || body.startsWith('?=') || body.startsWith('?!') || body.startsWith('?<!') || body.startsWith('?<=')) {
    body = body.replace(/^\?(?:[:=!]|<[=!])/, '');
  } else if (body.startsWith('?<')) {
    const end = body.indexOf('>');
    if (end >= 0) body = body.slice(end + 1);
  }
  return body;
}

function splitTopAlternatives(body: string): string[] {
  const alts: string[] = [];
  let buf = '';
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '\\') {
      buf += ch + (body[i + 1] ?? '');
      i++;
      continue;
    }
    if (ch === '[') {
      const end = skipClass(body, i);
      buf += body.slice(i, end);
      i = end - 1;
      continue;
    }
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === '|' && depth === 0) {
      alts.push(buf);
      buf = '';
      continue;
    }
    buf += ch;
  }
  alts.push(buf);
  return alts;
}

function unwrapGroupAlt(alt: string): string | null {
  if (!alt.startsWith('(')) return null;
  const close = groupEnd(alt, 0);
  if (close !== alt.length - 1) return null;
  return groupBody(alt, 0, close);
}

function expandAlternatives(alts: string[]): string[] {
  const out: string[] = [];
  for (const alt of alts) {
    const inner = unwrapGroupAlt(alt);
    if (inner != null && splitTopAlternatives(inner).length > 1) out.push(...expandAlternatives(splitTopAlternatives(inner)));
    else out.push(alt);
  }
  return out;
}

function decodeLiteralAlt(alt: string): string | null {
  let out = '';
  for (let i = 0; i < alt.length; i++) {
    const ch = alt[i]!;
    if (ch === '\\') {
      const n = alt[i + 1];
      if (!n || /[dDsSwWbBnkpPux0-9]/.test(n)) return null;
      out += n;
      i++;
      continue;
    }
    if ('()[]{}.*+?|^$'.includes(ch)) return null;
    out += ch;
  }
  return out;
}

function altCanMatchEmpty(alt: string): boolean {
  if (!alt) return true;
  const lit = decodeLiteralAlt(alt);
  if (lit != null) return lit.length === 0;
  if (/^[^|]*[*?]/.test(alt) || /\{\s*0\s*,/.test(alt)) return true;
  const inner = unwrapGroupAlt(alt);
  if (inner != null) return splitTopAlternatives(inner).some(altCanMatchEmpty);
  return false;
}

function firstAtomCharset(alt: string): Set<string> | 'any' | null {
  if (!alt) return null;
  const ch = alt[0]!;
  if (ch === '\\') {
    const n = alt[1] ?? '';
    if (n === 'd') return new Set('0123456789');
    if (n === 'w') return 'any';
    if (n === 's') return new Set([' ', '\t', '\n', '\r']);
    if ('DWSB'.includes(n)) return 'any';
    return new Set([n]);
  }
  if (ch === '.') return 'any';
  if (ch === '[') {
    const end = skipClass(alt, 0);
    const body = alt.slice(1, end - 1);
    if (body.startsWith('^')) return 'any';
    const set = new Set<string>();
    for (let i = 0; i < body.length; i++) {
      if (body[i] === '\\') {
        set.add(body[i + 1] ?? '');
        i++;
        continue;
      }
      if (body[i + 1] === '-' && body[i + 2] && body[i + 2] !== ']') {
        const from = body.charCodeAt(i);
        const to = body.charCodeAt(i + 2);
        if (to - from > 64) return 'any';
        for (let c = from; c <= to; c++) set.add(String.fromCharCode(c));
        i += 2;
        continue;
      }
      set.add(body[i]!);
    }
    return set;
  }
  if (ch === '(') {
    const close = groupEnd(alt, 0);
    if (close < 0) return 'any';
    const innerAlts = splitTopAlternatives(groupBody(alt, 0, close));
    const union = new Set<string>();
    for (const inner of innerAlts) {
      const cs = firstAtomCharset(inner);
      if (cs === 'any' || cs == null) return 'any';
      for (const c of cs) union.add(c);
    }
    return union;
  }
  if ('*+?|{}^$'.includes(ch)) return 'any';
  return new Set([ch]);
}

function charsetOverlap(a: Set<string> | 'any' | null, b: Set<string> | 'any' | null): boolean {
  if (a == null || b == null) return false;
  if (a === 'any' || b === 'any') return true;
  for (const c of a) if (b.has(c)) return true;
  return false;
}

function alternativesAmbiguous(a: string, b: string, ignoreCase: boolean): boolean {
  const la = decodeLiteralAlt(a);
  const lb = decodeLiteralAlt(b);
  if (la != null && lb != null) {
    const xa = ignoreCase ? la.toLowerCase() : la;
    const xb = ignoreCase ? lb.toLowerCase() : lb;
    return xa === xb || xa.startsWith(xb) || xb.startsWith(xa);
  }
  if (altCanMatchEmpty(a) || altCanMatchEmpty(b)) return true;
  return charsetOverlap(firstAtomCharset(a), firstAtomCharset(b));
}

function scanAmbiguousQuantifiedAlternation(src: string, ignoreCase: boolean): boolean {
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '[') {
      i = skipClass(src, i) - 1;
      continue;
    }
    if (ch !== '(') continue;
    const close = groupEnd(src, i);
    if (close < 0) return false;
    const q = readQuantifier(src, close + 1);
    const body = groupBody(src, i, close);
    if (q.repeats) {
      const alts = expandAlternatives(splitTopAlternatives(body));
      if (alts.length >= 2) {
        if (alts.some(altCanMatchEmpty)) return true;
        for (let x = 0; x < alts.length; x++) {
          for (let y = x + 1; y < alts.length; y++) {
            if (alternativesAmbiguous(alts[x]!, alts[y]!, ignoreCase)) return true;
          }
        }
      }
    }
    if (scanAmbiguousQuantifiedAlternation(body, ignoreCase)) return true;
    i = close;
  }
  return false;
}

/** 量化分组内存在可重叠或前缀歧义的分支，典型如 (a|aa)+ / (a|a)+。 */
export function hasAmbiguousQuantifiedAlternation(pattern: string, flags?: string): boolean {
  return scanAmbiguousQuantifiedAlternation(pattern, Boolean(flags?.includes('i')));
}

export function validateRegexDetector(pattern: string, flags?: string): string | null {
  if (!pattern || !pattern.trim()) return '正则模式不能为空。';
  if (pattern.length > MAX_REGEX_PATTERN_CHARS) return `正则模式不得超过 ${MAX_REGEX_PATTERN_CHARS} 个字符。`;
  if (flags != null && flags !== '') {
    if (flags.length > 4 || !SAFE_REGEX_FLAGS.test(flags)) return '正则 flags 仅允许 i/m/s/u。';
  }
  if (/\\[1-9]/.test(pattern) || /\\k</.test(pattern)) return '正则不得使用反向引用。';
  for (const m of pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/g)) {
    const lo = Number(m[1]);
    const hi = m[2] === undefined || m[2] === '' ? lo : Number(m[2]);
    if (lo > MAX_REGEX_QUANTIFIER || hi > MAX_REGEX_QUANTIFIER) return `正则重复次数不得超过 ${MAX_REGEX_QUANTIFIER}。`;
  }
  if (hasNestedQuantifier(pattern)) return '正则不得使用嵌套量词（如 (a+)+）。';
  if (hasAmbiguousQuantifiedAlternation(pattern, flags)) return '正则不得在量词下使用可重叠或前缀歧义的分支（如 (a|aa)+）。';
  try {
    new RegExp(pattern, flags ?? '');
  } catch {
    return '正则模式无法编译。';
  }
  return null;
}

export function parseDetector(raw: unknown): DetectorSpec | null {
  let v = raw;
  if (typeof v === 'string') {
    if (!v.trim()) return null;
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (o.type === 'builtin' && typeof o.id === 'string' && (BUILTIN_DETECTOR_IDS as readonly string[]).includes(o.id)) {
    return { type: 'builtin', id: o.id as BuiltinDetectorId, params: (o.params as Record<string, unknown>) ?? {} };
  }
  if (o.type === 'regex' && typeof o.pattern === 'string' && o.pattern.length > 0) {
    const flags = typeof o.flags === 'string' ? o.flags : undefined;
    if (validateRegexDetector(o.pattern, flags)) return null;
    const minInWindow =
      typeof o.min_in_window === 'number' && Number.isInteger(o.min_in_window) && o.min_in_window >= 1 && o.min_in_window <= 20
        ? o.min_in_window
        : undefined;
    const windowChars =
      typeof o.window_chars === 'number' && Number.isInteger(o.window_chars) && o.window_chars >= 40 && o.window_chars <= 2000
        ? o.window_chars
        : undefined;
    return {
      type: 'regex',
      pattern: o.pattern,
      flags,
      label: typeof o.label === 'string' ? o.label : undefined,
      ...(minInWindow !== undefined ? { min_in_window: minInWindow } : {}),
      ...(windowChars !== undefined ? { window_chars: windowChars } : {}),
    };
  }
  return null;
}

const HEDGING_MODIFIER_MATCH_RE =
  /^(?:在一定程度上|很大程度上|某种程度上|相对|趋向|趋于|阶段性|尚|仍|仍然|较为|较|或许|可能|大致|大体)$/;

const EPISTEMIC_SCOPE_CLAUSE_RE =
  /(?:(?:公开|现有|目前|可观测|可得)(?:数据|材料|证据|信息|资料|指标)[^。！？；]{0,20}尚(?:不足以|难以|无法|未)|尚不足以(?:证明|印证|表明|支撑|推导出)|在[^，。！？；]{2,30}尚未(?:解除|明朗|成熟|定型|完结|落地)的?(?:条件|背景|阶段|前提)下|受限于(?:观测时滞|数据可得性|公开资料|样本规模|短期样本)|就目前可观测的[^，。！？；]{2,20}而言|仅在[^，。！？；]{2,20}(?:层面|范围内|阶段)呈现)/;

/**
 * 冲突协调器 1：识别服务于“证据效力边界 / 生效前提收敛”的有效学术分寸限定，
 * 避免模型为克制满口全称断言而添加严谨边界时，与“禁虚化修饰词密集堆叠”规则左右互搏。
 */
export function isEpistemicBoundaryHedge(hit: DetectorHit): boolean {
  const token = hit.match.trim();
  if (!HEDGING_MODIFIER_MATCH_RE.test(token)) return false;
  return EPISTEMIC_SCOPE_CLAUSE_RE.test(hit.excerpt);
}

const ABSOLUTE_ASSERTION_HIT_RE =
  /彻底(?:扭转|打破|解决|摆脱|瓦解|消除|重塑|终结|摧毁)|全面(?:实现|建成|取代|瓦解|崩溃|掌控|重塑)|完全(?:摆脱|消除|掌控|重塑|失效|瓦解)|必然导致|足以证明/;

/** 否定、疑问或存疑句中的终局性满话不计入绝对化检测命中，避免“并未彻底摆脱 / 是否足以证明”被误伤。 */
export function isNegatedOrQuestionedAbsoluteHit(hit: DetectorHit): boolean {
  if (!ABSOLUTE_ASSERTION_HIT_RE.test(hit.match)) return false;
  const sent = hit.excerpt;
  if (/(?:是否|能否|可否|难道|何以)[^。！？?]{0,28}(?:足以证明|彻底|全面|完全|必然)/.test(sent)) return true;
  if (/(?:仍存疑问|尚待检验|值得商榷)/.test(sent) && ABSOLUTE_ASSERTION_HIT_RE.test(sent)) return true;
  const idx = sent.indexOf(hit.match);
  if (idx < 0) return false;
  const prefix = sent.slice(Math.max(0, idx - 12), idx);
  return /(?:并未|未能|未曾|难以|无法|不能|尚未|远未|绝非|并非|未必|不可能|很难|怎能|岂能|是否)$/.test(prefix)
    || /(?:并未|未能|未曾|难以|无法|不能|尚未|远未|很难|是否).{0,8}$/.test(prefix);
}

/** 运行一个检测器；文本应为正文（可先经 normalizeForStyle）。 */
export function runDetector(spec: DetectorSpec, text: string): DetectorResult {
  const scanned = text.length > MAX_DETECTOR_SCAN_CHARS ? text.slice(0, MAX_DETECTOR_SCAN_CHARS) : text;
  const chars = countChars(scanned);
  let hits: DetectorHit[] = [];
  if (spec.type === 'builtin') {
    hits = runBuiltin(spec.id, scanned, spec.params ?? {});
  } else {
    try {
      if (validateRegexDetector(spec.pattern, spec.flags)) return { hits: [], density: 0, chars };
      const flags = spec.flags ?? '';
      const re = new RegExp(spec.pattern, `${flags}g`);
      let n = 0;
      for (const m of scanned.matchAll(re)) {
        if (!m[0]) continue;
        const hit = { excerpt: sentenceAt(scanned, m.index ?? 0), index: m.index ?? 0, match: m[0] };
        if (isNegatedOrQuestionedAbsoluteHit(hit)) continue;
        hits.push(hit);
        if (++n >= MAX_DETECTOR_HITS) break;
      }
      if (typeof spec.min_in_window === 'number' && spec.min_in_window > 1) {
        const win = typeof spec.window_chars === 'number' ? spec.window_chars : 320;
        const nonEpistemicHits = hits.filter((h) => !isEpistemicBoundaryHedge(h));
        hits = filterHitsByWindow(nonEpistemicHits, spec.min_in_window, win);
      }
    } catch {
      hits = [];
    }
  }
  return { hits, density: density(hits.length, chars), chars };
}

/** 文风基线所需的指标（每个样本一份）。 */
export interface StyleMetricSample {
  chars: number;
  sentences: number;
  avg_sentence_len: number;
  densities: Record<'meta_narration' | 'abstract_parallel' | 'dense_enumeration' | 'cliche_phrases', number>;
  numbered_enumeration: boolean;
  method_paragraph: boolean;
}

export function computeStyleMetrics(text: string): StyleMetricSample {
  const chars = countChars(text);
  const sentences = splitSentences(text).filter((s) => countChars(s) >= 4);
  const d = (id: BuiltinDetectorId) => runDetector({ type: 'builtin', id }, text).density;
  return {
    chars,
    sentences: sentences.length,
    avg_sentence_len: sentences.length ? Math.round(chars / sentences.length) : 0,
    densities: {
      meta_narration: d('meta_narration'),
      abstract_parallel: d('abstract_parallel'),
      dense_enumeration: d('dense_enumeration'),
      cliche_phrases: d('cliche_phrases'),
    },
    numbered_enumeration: runDetector({ type: 'builtin', id: 'numbered_enumeration', params: { loose: true, min_items: 2 } }, text).hits.length > 0,
    method_paragraph: runDetector({ type: 'builtin', id: 'method_paragraph_in_intro' }, text).hits.length > 0,
  };
}

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const v = sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
  return Math.round(v * 100) / 100;
}

export interface StyleBaseline {
  samples: number;
  avg_sentence_len: { mean: number; p90: number };
  densities: Record<string, { mean: number; p50: number; p90: number }>;
  numbered_enumeration_ratio: number;
  method_paragraph_ratio: number;
}

export function aggregateStyleMetrics(samples: StyleMetricSample[]): StyleBaseline {
  const n = samples.length;
  const mean = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100 : 0);
  const keys = ['meta_narration', 'abstract_parallel', 'dense_enumeration', 'cliche_phrases'] as const;
  const densities: StyleBaseline['densities'] = {};
  for (const k of keys) {
    const xs = samples.map((s) => s.densities[k]).sort((a, b) => a - b);
    densities[k] = { mean: mean(xs), p50: quantile(xs, 0.5), p90: quantile(xs, 0.9) };
  }
  const lens = samples.map((s) => s.avg_sentence_len).sort((a, b) => a - b);
  return {
    samples: n,
    avg_sentence_len: { mean: mean(lens), p90: quantile(lens, 0.9) },
    densities,
    numbered_enumeration_ratio: n ? Math.round((samples.filter((s) => s.numbered_enumeration).length / n) * 100) / 100 : 0,
    method_paragraph_ratio: n ? Math.round((samples.filter((s) => s.method_paragraph).length / n) * 100) / 100 : 0,
  };
}

import { SECTION_TYPES, type SectionType } from '../shared/constants';

const HEADING_SECTION_GUESS: [RegExp, SectionType][] = [
  [/摘要|内容提要|abstract/i, 'abstract'],
  [/引言|导论|导言|问题的提出|前言/, 'introduction'],
  [/结语|结论|结束语|余论|总结|思考与展望/, 'conclusion'],
  [/文献|研究综述|既有研究/, 'literature_review'],
  [/理论|分析框架|框架/, 'theory_framework'],
  [/研究设计|方法|数据|样本/, 'research_design'],
  [/计量|回归|实证结果|统计检验/, 'quantitative_discussion'],
];

export function guessSectionType(heading: string, explicit?: string): SectionType | null {
  if (explicit && (SECTION_TYPES as readonly string[]).includes(explicit)) return explicit as SectionType;
  for (const [re, t] of HEADING_SECTION_GUESS) if (re.test(heading)) return t;
  return null;
}

/** 字符二元组 Jaccard 相似度（规则去重、句子对齐用）。 */
export function bigramJaccard(a: string, b: string): number {
  const grams = (s: string) => {
    const t = s.replace(/\s+/g, '');
    const set = new Set<string>();
    for (let i = 0; i < t.length - 1; i++) set.add(t.slice(i, i + 2));
    return set;
  };
  const A = grams(a);
  const B = grams(b);
  if (!A.size && !B.size) return 1;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

export interface SentencePair {
  before: string;
  after: string;
  similarity: number;
}

/**
 * 句级差分：以 LCS 对齐未改动句，输出被改写的句段对（删 + 增成对出现时）。
 * 纯删除或纯新增不输出（不构成改写正反例）。
 */
export function diffSentences(before: string, after: string, limit = 6): SentencePair[] {
  const A = splitSentences(normalizeForStyle(before)).filter((s) => countChars(s) >= 6);
  const B = splitSentences(normalizeForStyle(after)).filter((s) => countChars(s) >= 6);
  const n = A.length;
  const m = B.length;
  if (!n || !m) return [];
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = A[i] === B[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const pairs: SentencePair[] = [];
  let i = 0;
  let j = 0;
  let removed: string[] = [];
  let added: string[] = [];
  const flush = () => {
    if (removed.length && added.length) {
      const b = removed.join('');
      const a = added.join('');
      pairs.push({ before: b, after: a, similarity: Math.round(bigramJaccard(b, a) * 100) / 100 });
    }
    removed = [];
    added = [];
  };
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      flush();
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      removed.push(A[i]!);
      i++;
    } else {
      added.push(B[j]!);
      j++;
    }
  }
  while (i < n) removed.push(A[i++]!);
  while (j < m) added.push(B[j++]!);
  flush();
  // 过长的整段重写拆不出可学习的句对，限制长度；保留改动最大的若干组
  return pairs
    .filter((p) => countChars(p.before) <= 600 && countChars(p.after) <= 600)
    .sort((x, y) => x.similarity - y.similarity)
    .slice(0, limit);
}

// ---------------------------------------------------------------------------
// 实质学术深度锚点提取与改写防坍缩比对（不考核字数/篇幅涨跌，只核对学理要素守恒）
// ---------------------------------------------------------------------------

const CONCEPT_STOPWORDS = new Set([
  '本文',
  '本研究',
  '研究',
  '问题',
  '分析',
  '政策',
  '国家',
  '政府',
  '美国',
  '中国',
  '世界',
  '国际',
  '影响',
  '作用',
  '发展',
  '情况',
  '方面',
  '过程',
  '基础',
  '主要',
  '相关',
  '既有',
  '现有',
  '已有',
  '不同',
  '重要',
  '核心',
  '具体',
  '关键',
  '进一步',
  '一定',
  '可能',
  '探讨',
  '考察',
  '讨论',
  '提出',
  '指出',
  '认为',
  '表明',
  '显示',
  '揭示',
]);

const RULING_OUT_PATTERNS: RegExp[] = [
  /(?:不能|难以|无法|不足以|不可)(?:仅|单|简单|单纯|只)?(?:由|归因于|归结为|用|靠|以|凭)[^。；！？\n]{2,48}(?:加以)?(?:解释|说明|概括|理解)?/g,
  /并非(?:单纯|简单|仅|只是)?[^。；！？\n]{2,48}而是[^。；！？\n]{2,48}/g,
  /不是(?:单纯|简单|仅|只是)?[^。；！？\n]{2,48}而是[^。；！？\n]{2,48}/g,
  /(?:避免|切忌|不能)以[^。；！？\n]{2,36}(?:概括|替代|等同于)[^。；！？\n]{2,36}/g,
  /(?:不等于|不同于|区别于|而非(?:仅|单纯)?)[^。；！？，\n]{2,30}/g,
  // 风格规则要求去掉“不是……而是……”后，直接排他命题仍须视为排他张力守恒
  /(?:只是表象|并非充分(?:解释|说明|条件)|不足以(?:解释|说明)|才是(?:原因|关键|实质))/g,
];

const BOUNDARY_PATTERNS: RegExp[] = [
  /(?:尚不足以|不能据此|并不意味着|不代表|不能替代|不足以证明|不能直接推出)[^。；！？\n]{2,48}/g,
  /(?:在何种条件下|唯有在|只有在|取决于|受制于|有赖于|系于)[^。；！？\n]{2,48}/g,
  /以[^。；！？\n]{2,36}为(?:前提|条件)/g,
  /由[^。；！？\n]{2,36}决定/g,
];

const DESIGNATOR_RE =
  /(?:\b\d+\s*(?:U\.S\.C\.|C\.F\.R\.)\s*§?\s*\d[\w.-]{0,16}\b|\bPub\.\s*L\.\s*\d[\w.-]{1,16}\b|\b(?:DA|EO|FCC|GAO|NDAA|NSS|FY|OMB|NSPD|SPD|UN|A|S|H\.R\.)[-/\s]?\d[\w./-]{1,18}\b)/g;

/**
 * 从项目题卡、论证框架与关联理论模型的结构化文本中提炼候选核心学理术语池（3–12 字），
 * 供改写前后对比“原稿已展开的本项目核心概念是否被缩句抹平”。
 */
export function extractAnchorTermsFromTexts(sources: (string | null | undefined)[]): string[] {
  const candidates = new Set<string>();
  for (const raw of sources) {
    if (!raw) continue;
    for (const qm of raw.matchAll(/[“「]([^”」\n]{2,14})[”」]/g)) {
      const term = qm[1]!.trim();
      if (!/[，。；：？！]/.test(term) && !CONCEPT_STOPWORDS.has(term) && !QUOTED_METAPHOR_RE.test(term) && !/底盘|基本盘|破网|建网/.test(term)) {
        candidates.add(term);
      }
    }
    const cleaned = raw
      .replace(/^[A-Za-z0-9一二三四五六七八九十]+[：:.、\s]+/gm, ' ')
      .replace(/【[^】]{1,20}】/g, ' ');
    const chunks = cleaned.split(
      /[，。；：？！、（）()【】[\]“”‘’《》\s/／|—\-→+]+|以及|及其|或者|如何|为何|是否|关于|围绕|针对|通过|依托|基于|结合|对于|置于|纳入|作为|从而|进而|推动|塑造|影响|决定|导致|(?<=[\u4e00-\u9fff]{2})(?:与|和|及)(?=[\u4e00-\u9fff]{2})/,
    );
    for (const c of chunks) {
      const t = c
        .replace(/^(?:的|了|着|与|和|及|在|对|从|向|把|将|被|揭示|强调|关注|聚焦|围绕|涉及)+/, '')
        .replace(/(?:的(?:变化|变迁|演进|调整|差异|联系|关系|逻辑|过程|问题|影响|作用)|等|了|着|的)+$/, '')
        .trim();
      if (/^[\u4e00-\u9fff]{4,10}$/.test(t) && !CONCEPT_STOPWORDS.has(t) && !QUOTED_METAPHOR_RE.test(t) && !/底盘|基本盘/.test(t)) {
        candidates.add(t);
      }
    }
  }
  const list = [...candidates].sort((a, b) => b.length - a.length);
  return list.slice(0, 80);
}

export interface SubstantiveMarkers {
  evidence_codes: string[];
  matched_concepts: string[];
  quoted_concepts: string[];
  designators: string[];
  ruling_out_clauses: string[];
  boundary_clauses: string[];
}

function collectPatternMatches(text: string, patterns: RegExp[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const re of patterns) {
    const local = new RegExp(re.source, re.flags);
    for (const m of text.matchAll(local)) {
      const s = m[0].trim();
      if (s.length < 4 || seen.has(s)) continue;
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

/** 提取一段学术正文中的实质学术锚点（引证编号、核心概念、法案/文号、排他解释与条件边界）。 */
export function extractSubstantiveMarkers(md: string, projectConceptPool: string[] = []): SubstantiveMarkers {
  const evidenceSet = new Set<string>();
  for (const m of md.matchAll(/\[\[([^\]]+)\]\]/g)) {
    for (const em of m[1]!.matchAll(/\bE\d+\b/g)) evidenceSet.add(em[0]);
  }
  if (evidenceSet.size === 0) {
    for (const fm of md.matchAll(/\[\^(\d+)\]/g)) evidenceSet.add(`^${fm[1]}`);
  }

  const plain = normalizeForStyle(md);
  const quotedSet = new Set<string>();
  for (const qm of plain.matchAll(QUOTED_SPAN_RE)) {
    const q = (qm[1] ?? qm[2] ?? qm[3] ?? qm[4] ?? qm[5] ?? '').trim();
    if (!/[，。；：？！]/.test(q) && !CONCEPT_STOPWORDS.has(q) && !QUOTED_METAPHOR_RE.test(q) && !/底盘|基本盘|破网|建网/.test(q)) {
      quotedSet.add(q);
    }
  }

  const matched: string[] = [];
  for (const term of projectConceptPool) {
    if (term.length < 3) continue;
    if (plain.includes(term) && !matched.some((longer) => longer.includes(term))) {
      matched.push(term);
    }
  }

  const designators = [...new Set([...md.matchAll(DESIGNATOR_RE)].map((m) => m[0].replace(/\s+/g, ' ').trim()))];
  return {
    evidence_codes: [...evidenceSet],
    matched_concepts: matched.slice(0, 20),
    quoted_concepts: [...quotedSet].slice(0, 12),
    designators: designators.slice(0, 12),
    ruling_out_clauses: collectPatternMatches(plain, RULING_OUT_PATTERNS).slice(0, 8),
    boundary_clauses: collectPatternMatches(plain, BOUNDARY_PATTERNS).slice(0, 8),
  };
}

const CAUSAL_MEDIATION_PATTERNS: RegExp[] = [
  /之所以[^。！？；\n]{2,56}(?:在于|源于|系于|是因为)/g,
  /(?:受制于|受限于|根源于|根源在于|得益于|归因于|引致|致使|促使|倒逼|迫使|诱发|催生|折射出|演化为|转化为|传导至)[^，。！？；\n]{2,36}/g,
  /受[^，。！？；\n]{1,24}(?:掣肘|制约|驱动|牵引)/g,
  /为[^，。！？；\n]{2,28}(?:奠定|提供|创造)[^，。！？；\n]{0,16}/g,
  /以[^，。！？；\n]{2,28}为(?:中介|抓手|支点|纽带|载体|代价|支撑|依托|传导)/g,
  /(?:通过|借助|依托|凭借)[^，。！？；\n]{3,36}(?:实现|维持|塑造|规避|缓解|强化|对冲|重塑|嵌入|锁定|推进|构建|重构|决定)/g,
  /在[^，。！？；\n]{3,40}(?:约束|背景|压力|冲击|条件|格局|框架|态势|掣肘|张力)下[，,]/g,
  /(?:进而|从而|由此|因而|据此)(?:在|使|导致|促成|推动|塑造|形成|制约)?[^，。！？；\n]{3,32}/g,
];

const SUBORDINATE_COMPLEX_PATTERNS: RegExp[] = [
  /(?:尽管|虽然|固然|即便|纵使|虽(?:已|有|然)?)[^。！？；\n]{3,64}(?:但|却|仍|依然|难以|并未|未能|尚)/g,
  /(?:一旦|倘若|若|唯有|只有|只要)[^。！？；\n]{3,48}(?:便|将|才|方能|势必|则|就)/g,
  /(?:不仅|既)[^。！？；\n]{2,48}(?:而且|更|还|亦|也|同时)/g,
  /随着[^，。！？；\n]{3,36}[，,][^。！？；\n]{4,48}/g,
];

export interface SyntacticAndCausalDensity {
  sentence_count: number;
  avg_sentence_chars: number;
  short_fragment_ratio: number;
  max_consecutive_flat_shorts: number;
  causal_mediation_count: number;
  subordinate_clause_count: number;
  complex_frame_samples: string[];
}

function sentenceHasComplexOrBoundaryMarker(s: string): boolean {
  return (
    collectPatternMatches(s, CAUSAL_MEDIATION_PATTERNS).length > 0 ||
    collectPatternMatches(s, SUBORDINATE_COMPLEX_PATTERNS).length > 0 ||
    collectPatternMatches(s, RULING_OUT_PATTERNS).length > 0 ||
    collectPatternMatches(s, BOUNDARY_PATTERNS).length > 0
  );
}

/**
 * 测量段落/章节的因果传导结构与学术复句层次密度（不考核总字数，专用于识别“名词未丢但因果压扁、长复句切碎成口水短句”）。
 * 冲突协调器 2：允许“短判断句立论（一句一核）+ 长条件因果复句展开”的长短错落节奏，仅对连续 ≥3 句无因果/从句的平铺短碎句报警。
 */
export function measureSyntacticAndCausalDensity(md: string): SyntacticAndCausalDensity {
  const plain = normalizeForStyle(md);
  const sentences = splitSentences(plain)
    .map((s) => s.trim())
    .filter((s) => countChars(s) >= 6);
  const sentence_count = sentences.length;
  const lengths = sentences.map((s) => countChars(s));
  const avg_sentence_chars = sentence_count
    ? Math.round((lengths.reduce((acc, n) => acc + n, 0) / sentence_count) * 10) / 10
    : 0;
  const shortCount = lengths.filter((n) => n < 18).length;
  const short_fragment_ratio = sentence_count ? Math.round((shortCount / sentence_count) * 100) / 100 : 0;

  let curRun = 0;
  let maxRun = 0;
  for (let i = 0; i < sentences.length; i++) {
    const isFlatShort = lengths[i]! < 20 && !sentenceHasComplexOrBoundaryMarker(sentences[i]!);
    if (isFlatShort) {
      curRun++;
      if (curRun > maxRun) maxRun = curRun;
    } else {
      curRun = 0;
    }
  }

  const causalHits = collectPatternMatches(plain, CAUSAL_MEDIATION_PATTERNS);
  const subHits = collectPatternMatches(plain, SUBORDINATE_COMPLEX_PATTERNS);
  return {
    sentence_count,
    avg_sentence_chars,
    short_fragment_ratio,
    max_consecutive_flat_shorts: maxRun,
    causal_mediation_count: causalHits.length,
    subordinate_clause_count: subHits.length,
    complex_frame_samples: [...new Set([...causalHits, ...subHits])].slice(0, 8),
  };
}

export interface SubstantiveDepthDiff {
  preserved: boolean;
  dropped_evidence_codes: string[];
  dropped_concepts: string[];
  dropped_designators: string[];
  dropped_ruling_out: string[];
  dropped_boundaries: string[];
  causal_flattened: boolean;
  syntactic_atomization: boolean;
  syntactic_shift: {
    before_avg_sentence_chars: number;
    after_avg_sentence_chars: number;
    before_complex_frames: number;
    after_complex_frames: number;
    after_short_fragment_ratio: number;
    after_max_consecutive_flat_shorts?: number;
  };
  /** 仅返回给 AI 做内部静默自查，不在前台打扰用户，也不计入阻断或篇幅考核 */
  silent_advisories: string[];
}

/**
 * 对比改写前后的实质学术深度守恒（零总字数/总篇幅考核）：
 * 检查原稿已落纸的证据挂接、项目核心学理概念、精确文号限定、排他张力、条件边界，
 * 以及是否存在“保留了名词但把因果传导链压扁、把学术复句切碎成口水短句”的结构坍缩。
 */
export function diffSubstantiveDepth(beforeMd: string, afterMd: string, projectConceptPool: string[] = []): SubstantiveDepthDiff {
  const before = extractSubstantiveMarkers(beforeMd, projectConceptPool);
  const after = extractSubstantiveMarkers(afterMd, projectConceptPool);
  const afterPlain = normalizeForStyle(afterMd);

  const beforeDensity = measureSyntacticAndCausalDensity(beforeMd);
  const afterDensity = measureSyntacticAndCausalDensity(afterMd);

  const afterEv = new Set(after.evidence_codes);
  const droppedEv = before.evidence_codes.filter((c) => !afterEv.has(c));

  const conceptCandidates = [...new Set([...before.matched_concepts, ...before.quoted_concepts])];
  const droppedConcepts = conceptCandidates.filter((term) => !afterPlain.includes(term)).slice(0, 8);

  const droppedDesignators = before.designators.filter((d) => !afterMd.includes(d) && !afterPlain.includes(d.replace(/\s+/g, ''))).slice(0, 6);

  const droppedRulingOut = before.ruling_out_clauses.length > 0 && after.ruling_out_clauses.length === 0 ? before.ruling_out_clauses.slice(0, 3) : [];
  const droppedBoundaries = before.boundary_clauses.length > 0 && after.boundary_clauses.length === 0 ? before.boundary_clauses.slice(0, 3) : [];

  const beforeComplex = beforeDensity.causal_mediation_count + beforeDensity.subordinate_clause_count;
  const afterComplex = afterDensity.causal_mediation_count + afterDensity.subordinate_clause_count;
  // 若改写后仍保留了排他或条件边界命题，视作至少保留了 1 处复杂学理关系，不误判精炼长句
  const effectiveAfterComplex = afterComplex + (after.ruling_out_clauses.length > 0 ? 1 : 0) + (after.boundary_clauses.length > 0 ? 1 : 0);

  const causal_flattened =
    (beforeComplex >= 2 && effectiveAfterComplex === 0) ||
    (beforeComplex >= 4 && afterComplex === 0 && effectiveAfterComplex <= 1);

  const syntactic_atomization =
    ((beforeDensity.sentence_count >= 2 && beforeDensity.avg_sentence_chars >= 28) ||
      (beforeDensity.sentence_count === 1 && beforeDensity.avg_sentence_chars >= 45)) &&
    afterDensity.sentence_count >= 4 &&
    afterDensity.avg_sentence_chars < 23 &&
    afterDensity.avg_sentence_chars <= beforeDensity.avg_sentence_chars * 0.65 &&
    afterDensity.short_fragment_ratio >= 0.45 &&
    (afterDensity.max_consecutive_flat_shorts >= 3 || effectiveAfterComplex === 0);

  const silent_advisories: string[] = [];
  if (droppedEv.length > 0) {
    silent_advisories.push(`改写后漏掉了原稿已挂接的引证标记：${droppedEv.join('、')}。`);
  }
  if (droppedConcepts.length > 0) {
    silent_advisories.push(`原稿中的核心概念/特定界定词在新稿中消失（疑似被白话上位词泛化）：${droppedConcepts.map((c) => `「${c}」`).join('、')}。`);
  }
  if (droppedDesignators.length > 0) {
    silent_advisories.push(`原稿中的精确法案/文号标识在新稿中丢失：${droppedDesignators.join('、')}。`);
  }
  if (droppedRulingOut.length > 0) {
    silent_advisories.push(
      `原稿中的排他性理论张力/概念区分命题在新稿中被整层抹平（原句含：${droppedRulingOut.map((s) => `「${s.slice(0, 36)}」`).join('；')}）。`,
    );
  }
  if (droppedBoundaries.length > 0) {
    silent_advisories.push(
      `原稿中的条件性传导/证据效力边界限定在新稿中全部消失（原句含：${droppedBoundaries.map((s) => `「${s.slice(0, 36)}」`).join('；')}）。`,
    );
  }
  if (causal_flattened) {
    silent_advisories.push(
      `原稿包含多层因果传导与条件/让步复句结构（如${beforeDensity.complex_frame_samples
        .slice(0, 2)
        .map((s) => `「${s.slice(0, 30)}」`)
        .join('、')}），改写后因果传导衔接被压扁为平铺直叙，请恢复 X → M → Y 的条件限定与传导谓语。`,
    );
  }
  if (syntactic_atomization) {
    silent_advisories.push(
      `改写后出现明显的学术复句碎化坍缩（句均有效字数由 ${beforeDensity.avg_sentence_chars} 字骤降至 ${afterDensity.avg_sentence_chars} 字，短碎句占比达 ${Math.round(afterDensity.short_fragment_ratio * 100)}%）；消除模板词时应重组为带条件/范围限定从句的单主干学术复句，切忌拆碎成浅白口水短句。`,
    );
  }

  return {
    preserved: silent_advisories.length === 0,
    dropped_evidence_codes: droppedEv,
    dropped_concepts: droppedConcepts,
    dropped_designators: droppedDesignators,
    dropped_ruling_out: droppedRulingOut,
    dropped_boundaries: droppedBoundaries,
    causal_flattened,
    syntactic_atomization,
    syntactic_shift: {
      before_avg_sentence_chars: beforeDensity.avg_sentence_chars,
      after_avg_sentence_chars: afterDensity.avg_sentence_chars,
      before_complex_frames: beforeComplex,
      after_complex_frames: afterComplex,
      after_short_fragment_ratio: afterDensity.short_fragment_ratio,
      after_max_consecutive_flat_shorts: afterDensity.max_consecutive_flat_shorts,
    },
    silent_advisories,
  };
}

// ---------------------------------------------------------------------------
// 零正则门槛词句编译与自然语言规则自动检测器推断（P5.2）
// ---------------------------------------------------------------------------

function escapeRegexLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 将单个用户词条或带“……”占位符的句型模板编译为安全正则分支：
 * - 普通词条（如“底盘”“在很大程度上”）→ 字面转义
 * - 句型骨架（如“不在于……而在于……”“向……延伸”“相关……”）→ 中间“……”转为有界句内跨度，末尾“……”省略或转为紧邻短词
 */
function compileSingleTermOrTemplate(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^[“"''「『‘’]+|[”"''」』‘’]+$/g, '')
    .trim();
  if (!cleaned) return null;

  const normalizedEllipsis = cleaned.replace(/…+|\.{3,}/g, '……');
  if (!normalizedEllipsis.includes('……')) {
    return escapeRegexLiteral(normalizedEllipsis);
  }

  const hasLeading = normalizedEllipsis.startsWith('……');
  const hasTrailing = normalizedEllipsis.endsWith('……');
  const parts = normalizedEllipsis
    .split('……')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return null;

  if (parts.length === 1) {
    const lit = escapeRegexLiteral(parts[0]!);
    if (hasTrailing && !hasLeading) {
      return `${lit}[\\u4e00-\\u9fffA-Za-z0-9]{1,8}`;
    }
    return lit;
  }

  if (parts[0] === '向') {
    const escaped = parts.map(escapeRegexLiteral);
    escaped[0] = '(?<![方转导取倾指迈走面定双单反逆])向';
    return escaped.join('[^，。！？；\\n]{1,24}');
  }
  return parts.map(escapeRegexLiteral).join('[^。！？；\\n]{0,36}');
}

/**
 * 把用户输入的禁用词表或句型列表（数组或以顿号/逗号/分号/换行分隔的字符串）编译为安全 regex DetectorSpec。
 */
export function compileKeywordsToRegexDetector(
  rawInput: string | string[],
  label = '词句匹配检测',
): DetectorSpec | null {
  const list = Array.isArray(rawInput)
    ? rawInput
    : rawInput.split(/[、，,；;\n|]+/);
  const cleanedItems = list
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    // 多项列表允许“仍”等单字连接词，但拒绝单个拉丁字母，避免 a|b 被拆成过宽匹配
    .filter((s) => s.length >= 2 || /[\u4e00-\u9fff]/.test(s));
  if (cleanedItems.length === 0) return null;
  // 单项至少 2 个字符（多项列表允许含“仍”等单字连接词）
  if (cleanedItems.length === 1 && cleanedItems[0]!.replace(/[“”"'‘’….\s]/g, '').length < 2) {
    return null;
  }

  const branches: string[] = [];
  const seen = new Set<string>();
  for (const item of cleanedItems) {
    const br = compileSingleTermOrTemplate(item);
    if (!br || seen.has(br)) continue;
    const candidate = branches.length ? `${branches.join('|')}|${br}` : br;
    // 超长词表不得静默截断，否则后台会以为全部禁用词都已生效
    if (candidate.length > MAX_REGEX_PATTERN_CHARS) return null;
    seen.add(br);
    branches.push(br);
  }
  if (branches.length === 0) return null;
  const pattern = branches.join('|');
  if (validateRegexDetector(pattern)) return null;
  return { type: 'regex', pattern, label: label.slice(0, 60) };
}

const GENERIC_NON_LEXICAL_PHRASES =
  /(?:过多|大量|空泛|笼统|含混|装饰性|工程技术细节|技术细节|抽象名词|比喻|形象化|机械|套话|模板句式|修饰|连接表达|研究方法|首都|双引号|多层并列|口水|碎句)$/;

/**
 * 当后台或 AI 客户端新建/修订规则未显式提供 detector（即 detector === undefined）时，
 * 从规则自然语言表述中确定性推断最匹配的内置检测器或提取具体禁用词句；
 * 若属高阶学术立场、论证深度或资料取舍原则（无固定字面禁用词），返回 null（作为高阶语义/结构规范生效，避免误报）。
 */
export function inferDetectorFromStatement(statement: string, ruleKind?: string): DetectorSpec | null {
  const s = statement.trim();
  if (!s) return null;

  // 1. 明确对应内置检测器的典型规则表述
  if (/首都.{0,10}(?:代指|借代|指代|代替)|以首都代指/.test(s)) {
    return { type: 'builtin', id: 'capital_metonymy' };
  }
  if (/(?:双引号|引号).{0,18}(?:抽象|短语|名词|词汇|标签)/.test(s) || /(?:少用|不用|避免)[“"「『‘’]?相关(?:……|\.{2,})?/.test(s)) {
    return { type: 'builtin', id: 'quoted_abstract_and_vague' };
  }
  if (/值得注意的是|总而言之|综上所述|不难发现|模板套话/.test(s)) {
    return { type: 'builtin', id: 'cliche_phrases' };
  }
  if (/首先.{0,8}其次/.test(s)) {
    return { type: 'builtin', id: 'shouxian_qici' };
  }
  if (/第一[，,、]?.{0,10}第二/.test(s)) {
    return { type: 'builtin', id: 'numbered_enumeration' };
  }
  if (/(?:相邻|连续).{0,10}(?:自然段|段落).{0,14}(?:起首|开头)/.test(s)) {
    return { type: 'builtin', id: 'repeated_paragraph_opener' };
  }
  if (/元叙事|施工步骤|本文将|本研究/.test(s) && /(?:少用|不用|避免|忌)/.test(s)) {
    return { type: 'builtin', id: 'meta_narration' };
  }
  if (/引言.{0,24}(?:研究方法|资料来源|研究时段)/.test(s) && /(?:不单列|不集中|不要|避免|下沉)/.test(s)) {
    return { type: 'builtin', id: 'method_paragraph_in_intro' };
  }
  if (
    (/(?:三项|三个|多项).{0,14}(?:并列|排比)/.test(s) || /(?:抽象名词|排比并列).{0,14}(?:堆叠|连续|高频)/.test(s)) &&
    /(?:不用|少用|避免|切忌|忌)/.test(s)
  ) {
    const denseOnly = /连续多次|高频连续|高频密集/.test(s);
    return {
      type: 'builtin',
      id: 'abstract_parallel',
      params: denseOnly ? { min_in_window: 2, window_chars: 320 } : {},
    };
  }

  // 2. 纯偏好型/高阶结构原则若不含“不用/少用/禁用/避免”等负面禁用词提示，不强绑字面正则
  const negMatch = /(?:尽可能不用|尽量不用|尽量少用|不高频密集使用|不高频使用|切忌使用|避免使用|禁止使用|禁用|不用|少用|慎用|忌用)\s*([^。；;\n]{2,140})/.exec(
    s,
  );
  if (!negMatch) return null;
  if (ruleKind === 'structure' && !/[“"”]|、|……/.test(negMatch[1]!)) return null;

  const tail = (negMatch[1]!.trim().split(/[，,]?(?:改用|改为|换成|而用|建议改用|建议用|宜改用|宜用)/)[0] ?? '').trim();
  if (!tail) return null;

  // 2a. 提取带引号的具体禁用词或句型列表（如：不用“张力”、“底盘”、“基本盘”）
  const quoted = [
    ...tail.matchAll(/“([^”\n]{1,30})”|「([^」\n]{1,30})」|『([^』\n]{1,30})』|‘([^’\n]{1,30})’|"([^"\n]{1,30})"/g),
  ]
    .map((m) => (m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5] ?? '').trim())
    .filter(Boolean);
  if (quoted.length >= 1) {
    const det = compileKeywordsToRegexDetector(quoted, '自动识别禁用词句');
    if (det) return det;
  }

  // 2b. 提取无引号但以顿号分隔、以“等……”收束的具体词表或模板句型（如：不用张力、底盘、基本盘等…… / 不用不在于……而在于……、不是……而是……等模板句式）
  const beforeEtc = tail.split(/等(?:用户指出的)?(?:修饰|连接|比喻|模板|词|字|句|表达|套话|术语|指代|用法|表述|标签|说法|提法|用语|措辞|字眼)/)[0] ?? tail;
  if (beforeEtc.includes('、') || beforeEtc.includes('……')) {
    const rawParts = beforeEtc
      .split(/[、，,]+/)
      .map((x) => x.replace(/^(?:使用|采用|出现)/, '').trim())
      .filter((x) => x.length >= 1 && x.length <= 24)
      .filter((x) => !GENERIC_NON_LEXICAL_PHRASES.test(x));
    if (rawParts.length >= 2 || (rawParts.length === 1 && rawParts[0]!.includes('……'))) {
      const det = compileKeywordsToRegexDetector(rawParts, '自动识别禁用词句');
      if (det) return det;
    }
  }

  return null;
}

