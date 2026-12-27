import { countChars } from './style-detectors';

// ---------------------------------------------------------------------------
// 1. 段落级句群拓扑解构与去事实化骨架提炼（Paragraph Discourse Units）
// ---------------------------------------------------------------------------

export type SentenceDiscourseRole =
  | '立论判断句'
  | '既有盲区/排他辨析句'
  | '条件与中介传导句'
  | '实证/制度事实锚定句'
  | '递进推演与效应展开句'
  | '限度折现与边界收束句';

export type CadenceType =
  | 'short_thesis_long_chain'
  | 'concession_pivot'
  | 'balanced_progression';

export interface AnchorCardHint {
  id: string;
  original_excerpt: string;
  abstract_skeleton: string;
  move_name?: string | null;
}

export interface ParagraphDiscourseTopology {
  sentences: string[];
  sentence_count: number;
  char_count: number;
  sentence_lengths: number[];
  cadence_type: CadenceType;
  cadence_label: string;
  role_sequence: SentenceDiscourseRole[];
  inter_sentence_links: string[];
  paragraph_skeleton: string;
  quality_score: number;
}

const PROTECTED_DOT_PLACEHOLDER = '\uE000';

/** 保护缩写与小数点中的英文句点，防止把 U.S.C. / Vol. 43 / et al. / 3.14 误切成碎句。 */
export function splitAcademicSentences(raw: string): string[] {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const guarded = cleaned
    .replace(/\b(?:U\.S\.C|U\.S|U\.K|E\.U|U\.N|Vol|No|pp|p|et al|vs|Dr|Prof|Inc|Ltd|Co|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\./gi, (m) =>
      m.replace(/\./g, PROTECTED_DOT_PLACEHOLDER),
    )
    .replace(/(\d)\.(\d)/g, `$1${PROTECTED_DOT_PLACEHOLDER}$2`)
    .replace(/\b([A-Z])\./g, `$1${PROTECTED_DOT_PLACEHOLDER}`);

  const parts = guarded
    .split(/(?<=[。！？!?；;]|(?<!\uE000)\.(?=\s+[A-Z"“‘(]))/u)
    .map((s) => s.replaceAll(PROTECTED_DOT_PLACEHOLDER, '.').trim())
    .filter((s) => countChars(s) >= 6);
  return parts;
}

const MECHANICAL_LIST_RE =
  /(?:首先[，,、]|其次[，,、]|最后[，,、]|第一[，,、]|第二[，,、]|第三[，,、]|一是[，,、]?|二是[，,、]?|三是[，,、]?)/;

const NOISE_PARAGRAPH_RE =
  /^(?:表\s*\d|图\s*\d|注[：:]|资料来源[：:]|数据来源[：:]|内容提要|关键词|作者简介|基金项目|Abstract|Keywords)/i;

const INTER_SENTENCE_HOOK_PATTERNS: RegExp[] = [
  /^(?:然而|但|不过|尽管如此|即便如此|与此同时|在此基础上|在此背景下|在此进程中|在这一过程中|在这一背景下|受此影响|受此驱动)/,
  /^(?:由此(?:可见|观之|引致|导致)?|因此|因而|据此|进而言之|进一步看|换言之|具体而言|申言之|从这一意义上看|反观|相较而言|与之相对)/,
  /^(?:这一(?:机制|逻辑|过程|态势|转向|格局|分化|矛盾|调整|约束|制度|路径|悖论)|上述(?:约束|压力|机制|因素|政策|分化|矛盾|举措)|该(?:机制|政策|战略|法案|制度|模式))/,
  /^(?:正因如此|有鉴于此|基于此|唯有如此|不仅如此|诚然|固然|当然)/,
];

function extractInterSentenceLinks(sentences: string[]): string[] {
  const links: string[] = [];
  sentences.forEach((s, idx) => {
    const trimmed = s.replace(/^[“"‘'（(]+/, '').trim();
    for (const re of INTER_SENTENCE_HOOK_PATTERNS) {
      const m = re.exec(trimmed);
      if (m?.[0]) {
        links.push(`第${idx + 1}句首：「${m[0]}…」`);
        break;
      }
    }
    // 句内核心条件/让步/因果骨架提示
    const frameMatch =
      /(?:尽管|虽然|固然)[^，。]{2,20}[，,][^。]{0,12}(?:但|却|仍)/.exec(trimmed)
        ? '让步转折（尽管/虽……但/却……）'
        : /(?:受制于|受限于)[^，。]{2,20}/.exec(trimmed)
          ? '约束归因（受制于……）'
          : /(?:唯有|只有)[^，。]{2,20}(?:方能|才)/.exec(trimmed)
            ? '阈值条件（唯有……方能……）'
            : /(?:并非|不能仅由|不足以)[^，。]{2,20}(?:而是|解释)/.exec(trimmed)
              ? '排他辨析（并非/不能仅由……）'
              : null;
    if (frameMatch && !links.includes(frameMatch)) {
      links.push(frameMatch);
    }
  });
  return links.slice(0, 6);
}

export function classifySentenceRole(sentence: string, idx: number, total: number): SentenceDiscourseRole {
  const s = sentence.trim();
  if (/(?:既有(?:研究|文献|解释|观点)|传统(?:观点|理论)|不能仅由|并非由?[^，。]{1,18}单[一向]决定|难以解释|忽视了|未能廓清)/.test(s)) {
    return '既有盲区/排他辨析句';
  }
  if (
    idx === total - 1 &&
    /(?:然而|但|不过|受制于|受限于|尚不足以|仍面临|难以根本|限度|瓶颈|掣肘|取决于|有赖于|边界)/.test(s)
  ) {
    return '限度折现与边界收束句';
  }
  if (/(?:受制于|受限于|在[^，。]{2,28}(?:约束|压力|背景|冲击|格局|框架)下|通过|依托|借助|凭借|唯有|一旦|倘若|之所以)/.test(s)) {
    return '条件与中介传导句';
  }
  if (/(?:例如|以[^，。]{2,20}为例|\d{4}\s*年|法案|总统令|行政令|白皮书|决议|预算|数据显示|统计表明|《[^》]{2,30}》)/.test(s)) {
    return '实证/制度事实锚定句';
  }
  if (idx === 0) {
    return '立论判断句';
  }
  if (/(?:然而|但|不过|尽管|固然|受限于|限度|瓶颈|折损|挤出)/.test(s)) {
    return '限度折现与边界收束句';
  }
  return '递进推演与效应展开句';
}

const SOVEREIGN_AND_PROPER_REPLACEMENTS: [RegExp, string][] = [
  [/《[^》]{2,40}》/g, '[特定战略/政策文本]'],
  [/\b(?:19|20)\d{2}\s*[—–-]\s*(?:19|20)\d{2}\s*年?/g, '[特定时期]'],
  [/(?:19|20)\d{2}\s*年(?:\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?)?/g, '[特定时点]'],
  [/\d+(?:\.\d+)?%/g, '[具体比例]'],
  [/\d+(?:\.\d+)?\s*(?:亿|万|千|百)?\s*(?:美元|卢布|欧元|元|颗|枚|次|项|个|家|国)/g, '[具体规模]'],
  [
    /(?:俄罗斯联邦政府|俄罗斯国家航天集团|俄国家航天集团|美国国防部|美国国务院|美国白宫|联邦通信委员会|欧盟委员会|联合国安理会|北约|欧盟|东盟|上海合作组织|金砖国家)/g,
    '[核心制度/主管机构]',
  ],
  [
    /(?:俄罗斯|美国|中国|乌克兰|苏联|日本|德国|英国|法国|印度|哈萨克斯坦|乌兹别克斯坦|伊朗|以色列|土耳其|韩国|朝鲜|越南|菲律宾|澳大利亚|加拿大|巴西)/g,
    '[目标行为体]',
  ],
  [/(?:莫斯科|华盛顿|布鲁塞尔|北京|东京|柏林|伦敦|巴黎|基辅|新德里)/g, '[行为体当局]'],
  [/(?:特朗普|拜登|奥巴马|普京|泽连斯基|马克龙|朔尔茨)(?:政府|当局|时期|任期)?/g, '[特定执政当局]'],
  [/(?:俄乌冲突|乌克兰危机|中美博弈|美俄博弈|冷战)/g, '[重大地缘冲击]'],
  [/\b[A-Z][A-Za-z0-9/-]{2,18}\b/g, '[专业机制/标识]'],
];

/** 将单句脱敏为保留连接词、指代词与复句谓语的句法骨架。 */
export function defactualizeSentenceToSkeleton(sentence: string): string {
  let out = sentence.trim();
  // 去掉页下注内嵌上标数字如 ①②③ 或 [1]
  out = out.replace(/[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮]|(?:\[\d{1,3}\])/g, '');
  for (const [re, placeholder] of SOVEREIGN_AND_PROPER_REPLACEMENTS) {
    out = out.replace(re, placeholder);
  }
  // 合并连续重复的同类占位符（如“[目标行为体]与[目标行为体]”保留，但“[目标行为体][目标行为体]”合并）
  out = out.replace(/(\[[^\]]+\])\1+/g, '$1');
  if (!/\[[^\]]+\]/.test(out)) {
    // 确保骨架至少包含一个语义槽位，避免原句残留未标记实词
    out = out.replace(/^([^，。；]{4,18})([，,])/, '[前置条件/核心主体]$2');
    if (!/\[[^\]]+\]/.test(out)) {
      out = `[核心议题主体]${out.slice(Math.min(4, Math.floor(out.length / 4)))}`;
    }
  }
  return out;
}

function compactNorm(s: string): string {
  return s.replace(/[\s①②③④⑤⑥⑦⑧⑨⑩]/g, '');
}

/**
 * 分析原刊完整自然段的句群拓扑结构；若非合格学术论证自然段（如过短、列表套话、图表注），返回 null。
 */
export function analyzeParagraphDiscourseTopology(
  rawParagraph: string,
  anchorCards: AnchorCardHint[] = [],
): ParagraphDiscourseTopology | null {
  const cleaned = rawParagraph
    .replace(/[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const totalChars = countChars(cleaned);
  if (totalChars < 100 || totalChars > 680) return null;
  if (NOISE_PARAGRAPH_RE.test(cleaned)) return null;
  if (MECHANICAL_LIST_RE.test(cleaned)) return null;
  // 排除参考文献/目录残片（过多书名号或年份密集）
  if ((cleaned.match(/《/g) ?? []).length >= 5) return null;

  const sentences = splitAcademicSentences(cleaned);
  if (sentences.length < 3 || sentences.length > 7) return null;

  const lengths = sentences.map((s) => countChars(s));
  // 过滤全为破碎短句的非论证段落
  const avgLen = lengths.reduce((a, b) => a + b, 0) / lengths.length;
  if (avgLen < 22) return null;

  const roles = sentences.map((s, i) => classifySentenceRole(s, i, sentences.length));
  const links = extractInterSentenceLinks(sentences);

  const firstLen = lengths[0]!;
  const maxBodyLen = Math.max(...lengths.slice(1));
  const hasConcession = roles.includes('限度折现与边界收束句') || roles.includes('既有盲区/排他辨析句');
  const cadenceType: CadenceType =
    firstLen <= 30 && maxBodyLen >= firstLen + 14
      ? 'short_thesis_long_chain'
      : hasConcession
        ? 'concession_pivot'
        : 'balanced_progression';

  const cadenceSteps = sentences
    .map((_, idx) => `${roles[idx]}(${lengths[idx]}字)`)
    .join(' → ');
  const cadenceLabel =
    cadenceType === 'short_thesis_long_chain'
      ? `短句立论起笔 + 长复句因果展开：${cadenceSteps}`
      : cadenceType === 'concession_pivot'
        ? `机制推进 + 转折/边界折现收束：${cadenceSteps}`
        : `均衡层进句群：${cadenceSteps}`;

  // 组装整段去事实化骨架：若某句命中已核验文法卡，直接嵌用该卡的高精度 abstract_skeleton
  const skeletonSentences = sentences.map((sent) => {
    const normSent = compactNorm(sent);
    for (const card of anchorCards) {
      const normEx = compactNorm(card.original_excerpt);
      if (normEx.length >= 14 && (normSent.includes(normEx) || normEx.includes(normSent))) {
        return card.abstract_skeleton.trim();
      }
    }
    return defactualizeSentenceToSkeleton(sent);
  });

  const uniqueRoles = new Set(roles).size;
  let score = 10;
  score += Math.min(links.length, 4) * 2.2;
  score += Math.min(uniqueRoles, 4) * 1.8;
  if (cadenceType === 'short_thesis_long_chain') score += 2.0;
  if (roles.includes('条件与中介传导句')) score += 2.5;
  if (roles.includes('限度折现与边界收束句') || roles.includes('既有盲区/排他辨析句')) score += 2.0;
  if (anchorCards.length > 0) score += 3.0;

  return {
    sentences,
    sentence_count: sentences.length,
    char_count: totalChars,
    sentence_lengths: lengths,
    cadence_type: cadenceType,
    cadence_label: cadenceLabel,
    role_sequence: roles,
    inter_sentence_links: links,
    paragraph_skeleton: skeletonSentences.join(''),
    quality_score: Math.round(score * 10) / 10,
  };
}

// ---------------------------------------------------------------------------
// 2. 按需触发的机翻弱动词 / 公文咨询腔 → 主流 C 刊强学术谓语词典（Just-in-Time Verb Frames）
// ---------------------------------------------------------------------------

export interface WeakVerbUpgradeSuggestion {
  category: '西式被动翻译腔' | '弱动词+名词化宾语' | '机翻增减直译腔' | '泛化弱因果谓语' | '研报/公文口号腔';
  matched_phrase: string;
  diagnosis: string;
  cssci_strong_frames: string[];
}

interface WeakVerbRule {
  category: WeakVerbUpgradeSuggestion['category'];
  re: RegExp;
  diagnosis: string;
  cssci_strong_frames: string[];
}

const WEAK_VERB_RULES: WeakVerbRule[] = [
  {
    category: '西式被动翻译腔',
    re: /被[^，。！？；\n]{2,22}所(?:塑造|决定|驱动|主导|制约|定义|改变|左右|裹挟)/g,
    diagnosis: '“被……所塑造/决定”属典型英文 by-passive 直译腔，中文核心期刊偏好改为主动施动或“受制于/源于/由……共同形塑”结构。',
    cssci_strong_frames: [
      '受制于 [结构/要素约束] 的刚性掣肘',
      '源于 [核心变量] 与 [制度机制] 的交互塑造',
      '在 [外部压力] 驱动下，[行为体] 主动调整……',
    ],
  },
  {
    category: '弱动词+名词化宾语',
    re: /对[^，。！？；\n]{2,20}进行了[^，。！？；\n]{0,12}(?:调整|部署|限制|重塑|重构|整合|封锁|规制|改革|操作|管控|动员)/g,
    diagnosis: '“对……进行了……的调整/操作”用虚化动词“进行”拖长句子、稀释学术力度，宜把末尾动作直接升格为强及物谓语。',
    cssci_strong_frames: [
      '收紧对 [目标领域] 的出口管制与准入边界',
      '重组 [主管机构/产业链] 的跨部门资源配置架构',
      '重塑 [议题领域] 的制度规则与议价筹码',
    ],
  },
  {
    category: '机翻增减直译腔',
    re: /(?:展现出|呈现出|体现出|暴露出)了?[^，。！？；\n]{2,18}的(?:增加|上升|下降|减弱|强化|恶化|脆弱性|局限性|不确定性)/g,
    diagnosis: '“展现出……的增加/脆弱性”系英文 exhibited an increase/vulnerability in 直译，宜改用凝练动宾或“凸显……承压态势”。',
    cssci_strong_frames: [
      '加剧了 [关键环节] 的供应链脆弱性',
      '削弱了 [行为体] 在 [特定场域] 的战略回旋空间',
      '凸显 [总体目标] 与 [工业承载力] 之间的结构性落差',
    ],
  },
  {
    category: '弱动词+名词化宾语',
    re: /(?:做出|作出)了?[^，。！？；\n]{1,14}的?(?:回应|反应|反制|妥协|选择|努力|尝试)/g,
    diagnosis: '“做出了……的回应/努力”表意宽泛平淡，宜直接点明政策工具属性与战略意图。',
    cssci_strong_frames: [
      '采取 [具体制度/采购工具] 以对冲外部封锁压力',
      '通过 [替代方案/议程切割] 维系核心安全底线',
    ],
  },
  {
    category: '泛化弱因果谓语',
    re: /(?:造成了|带来了|产生了)[^，。！？；\n]{1,16}的?(?:负面影响|严重影响|重大冲击|巨大压力|不利影响|深远影响)/g,
    diagnosis: '“造成了负面影响/重大冲击”只给方向未给机制，C 刊实证论述宜精确写出“挤出/折损/消解/侵蚀”了何种具体能力。',
    cssci_strong_frames: [
      '客观上挤出了 [长周期民用/基础科研] 的预算投入空间',
      '折损了 [行为体/机制] 在区域盟伴中的制度公信力',
      '消解了 [既有威慑/管制工具] 的边际效力',
    ],
  },
  {
    category: '研报/公文口号腔',
    re: /(?:打好组合拳|形成合力|释放[^，。]{0,8}红利|构建闭环|打造闭环|赋能[^，。]{0,10}升级|作为重要抓手)/g,
    diagnosis: '命中券商研报或行政公文口号词，不符合国际关系核心期刊冷峻克制的学术语域。',
    cssci_strong_frames: [
      '依托多边标准互认与定向补贴的政策协同',
      '以 [关键制度机制] 为政策切口与资源支点',
      '拓展 [目标领域] 的制度收益与技术替代空间',
    ],
  },
];

/**
 * 仅在待改文本真实出现机翻弱动词或研报公文腔时按需返回 C 刊强学术谓语升级方案；
 * 若原文本无此类病灶，返回空数组（绝不塞入无关词表污染上下文）。
 */
export function diagnoseWeakVerbFrames(text: string): WeakVerbUpgradeSuggestion[] {
  const out: WeakVerbUpgradeSuggestion[] = [];
  const seenCat = new Set<string>();
  for (const rule of WEAK_VERB_RULES) {
    const re = new RegExp(rule.re.source, 'g');
    const m = re.exec(text);
    if (!m?.[0]) continue;
    const key = `${rule.category}|${m[0]}`;
    if (seenCat.has(key)) continue;
    seenCat.add(key);
    out.push({
      category: rule.category,
      matched_phrase: m[0],
      diagnosis: rule.diagnosis,
      cssci_strong_frames: rule.cssci_strong_frames,
    });
    if (out.length >= 4) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 3. 写前证据效力边界分级（源头防止 AI 拿政策宣示下 10 分既成能力满口断言）
// ---------------------------------------------------------------------------

export interface EvidenceEpistemicTag {
  tier_code: 'policy_intent' | 'empirical_capability' | 'scholarly_mechanism' | 'media_timeline';
  label: string;
  claim_guidance: string;
}

export function classifyEvidenceEpistemicTier(ev: {
  kind?: string | null;
  source_tier?: string | null;
  claim_or_summary?: string | null;
  citation_text?: string | null;
}): EvidenceEpistemicTag {
  const kind = ev.kind ?? '';
  const blob = `${ev.claim_or_summary ?? ''} ${ev.citation_text ?? ''}`;

  if (kind === 'library_quote' || kind === 'library_paraphrase') {
    return {
      tier_code: 'scholarly_mechanism',
      label: '学理对话与机制参照级',
      claim_guidance: '适合支撑概念界定、既有解释脉络梳理与理论机制推演。',
    };
  }
  if (
    kind === 'dataset_or_attachment' ||
    /(?:数据库|统计局|World Bank|SIPRI|UCS|USGS|预算执行|发射次数|进出口额|市场份额|占比\s*\d|\d+(?:\.\d+)?%)/i.test(blob)
  ) {
    return {
      tier_code: 'empirical_capability',
      label: '实然能力与统计数据级',
      claim_guidance: '可支撑产能兑现、预算挤出、份额升降等客观实然结果判断（仍须交代统计时段边界）。',
    };
  }
  if (
    ev.source_tier === 'tier1_official' ||
    /(?:总统令|行政令|白皮书|国家安全战略|学说|法案|公报|决议|规划纲要|Указ|Executive Order)/i.test(blob)
  ) {
    return {
      tier_code: 'policy_intent',
      label: '官方政策宣示与制度意图级',
      claim_guidance: '直接证明官方战略目标、优先序设定与制度部署；切忌仅凭规划文本断言远期产能或自主目标已全面落地。',
    };
  }
  if (ev.source_tier === 'tier3_media') {
    return {
      tier_code: 'media_timeline',
      label: '时效动态与事件旁证级',
      claim_guidance: '用于锚定具体事件节点、项目进展或官员表态，避免单独支撑宏观定性全称判断。',
    };
  }
  return {
    tier_code: 'scholarly_mechanism',
    label: '专业评估与研究实证级',
    claim_guidance: '区分智库/学者评估观点与政府既定决策，按证据覆盖范围克制下结论。',
  };
}
