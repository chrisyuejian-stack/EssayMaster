/**
 * P5.7 阶段三（严格阶段隔离：仅在 Stage ③ 统稿体检 / 半成品接力诊断 与 Stage ④ 收工整理触发，零单段写前上下文污染）：
 *
 * 1. 跨节论证靶点闭合审计（auditMacroArgumentClosure）：
 *    - 竞争性解释“立靶未打”检测（引言/综述/理论立靶，实证/结语零回扣排他）；
 *    - 理论中介步骤“两张皮”架空检测（理论框架宣告机制步骤，实证章节完全缺席）；
 *    - 适用边界与限度失扣检测（前文或论证框架声明边界条件，结语却无任何边界/限度收束）。
 * 2. 目标期刊章节篇幅配比体检（auditSectionProportions）：
 *    - 对照目标刊（或主流非《世经政》C 刊语料基线）核查“引言综述头重脚轻 / 实证躯干单薄 / 结语失衡”。
 * 3. 核心概念全篇漂移与口语泛化追踪（auditConceptDrift）：
 *    - 追踪核心概念在理论立论后中途断层失踪，或在后文退化为口语/公文近义泛化词。
 * 4. 证据效力与论断强度过载扫描（auditEpistemicOverclaims）：
 *    - 识别未经否定限定的终局性/绝对化强论断，核对是否仅靠三级媒体报道支撑或完全缺乏一手引证与条件限定。
 * 5. 多轮改稿版本离线隐式偏好归因（detectMultiRoundImplicitPreferences，仅 Stage ④ consolidate_style_memory 调用）：
 *    - 对比 v1 → 认可定稿 / 亲手改稿的结构性句法变化，自动归因出尚未入库的隐式行文习惯并生成带检测器的候选规则草稿。
 */

import { countAcademicWords } from './draft-checks';
import {
  countChars,
  measureSyntacticAndCausalDensity,
  normalizeForStyle,
  splitParagraphs,
  type DetectorSpec,
} from './style-detectors';

export interface CoherenceSectionSlice {
  section_key: string;
  heading: string;
  section_type: string;
  content_md: string;
  word_count?: number;
}

export interface MacroArgumentSpec {
  competing_explanations?: string[];
  mechanism_steps?: string[];
  scope_conditions?: string | null;
}

export interface CoherenceEvidenceBinding {
  code: string;
  kind: string;
  status: string;
  source_citation: string | null;
  claim_or_summary?: string | null;
  /** 由白名单或信源分类器判定的层级：tier1_official / tier2_scholarly_thinktank / tier3_media / unlisted */
  effective_tier?: string | null;
}

export interface MacroCoherenceAdvisory {
  severity: 'warning' | 'info';
  kind:
    | 'argument_closure'
    | 'section_proportion'
    | 'concept_drift'
    | 'epistemic_overclaim'
    | 'redundancy_and_transition';
  code:
    | 'unclosed_competing_target'
    | 'unlanded_mechanism_step'
    | 'missing_scope_closure_in_conclusion'
    | 'top_heavy_setup_proportion'
    | 'thin_empirical_proportion'
    | 'disproportionate_conclusion_proportion'
    | 'concept_dropoff_after_setup'
    | 'concept_colloquial_drift'
    | 'media_backed_overclaim'
    | 'unsupported_absolute_overclaim'
    | 'cross_section_duplicate_argument'
    | 'within_section_duplicate_argument'
    | 'inter_section_transition_gap'
    | 'inter_paragraph_transition_gap'
    | 'mechanical_paragraph_openers';
  section_key: string | null;
  message: string;
  suggestion: string;
}

export interface JournalSectionShareBaseline {
  source_label: string;
  front_setup_pct: number;
  theory_design_pct: number;
  empirical_pct: number;
  conclusion_pct: number;
}

export interface JournalWordLengthBaseline {
  source_label: string;
  basis_level: 'target_journal' | 'general_corpus';
  sample_papers: number;
  body_excludes_footnotes: true;
  body_words_p25: number;
  body_words_p50: number;
  body_words_p90: number;
  recommended_body_range: [number, number];
  conclusion_words_p50: number;
  conclusion_words_p90: number;
  recommended_conclusion_max: number;
}

export interface ManuscriptRedundancyHit {
  section_a: string;
  heading_a: string;
  paragraph_index_a: number;
  preview_a: string;
  section_b: string;
  heading_b: string;
  paragraph_index_b: number;
  preview_b: string;
  similarity_score: number;
  shared_concepts: string[];
  matched_sentence_preview?: string;
  suggestion: string;
}

export interface ManuscriptTransitionGap {
  kind: 'inter_section_jump' | 'inter_paragraph_jump' | 'mechanical_openers';
  section_key: string;
  heading: string;
  location: string;
  detail: string;
  suggestion: string;
}

export interface LocalPassageCoherenceCheck {
  located_in_section: string | null;
  located_paragraph_index: number | null;
  surrounding_context: {
    preceding_tail: string | null;
    following_head: string | null;
    has_bridge_from_prev: boolean;
    has_bridge_to_next: boolean;
    transition_advisory: string | null;
  };
  manuscript_redundancies: {
    section_key: string;
    heading: string;
    paragraph_index: number;
    preview: string;
    matched_sentence: string | null;
    similarity_score: number;
    shared_concepts: string[];
    warning: string;
  }[];
}

export interface MacroCoherenceReport {
  argument_closure: {
    competing_targets_checked: string[];
    unclosed_competing_targets: string[];
    mechanism_steps_checked: string[];
    unlanded_mechanism_steps: string[];
    scope_closed_in_tail: boolean;
  };
  section_proportions: {
    evaluated: boolean;
    baseline_source: string | null;
    actual_shares_pct: {
      front_setup: number;
      theory_design: number;
      empirical: number;
      conclusion: number;
    };
  };
  concept_drift: {
    dropoff_concepts: { concept: string; setup_hits: number; setup_sections: string[] }[];
    colloquial_drifts: {
      scholarly_concept: string;
      drifted_to: string;
      section_key: string;
      heading: string;
    }[];
  };
  epistemic_overclaims: {
    section_key: string;
    heading: string;
    sentence_preview: string;
    overclaim_phrase: string;
    cited_codes: string[];
    reason: 'media_only' | 'uncited_and_unbounded';
  }[];
  redundancies?: ManuscriptRedundancyHit[];
  transition_gaps?: ManuscriptTransitionGap[];
  advisories: MacroCoherenceAdvisory[];
}

const SETUP_SECTION_TYPES = new Set(['introduction', 'literature_review', 'theory_framework']);
const EMPIRICAL_SECTION_TYPES = new Set(['case_tracing', 'quantitative_discussion']);
const CLOSURE_SECTION_TYPES = new Set(['research_design', 'case_tracing', 'quantitative_discussion', 'conclusion']);

function countSub(haystack: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    n++;
    idx += needle.length;
  }
  return n;
}

function extractMatchAnchorTokens(label: string): string[] {
  const cleaned = label
    .replace(/[“”"「」『』（）()【】[\]]/g, ' ')
    .replace(/(?:假说|视角|解释|理论|路径|模型|机制|框架|观点|论)$/g, '')
    .trim();
  const tokens: string[] = [];
  if (cleaned.length >= 2 && cleaned.length <= 10) tokens.push(cleaned);
  const hanChunks = cleaned.match(/[\u4e00-\u9fff]{2,12}/g) ?? [];
  for (const chunk of hanChunks) {
    if (chunk.length >= 2 && chunk.length <= 6) {
      tokens.push(chunk);
    } else if (chunk.length > 6) {
      tokens.push(chunk.slice(0, 4), chunk.slice(-4));
    }
  }
  const stop = new Set(['既有研究', '传统解释', '单一因素', '外部因素', '国内因素', '核心机制', '传导机制']);
  return [...new Set(tokens.filter((t) => t.length >= 2 && !stop.has(t)))];
}

// ---------------------------------------------------------------------------
// 1. 跨节论证靶点闭合审计
// ---------------------------------------------------------------------------

export function auditMacroArgumentClosure(
  sections: CoherenceSectionSlice[],
  spec: MacroArgumentSpec = {},
): {
  summary: MacroCoherenceReport['argument_closure'];
  advisories: MacroCoherenceAdvisory[];
} {
  const advisories: MacroCoherenceAdvisory[] = [];
  const nonEmpty = sections.filter((s) => s.content_md.trim().length > 0);
  if (nonEmpty.length < 2) {
    return {
      summary: {
        competing_targets_checked: [],
        unclosed_competing_targets: [],
        mechanism_steps_checked: [],
        unlanded_mechanism_steps: [],
        scope_closed_in_tail: true,
      },
      advisories,
    };
  }

  let setupSecs = nonEmpty.filter((s) => SETUP_SECTION_TYPES.has(s.section_type));
  let verifyAndCloseSecs = nonEmpty.filter((s) => CLOSURE_SECTION_TYPES.has(s.section_type));
  if (setupSecs.length === 0 || verifyAndCloseSecs.length === 0) {
    const mid = Math.max(1, Math.floor(nonEmpty.length / 2));
    setupSecs = nonEmpty.slice(0, mid);
    verifyAndCloseSecs = nonEmpty.slice(mid);
  }

  const setupText = setupSecs.map((s) => s.content_md).join('\n');
  const verifyCloseText = verifyAndCloseSecs.map((s) => s.content_md).join('\n');
  const empiricalSecs = nonEmpty.filter((s) => EMPIRICAL_SECTION_TYPES.has(s.section_type));
  const empiricalText = empiricalSecs.map((s) => s.content_md).join('\n');

  // 1a. 竞争性解释“立靶未打”检测
  const competingCandidates: string[] = [...(spec.competing_explanations ?? [])];
  for (const m of setupText.matchAll(/(?:相较于|不同于|有别于|既有研究多从|传统的?|单一的?)?[“「]?([\u4e00-\u9fff]{2,10}(?:决定论|霸权论|衰退论|依附论|均势论|威慑论|扩散论|制度论|惰性论|假说))[”」]?/g)) {
    if (m[1]) competingCandidates.push(m[1]);
  }
  const uniqCompeting = [...new Set(competingCandidates.map((c) => c.trim()).filter((c) => c.length >= 3 && c.length <= 28))].slice(0, 8);
  const unclosedCompeting: string[] = [];

  if (countChars(verifyCloseText) >= 40) {
    for (const target of uniqCompeting) {
      const anchors = extractMatchAnchorTokens(target);
      if (anchors.length === 0) continue;
      const hitInClosure = anchors.some((tok) => verifyCloseText.includes(tok));
      if (!hitInClosure) {
        unclosedCompeting.push(target);
      }
    }
  }

  if (unclosedCompeting.length > 0) {
    advisories.push({
      severity: 'warning',
      kind: 'argument_closure',
      code: 'unclosed_competing_target',
      section_key: empiricalSecs[0]?.section_key ?? verifyAndCloseSecs[0]?.section_key ?? null,
      message: `跨节竞争性解释“立靶未打”：前文或论证框架点名了竞争性解释${unclosedCompeting.map((c) => `「${c}」`).join('、')}，但在后续实证与结语章节中未见经验回扣或排他证伪。`,
      suggestion: '在案例过程追踪或实证检验节增设专门排他句（说明该竞争性解释为何无法解释同一时段内的异质性结果），或在结语回扣理论对话。',
    });
  }

  // 1b. 理论机制“两张皮”架空检测
  const mechCandidates: string[] = [...(spec.mechanism_steps ?? [])];
  const theoryText = nonEmpty
    .filter((s) => s.section_type === 'theory_framework')
    .map((s) => s.content_md)
    .join('\n');
  for (const m of theoryText.matchAll(/(?:经由|依托|通过)[“「]?([\u4e00-\u9fff]{3,10})(?:的)?(?:中介|筛选|传导|过滤|挤出|锁定)[”」]?/g)) {
    if (m[1]) mechCandidates.push(m[1]);
  }
  const uniqMech = [...new Set(mechCandidates.map((c) => c.trim()).filter((c) => c.length >= 3 && c.length <= 28))].slice(0, 8);
  const unlandedMech: string[] = [];

  if (empiricalSecs.length > 0 && countChars(empiricalText) >= 40) {
    for (const step of uniqMech) {
      const anchors = extractMatchAnchorTokens(step);
      if (anchors.length === 0) continue;
      const landed = anchors.some((tok) => empiricalText.includes(tok));
      if (!landed) {
        unlandedMech.push(step);
      }
    }
  }

  if (unlandedMech.length > 0) {
    advisories.push({
      severity: 'warning',
      kind: 'argument_closure',
      code: 'unlanded_mechanism_step',
      section_key: empiricalSecs[0]?.section_key ?? null,
      message: `理论框架与实证章节“两张皮”风险：核心中介机制环节${unlandedMech.map((m) => `「${m}」`).join('、')}在实证检验章节中未见原词或核心词根落地。`,
      suggestion: '在每个实证子节首尾显式嵌入理论框架界定的中介机制词汇，用过程证据咬合 X → M → Y 的传导链条。',
    });
  }

  // 1c. 适用边界与限度收束检查
  const hasExplicitScope =
    Boolean(spec.scope_conditions && spec.scope_conditions.trim().length >= 8) ||
    /(?:适用边界|生效前提|解释边界|战略限度)/.test(setupText);
  const conclusionSec = nonEmpty.find((s) => s.section_type === 'conclusion') ?? null;
  let scopeClosedInTail = true;
  if (hasExplicitScope && conclusionSec && countChars(conclusionSec.content_md) >= 40) {
    const BOUNDARY_ECHO_RE = /(?:受制于|受限于|限度|边界|前提|条件|尚不足以|唯有|一旦|瓶颈|掣肘|未变|制约)/;
    scopeClosedInTail = BOUNDARY_ECHO_RE.test(conclusionSec.content_md);
    if (!scopeClosedInTail) {
      advisories.push({
        severity: 'info',
        kind: 'argument_closure',
        code: 'missing_scope_closure_in_conclusion',
        section_key: conclusionSec.section_key,
        message: `结语章节「${conclusionSec.heading}」尚未回扣前文/论证框架设定的适用边界或现实限度，收尾偏单向度肯定。`,
        suggestion: '按 C 刊结语弧线补入“理论适用前提 / 结构性承载力限度”限定句，增强学术分寸感。',
      });
    }
  }

  return {
    summary: {
      competing_targets_checked: uniqCompeting,
      unclosed_competing_targets: unclosedCompeting,
      mechanism_steps_checked: uniqMech,
      unlanded_mechanism_steps: unlandedMech,
      scope_closed_in_tail: scopeClosedInTail,
    },
    advisories,
  };
}

// ---------------------------------------------------------------------------
// 2. 目标期刊章节篇幅配比体检
// ---------------------------------------------------------------------------

const DEFAULT_CSSCI_SECTION_SHARES: JournalSectionShareBaseline = {
  source_label: '国内国关主流 CSSCI 核心期刊常模配比',
  front_setup_pct: 20,
  theory_design_pct: 24,
  empirical_pct: 44,
  conclusion_pct: 12,
};

export function auditSectionProportions(
  sections: CoherenceSectionSlice[],
  baseline?: JournalSectionShareBaseline | null,
): {
  summary: MacroCoherenceReport['section_proportions'];
  advisories: MacroCoherenceAdvisory[];
} {
  const advisories: MacroCoherenceAdvisory[] = [];
  const withWords = sections
    .map((s) => ({
      ...s,
      words: s.word_count ?? countAcademicWords(s.content_md),
    }))
    .filter((s) => s.words > 0);

  const total = withWords.reduce((acc, s) => acc + s.words, 0);
  if (withWords.length < 3 || total < 1500) {
    return {
      summary: {
        evaluated: false,
        baseline_source: null,
        actual_shares_pct: { front_setup: 0, theory_design: 0, empirical: 0, conclusion: 0 },
      },
      advisories,
    };
  }

  const ref = baseline ?? DEFAULT_CSSCI_SECTION_SHARES;
  let frontWords = 0;
  let theoryWords = 0;
  let empiricalWords = 0;
  let conclusionWords = 0;
  let hasEmpiricalSec = false;
  let hasConclusionSec = false;

  for (const s of withWords) {
    if (s.section_type === 'introduction' || s.section_type === 'literature_review') {
      frontWords += s.words;
    } else if (s.section_type === 'theory_framework' || s.section_type === 'research_design') {
      theoryWords += s.words;
    } else if (EMPIRICAL_SECTION_TYPES.has(s.section_type)) {
      empiricalWords += s.words;
      hasEmpiricalSec = true;
    } else if (s.section_type === 'conclusion') {
      conclusionWords += s.words;
      hasConclusionSec = true;
    } else {
      empiricalWords += s.words;
    }
  }

  const pct = (n: number) => Math.round((n / total) * 100);
  const actual = {
    front_setup: pct(frontWords),
    theory_design: pct(theoryWords),
    empirical: pct(empiricalWords),
    conclusion: pct(conclusionWords),
  };

  const frontCap = Math.max(36, Math.min(46, ref.front_setup_pct + 13));
  if (actual.front_setup > frontCap) {
    const frontSec = withWords.find((s) => s.section_type === 'literature_review' || s.section_type === 'introduction');
    advisories.push({
      severity: 'warning',
      kind: 'section_proportion',
      code: 'top_heavy_setup_proportion',
      section_key: frontSec?.section_key ?? null,
      message: `全稿结构“头重脚轻”：引言与文献综述合计占全篇 ${actual.front_setup}%（${ref.source_label}约 ${ref.front_setup_pct}%，警戒上限 ${frontCap}%）。`,
      suggestion: '压缩泛泛背景叙事与教科书式文献罗列，尽快切入核心理论机制与经验证据。',
    });
  }

  const empFloor = Math.min(30, Math.max(22, ref.empirical_pct - 14));
  if (hasEmpiricalSec && actual.empirical < empFloor) {
    const empSec = withWords.find((s) => EMPIRICAL_SECTION_TYPES.has(s.section_type));
    advisories.push({
      severity: 'warning',
      kind: 'section_proportion',
      code: 'thin_empirical_proportion',
      section_key: empSec?.section_key ?? null,
      message: `实证躯干篇幅偏薄：经验追踪/实证讨论仅占全篇 ${actual.empirical}%（${ref.source_label}约 ${ref.empirical_pct}%，建议不低于 ${empFloor}%）。`,
      suggestion: '充实关键案例的一手制度文件、预算数据与反事实排他过程追踪。',
    });
  }

  const concCap = Math.max(18, Math.min(25, ref.conclusion_pct + 8));
  if (hasConclusionSec && actual.conclusion > concCap) {
    const concSec = withWords.find((s) => s.section_type === 'conclusion');
    advisories.push({
      severity: 'info',
      kind: 'section_proportion',
      code: 'disproportionate_conclusion_proportion',
      section_key: concSec?.section_key ?? null,
      message: `结语章节占全篇 ${actual.conclusion}%（${ref.source_label}约 ${ref.conclusion_pct}%），篇幅偏重，注意排查是否将应放在正文的新经验证据留到了结语。`,
      suggestion: '结语聚焦核心命题回扣、理论边界与战略启示，将展开性实证材料前移至案例节。',
    });
  } else if (hasConclusionSec && total >= 5000 && actual.conclusion < 4) {
    const concSec = withWords.find((s) => s.section_type === 'conclusion');
    advisories.push({
      severity: 'info',
      kind: 'section_proportion',
      code: 'disproportionate_conclusion_proportion',
      section_key: concSec?.section_key ?? null,
      message: `结语章节仅占全篇 ${actual.conclusion}%（不足 4%），收束偏仓促。`,
      suggestion: '适当补足中层理论外推边界与现实政策/战略意涵。',
    });
  }

  return {
    summary: {
      evaluated: true,
      baseline_source: ref.source_label,
      actual_shares_pct: actual,
    },
    advisories,
  };
}

// ---------------------------------------------------------------------------
// 3. 核心概念全篇漂移与口语/公文近义泛化追踪
// ---------------------------------------------------------------------------

interface ConceptDriftRule {
  scholarly: readonly string[];
  colloquial_substitutes: RegExp;
}

const CONCEPT_DRIFT_LEXICON: readonly ConceptDriftRule[] = [
  {
    scholarly: ['能力分化', '非均衡分化', '结构性分化', '二元分化', '不对称演化'],
    colloquial_substitutes: /(?:发展不平衡|差距越拉越大|参差不齐|好坏参半|有的快有的慢|两极差距)/,
  },
  {
    scholarly: ['战略自主', '去风险', '制度对冲'],
    colloquial_substitutes: /(?:自己单干|独立单干|自己动手|摆脱别人控制|完全靠自己)/,
  },
  {
    scholarly: ['资源挤出', '预算挤出', '优先配置', '财政筛选'],
    colloquial_substitutes: /(?:钱不够花|钱不够用|顾此失彼|拆东墙补西墙|捉襟见肘)/,
  },
  {
    scholarly: ['制度锁定', '议程切割', '规则主导', '制度制衡'],
    colloquial_substitutes: /(?:定规矩|改规矩|制度大变样|规则变来变去)/,
  },
  {
    scholarly: ['武器化相互依赖', '不对称相互依赖', '网络节点权力'],
    colloquial_substitutes: /(?:互相卡脖子|经济绑架|谁也离不开谁)/,
  },
  {
    scholarly: ['安全困境', '威慑稳定'],
    colloquial_substitutes: /(?:冤冤相报|恶性死循环)/,
  },
];

export function auditConceptDrift(
  sections: CoherenceSectionSlice[],
  seedConcepts: string[] = [],
): {
  summary: MacroCoherenceReport['concept_drift'];
  advisories: MacroCoherenceAdvisory[];
} {
  const advisories: MacroCoherenceAdvisory[] = [];
  const nonEmpty = sections.filter((s) => s.content_md.trim().length > 0);
  if (nonEmpty.length < 3) {
    return { summary: { dropoff_concepts: [], colloquial_drifts: [] }, advisories };
  }

  let setupSecs = nonEmpty.filter((s) => SETUP_SECTION_TYPES.has(s.section_type));
  let laterSecs = nonEmpty.filter((s) => !SETUP_SECTION_TYPES.has(s.section_type));
  if (setupSecs.length === 0 || laterSecs.length === 0) {
    const mid = Math.max(1, Math.floor(nonEmpty.length / 2));
    setupSecs = nonEmpty.slice(0, mid);
    laterSecs = nonEmpty.slice(mid);
  }

  const setupJoined = setupSecs.map((s) => s.content_md).join('\n');
  const laterJoined = laterSecs.map((s) => s.content_md).join('\n');

  // 3a. 核心概念立论后中途断层失踪检测
  const quotedInSetup: string[] = [];
  for (const m of setupJoined.matchAll(/“([\u4e00-\u9fff]{3,10})”/g)) {
    if (m[1]) quotedInSetup.push(m[1]);
  }
  const candidatePool = [
    ...new Set(
      [...seedConcepts, ...quotedInSetup]
        .map((c) => c.trim())
        .filter((c) => c.length >= 3 && c.length <= 14 && !/[，。；、\s]/.test(c)),
    ),
  ].slice(0, 18);

  const dropoffs: MacroCoherenceReport['concept_drift']['dropoff_concepts'] = [];
  if (countChars(laterJoined) >= 150) {
    for (const concept of candidatePool) {
      let setupHits = 0;
      const hitKeys: string[] = [];
      for (const s of setupSecs) {
        const c = countSub(s.content_md, concept);
        if (c > 0) {
          setupHits += c;
          hitKeys.push(s.section_key);
        }
      }
      if (setupHits >= 2 && countSub(laterJoined, concept) === 0) {
        dropoffs.push({ concept, setup_hits: setupHits, setup_sections: hitKeys });
      }
    }
  }

  if (dropoffs.length > 0) {
    advisories.push({
      severity: 'warning',
      kind: 'concept_drift',
      code: 'concept_dropoff_after_setup',
      section_key: laterSecs[0]?.section_key ?? null,
      message: `核心概念中途断层：${dropoffs.map((d) => `「${d.concept}」（前文出现 ${d.setup_hits} 次）`).join('、')}在后续实证与结语章节中完全消失。`,
      suggestion: '核查后文是否无意改换了概念称谓，在实证分析与结语中持续使用前文界定的核心学术概念统摄经验材料。',
    });
  }

  // 3b. 学术概念向口语/俗白近义词漂移检测
  const colloquialDrifts: MacroCoherenceReport['concept_drift']['colloquial_drifts'] = [];
  for (const rule of CONCEPT_DRIFT_LEXICON) {
    const activeScholarly = rule.scholarly.find((term) => setupJoined.includes(term));
    if (!activeScholarly) continue;
    for (const sec of laterSecs) {
      const hasAnyScholarly = rule.scholarly.some((term) => sec.content_md.includes(term));
      if (hasAnyScholarly) continue;
      const m = rule.colloquial_substitutes.exec(sec.content_md);
      if (m?.[0]) {
        colloquialDrifts.push({
          scholarly_concept: activeScholarly,
          drifted_to: m[0],
          section_key: sec.section_key,
          heading: sec.heading,
        });
        advisories.push({
          severity: 'warning',
          kind: 'concept_drift',
          code: 'concept_colloquial_drift',
          section_key: sec.section_key,
          message: `章节「${sec.heading}」出现概念泛化漂移：前文已界定学术概念「${activeScholarly}」，本节却未使用该概念而改用俗白近义表达「${m[0]}」。`,
          suggestion: `将「${m[0]}」收束回前文界定的核心学术概念「${activeScholarly}」，保持全篇术语统摄力。`,
        });
      }
    }
  }

  return {
    summary: {
      dropoff_concepts: dropoffs,
      colloquial_drifts: colloquialDrifts,
    },
    advisories,
  };
}

// ---------------------------------------------------------------------------
// 4. 证据效力与论断强度过载扫描（Claim-Evidence Epistemic Overclaim Audit）
// ---------------------------------------------------------------------------

const OVERCLAIM_TRIGGER_RE =
  /(?:彻底(?:扭转|打破|瓦解|解决|摆脱|消除|重塑|终结|摧毁)|全面(?:实现|建成|取代|瓦解|崩溃|掌控|重塑)|完全(?:摆脱|消除|掌控|重塑|失效|瓦解)|根本上(?:扭转|解决|重塑|改变|打破)|已成定局|毫无悬念|不可逆转地|唯一(?:动因|原因|决定因素|解释)|必然导致|足以证明|真实意图在于彻底)/;

const NEGATED_OR_HEDGED_GUARD_RE =
  /(?:并未|未能|未曾|难以|无法|不能|尚未|远未|绝非|并非|不足以|未必|不可能|很难|怎能|岂能)[^，。！？；]{0,10}(?:彻底|全面|完全|根本上|唯一|必然|足以证明)|尚不足以证明|并非唯一/;

const PRIMARY_DESIGNATOR_HINT_RE =
  /(?:法案|总统令|行政令|决议|白皮书|公报|预算|统计|年鉴|条款|第\s*\d+\s*(?:号|条)|《[^》]{2,36}》)/;

const MEDIA_CITATION_HINT_RE =
  /(?:新华网|人民网|环球网|参考消息|路透社|彭博|纽约时报|华盛顿邮报|金融时报|卫报|塔斯社|俄新社|卫星通讯社|Reuters|Bloomberg|New York Times|Washington Post|Financial Times|TASS|Sputnik|BBC|CNN)/i;

function splitAuditSentences(md: string): string[] {
  return md
    .replace(/\r\n/g, '\n')
    .split(/(?<=[。！？!?])\s*|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12 && !s.startsWith('#'));
}

export function auditEpistemicOverclaims(
  sections: CoherenceSectionSlice[],
  evidenceByCode?: Map<string, CoherenceEvidenceBinding>,
): {
  items: MacroCoherenceReport['epistemic_overclaims'];
  advisories: MacroCoherenceAdvisory[];
} {
  const items: MacroCoherenceReport['epistemic_overclaims'] = [];
  const advisories: MacroCoherenceAdvisory[] = [];

  for (const sec of sections) {
    if (!sec.content_md.trim()) continue;
    const sentences = splitAuditSentences(sec.content_md);

    for (const sent of sentences) {
      if (NEGATED_OR_HEDGED_GUARD_RE.test(sent)) continue;
      const m = OVERCLAIM_TRIGGER_RE.exec(sent);
      if (!m?.[0]) continue;
      const phrase = m[0];

      const citedCodes: string[] = [];
      for (const bm of sent.matchAll(/\[\[([^\]]+)\]\]/g)) {
        for (const cm of bm[1]!.matchAll(/\bE(\d+)\b/gi)) {
          const code = `E${Number(cm[1])}`;
          if (!citedCodes.includes(code)) citedCodes.push(code);
        }
      }

      if (citedCodes.length > 0 && evidenceByCode) {
        const resolved = citedCodes.map((c) => evidenceByCode.get(c)).filter(Boolean) as CoherenceEvidenceBinding[];
        const allMedia =
          resolved.length > 0 &&
          resolved.every(
            (ev) =>
              ev.effective_tier === 'tier3_media' ||
              MEDIA_CITATION_HINT_RE.test(`${ev.source_citation ?? ''} ${ev.claim_or_summary ?? ''}`),
          );
        if (allMedia) {
          const preview = sent.length > 68 ? `${sent.slice(0, 68)}…` : sent;
          items.push({
            section_key: sec.section_key,
            heading: sec.heading,
            sentence_preview: preview,
            overclaim_phrase: phrase,
            cited_codes: citedCodes,
            reason: 'media_only',
          });
          advisories.push({
            severity: 'warning',
            kind: 'epistemic_overclaim',
            code: 'media_backed_overclaim',
            section_key: sec.section_key,
            message: `章节「${sec.heading}」证据效力过载：仅凭三级媒体信源 [[${citedCodes.join(', ')}]] 支撑终局性/绝对化论断「${phrase}」（句：「${preview}」）。`,
            suggestion: '补入一级官方公报/预算统计或二级学术文献支撑，或将论断收敛为与媒体证据效力相匹配的阶段性/局部性表述。',
          });
        }
      } else if (
        citedCodes.length === 0 &&
        sec.section_type !== 'conclusion' &&
        !PRIMARY_DESIGNATOR_HINT_RE.test(sent)
      ) {
        const preview = sent.length > 68 ? `${sent.slice(0, 68)}…` : sent;
        items.push({
          section_key: sec.section_key,
          heading: sec.heading,
          sentence_preview: preview,
          overclaim_phrase: phrase,
          cited_codes: [],
          reason: 'uncited_and_unbounded',
        });
        advisories.push({
          severity: 'warning',
          kind: 'epistemic_overclaim',
          code: 'unsupported_absolute_overclaim',
          section_key: sec.section_key,
          message: `章节「${sec.heading}」出现无引证支撑的绝对化强论断「${phrase}」（句：「${preview}」）。`,
          suggestion: '挂载经核验的一手证据编号 [[E..]]，或补明生效条件与适用范围限定，避免武断满话。',
        });
      }
      if (items.length >= 12) break;
    }
    if (items.length >= 12) break;
  }

  return { items, advisories };
}

// ---------------------------------------------------------------------------
// 4b. 全篇跨节/跨段重复论述与章节/段落自然逻辑衔接体检（覆盖整篇统稿、分节落稿与单段/单句局部改写）
// ---------------------------------------------------------------------------

const COHERENCE_PIVOT_OPENER_RE =
  /^(?:然而|但|不过|与此同时|在此基础上|与上述|相较而言|进一步|从|就|在|围绕|针对|伴随|随着|尽管|虽然|固然|受制于|依托|除|这一|上述|由此|因此|可见|正是|对此|面对|鉴于|反观|至于|此后|随后|其间|相应地|换言之|总的来看|总体而言)/;

const COHERENCE_MECH_ENUM_RE =
  /^(?:第一[，,、]|第二[，,、]|第三[，,、]|第四[，,、]|首先[，,、]|其次[，,、]|再次[，,、]|最后[，,、]|其一[，,、]|其二[，,、]|一是|二是|三是)/;

function coherenceTrigrams(text: string): Set<string> {
  const clean = text.replace(/\[\[[^\]]*\]\]/g, '').replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '');
  const set = new Set<string>();
  for (let i = 0; i + 3 <= clean.length; i++) {
    set.add(clean.slice(i, i + 3));
  }
  return set;
}

function coherenceContentBigrams(text: string): Set<string> {
  const clean = text.replace(/\[\[[^\]]*\]\]/g, '').replace(/[^\u4e00-\u9fff]/g, '');
  const stop = new Set([
    '的是', '是在', '这一', '一种', '一个', '以及', '及其', '可以', '能够',
    '通过', '对于', '关于', '成为', '具有', '进行', '实现', '推动', '提供',
  ]);
  const set = new Set<string>();
  for (let i = 0; i + 2 <= clean.length; i++) {
    const bg = clean.slice(i, i + 2);
    if (!stop.has(bg)) set.add(bg);
  }
  return set;
}

function trigramJaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (large.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function trigramContainment(smallCandidate: Set<string>, target: Set<string>): number {
  if (smallCandidate.size === 0 || target.size === 0) return 0;
  let inter = 0;
  for (const x of smallCandidate) if (target.has(x)) inter++;
  return inter / smallCandidate.size;
}

function extractProseParagraphs(md: string): string[] {
  const lines = md
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((raw) => {
      const t = raw.trim();
      if (!t) return true;
      if (/^#{1,6}\s+/.test(t)) return false;
      if (/^\|/.test(t)) return false;
      if (/^(?:表|图)\s*\d+[\s　:：]/.test(t)) return false;
      if (/^资料来源[\s　:：]/.test(t)) return false;
      return true;
    })
    .join('\n');
  return splitParagraphs(normalizeForStyle(lines)).filter((p) => countChars(p) >= 24);
}

function countSharedBigrams(a: Set<string>, b: Set<string>, cap = 3): number {
  let shared = 0;
  for (const bg of a) {
    if (b.has(bg)) {
      shared++;
      if (shared >= cap) break;
    }
  }
  return shared;
}

function maxSentenceLevelOverlap(textA: string, textB: string): { score: number; sentence: string | null } {
  const sentsA = splitAuditSentences(textA).filter((s) => countChars(s) >= 24);
  const sentsB = splitAuditSentences(textB).filter((s) => countChars(s) >= 24);
  if (sentsA.length === 0 || sentsB.length === 0) return { score: 0, sentence: null };
  const trisB = sentsB.map((s) => coherenceTrigrams(s));
  let best = 0;
  let bestSent: string | null = null;
  for (const sa of sentsA) {
    const triA = coherenceTrigrams(sa);
    if (triA.size < 10) continue;
    for (const tb of trisB) {
      const sim = Math.max(trigramJaccard(triA, tb), Math.min(trigramContainment(triA, tb), trigramContainment(tb, triA)));
      if (sim > best) {
        best = sim;
        bestSent = sa;
      }
    }
  }
  return { score: Math.round(best * 100) / 100, sentence: bestSent };
}

export function auditManuscriptRedundancyAndTransitions(
  sections: CoherenceSectionSlice[],
  coreConcepts: string[] = [],
): {
  redundancies: ManuscriptRedundancyHit[];
  transition_gaps: ManuscriptTransitionGap[];
  advisories: MacroCoherenceAdvisory[];
} {
  const nonEmpty = sections.filter((s) => s.content_md.trim().length > 0);
  const validConcepts = [...new Set(coreConcepts.map((c) => c.trim()).filter((c) => c.length >= 3))];
  const allParas: {
    section_key: string;
    heading: string;
    para_idx: number;
    text: string;
    trigrams: Set<string>;
    concepts: string[];
  }[] = [];
  const transitionGaps: ManuscriptTransitionGap[] = [];

  let prevSectionTail: { section_key: string; heading: string; lastPara: string; bigrams: Set<string> } | null = null;

  for (const sec of nonEmpty) {
    const paras = extractProseParagraphs(sec.content_md);
    if (paras.length === 0) continue;

    // 1. 跨章节尾首逻辑衔接检查（上一节末段 + 本节标题 -> 本节首段）
    const firstPara = paras[0]!;
    if (prevSectionTail && countChars(firstPara) >= 34 && countChars(prevSectionTail.lastPara) >= 34) {
      const firstBg = coherenceContentBigrams(firstPara);
      const headingBg = coherenceContentBigrams(`${prevSectionTail.heading} ${sec.heading}`);
      const sharedWithPrevTail = countSharedBigrams(firstBg, prevSectionTail.bigrams, 2);
      const sharedWithHeading = countSharedBigrams(firstBg, headingBg, 2);
      if (sharedWithPrevTail === 0 && sharedWithHeading === 0 && !COHERENCE_PIVOT_OPENER_RE.test(firstPara)) {
        transitionGaps.push({
          kind: 'inter_section_jump',
          section_key: sec.section_key,
          heading: sec.heading,
          location: `跨章衔接（${prevSectionTail.section_key} 末段 → ${sec.section_key} 首段）`,
          detail: `章节「${sec.heading}」开篇与上一节「${prevSectionTail.heading}」收尾缺乏核心概念回指或过渡逻辑钩子（首句：「${firstPara.slice(0, 34)}…」）`,
          suggestion: '在上一节末句埋设未决约束/传导后果，或在本节首句以条件/范围从句自然承接上节结论再切入本节命题。',
        });
      }
    }

    // 2. 节内相邻自然段逻辑衔接与机械段首检查
    let consecutiveEnum = 0;
    for (let pIdx = 0; pIdx < paras.length; pIdx++) {
      const pText = paras[pIdx]!;
      if (countChars(pText) >= 38) {
        allParas.push({
          section_key: sec.section_key,
          heading: sec.heading,
          para_idx: pIdx + 1,
          text: pText,
          trigrams: coherenceTrigrams(pText),
          concepts: validConcepts.filter((c) => pText.includes(c)),
        });
      }

      if (COHERENCE_MECH_ENUM_RE.test(pText)) {
        consecutiveEnum++;
        if (consecutiveEnum >= 2) {
          transitionGaps.push({
            kind: 'mechanical_openers',
            section_key: sec.section_key,
            heading: sec.heading,
            location: `第 ${pIdx}–${pIdx + 1} 段`,
            detail: `相邻自然段连续以序号或“首先/其次”机械起首（「${pText.slice(0, 26)}…」）`,
            suggestion: '改用上一段揭示的未决张力回指或阶段性实质机制命题直接起段，保持段落间自然逻辑流。',
          });
        }
      } else {
        consecutiveEnum = 0;
      }

      if (pIdx > 0) {
        const prevP = paras[pIdx - 1]!;
        if (countChars(prevP) >= 38 && countChars(pText) >= 38) {
          const shared = countSharedBigrams(coherenceContentBigrams(pText), coherenceContentBigrams(prevP), 2);
          if (shared === 0 && !COHERENCE_PIVOT_OPENER_RE.test(pText)) {
            transitionGaps.push({
              kind: 'inter_paragraph_jump',
              section_key: sec.section_key,
              heading: sec.heading,
              location: `第 ${pIdx} 段 → 第 ${pIdx + 1} 段`,
              detail: `相邻自然段零核心词回指且无递进/转折衔接逻辑（后段起首：「${pText.slice(0, 30)}…」）`,
              suggestion: '在前段末句点明因果推论，或在后段首句补入承上启下的实质问题/条件锚点。',
            });
          }
        }
      }
    }

    const lastPara = paras[paras.length - 1]!;
    prevSectionTail = {
      section_key: sec.section_key,
      heading: sec.heading,
      lastPara,
      bigrams: coherenceContentBigrams(lastPara),
    };
  }

  // 3. 全篇跨章节与节内非相邻段落/语句重复论述扫描
  const MAX_PARAS = 160;
  const parasToCompare =
    allParas.length <= MAX_PARAS
      ? allParas
      : [...allParas].sort((a, b) => countChars(b.text) - countChars(a.text)).slice(0, MAX_PARAS);

  const redundancies: ManuscriptRedundancyHit[] = [];
  for (let i = 0; i < parasToCompare.length; i++) {
    for (let j = i + 1; j < parasToCompare.length; j++) {
      const A = parasToCompare[i]!;
      const B = parasToCompare[j]!;
      if (A.section_key === B.section_key && Math.abs(A.para_idx - B.para_idx) < 1) continue;

      const triSim = trigramJaccard(A.trigrams, B.trigrams);
      const setBConcepts = new Set(B.concepts);
      const sharedConcepts = A.concepts.filter((c) => setBConcepts.has(c));
      const conceptRatio =
        A.concepts.length && B.concepts.length ? sharedConcepts.length / Math.min(A.concepts.length, B.concepts.length) : 0;
      const sentOverlap = triSim >= 0.08 ? maxSentenceLevelOverlap(A.text, B.text) : { score: 0, sentence: null };
      const combined = Math.round(Math.max(triSim * 0.72 + conceptRatio * 0.28, sentOverlap.score * 0.85) * 100) / 100;

      if (
        triSim >= 0.23 ||
        (triSim >= 0.15 && sharedConcepts.length >= 3 && combined >= 0.31) ||
        sentOverlap.score >= 0.48
      ) {
        const previewA = A.text.length > 82 ? `${A.text.slice(0, 82)}…` : A.text;
        const previewB = B.text.length > 82 ? `${B.text.slice(0, 82)}…` : B.text;
        redundancies.push({
          section_a: A.section_key,
          heading_a: A.heading,
          paragraph_index_a: A.para_idx,
          preview_a: previewA,
          section_b: B.section_key,
          heading_b: B.heading,
          paragraph_index_b: B.para_idx,
          preview_b: previewB,
          similarity_score: combined,
          shared_concepts: sharedConcepts.slice(0, 6),
          ...(sentOverlap.sentence ? { matched_sentence_preview: sentOverlap.sentence.slice(0, 72) } : {}),
          suggestion:
            A.section_key === B.section_key
              ? '同节前后段出现重复论述：建议合并重复背景或机制重述，前段立论、后段直接推进新证据与深层推论。'
              : '跨章节重复论述：各章须严守职责分工——前章已交代的历史背景、政策界定或案例事实，后章仅以半句回指并直接展开本章新增机制与限度分析。',
        });
      }
    }
  }
  redundancies.sort((a, b) => b.similarity_score - a.similarity_score);
  const topRedundancies = redundancies.slice(0, 10);
  const topTransitions = transitionGaps.slice(0, 10);

  const advisories: MacroCoherenceAdvisory[] = [];
  for (const r of topRedundancies.slice(0, 6)) {
    const isCross = r.section_a !== r.section_b;
    advisories.push({
      severity: 'warning',
      kind: 'redundancy_and_transition',
      code: isCross ? 'cross_section_duplicate_argument' : 'within_section_duplicate_argument',
      section_key: r.section_b,
      message: isCross
        ? `跨章节重复论述（相似度 ${r.similarity_score}）：「${r.heading_a}」第 ${r.paragraph_index_a} 段与「${r.heading_b}」第 ${r.paragraph_index_b} 段重复铺陈相近论断（${r.matched_sentence_preview ? `重合句：「${r.matched_sentence_preview}…」` : `「${r.preview_b}」`}）。`
        : `节内重复论述（相似度 ${r.similarity_score}）：「${r.heading_a}」第 ${r.paragraph_index_a} 段与第 ${r.paragraph_index_b} 段存在重复表达（「${r.preview_b}」）。`,
      suggestion: r.suggestion,
    });
  }

  for (const g of topTransitions.slice(0, 6)) {
    advisories.push({
      severity: g.kind === 'mechanical_openers' ? 'warning' : 'info',
      kind: 'redundancy_and_transition',
      code:
        g.kind === 'inter_section_jump'
          ? 'inter_section_transition_gap'
          : g.kind === 'mechanical_openers'
            ? 'mechanical_paragraph_openers'
            : 'inter_paragraph_transition_gap',
      section_key: g.section_key,
      message: `${g.location}：${g.detail}`,
      suggestion: g.suggestion,
    });
  }

  return {
    redundancies: topRedundancies,
    transition_gaps: topTransitions,
    advisories,
  };
}

/**
 * 局部段落或语句改写（suggest_rewrites）专用：
 * 1) 在当前章节定位被修改段落的原位置（将其自身排除出查重池），提取上一段收尾与下一段开头供自然逻辑衔接校验；
 * 2) 将待改写片段（或 candidate_rewrite）与全篇所有其他章节、以及本节其余非自身段落做段级 + 单句级双重查重，防止局部改写时无意间重复其他章节已展开的论述。
 */
export function checkLocalPassageAgainstManuscript(input: {
  passage_text: string;
  /** 若当前校验的是 candidate_rewrite，传入改写前的原始片段用于精准定位并排除原自身段落 */
  reference_source_text?: string | null;
  current_section_key?: string | null;
  sections: { section_key: string; heading: string; content_md: string }[];
  core_concepts?: string[];
}): LocalPassageCoherenceCheck {
  const anchorForLocate = normalizeForStyle((input.reference_source_text?.trim() || input.passage_text).trim());
  const evalText = normalizeForStyle(input.passage_text.trim());
  const anchorTri = coherenceTrigrams(anchorForLocate);
  const evalTri = coherenceTrigrams(evalText);
  const evalSents = splitAuditSentences(evalText).filter((s) => countChars(s) >= 20);
  const evalSentTris = evalSents.map((s) => ({ sent: s, tri: coherenceTrigrams(s) })).filter((x) => x.tri.size >= 8);
  const validConcepts = [...new Set((input.core_concepts ?? []).map((c) => c.trim()).filter((c) => c.length >= 3))];
  const evalConcepts = validConcepts.filter((c) => evalText.includes(c));

  const parsedSections = input.sections
    .filter((s) => s.content_md.trim().length > 0)
    .map((s) => ({
      section_key: s.section_key,
      heading: s.heading,
      paras: extractProseParagraphs(s.content_md),
    }));

  // 1. 定位被改写语句所在的原章节与原自然段索引
  let locatedSecIdx = -1;
  let locatedParaIdx = -1;
  let bestLocateSim = 0;

  for (let sIdx = 0; sIdx < parsedSections.length; sIdx++) {
    const sec = parsedSections[sIdx]!;
    if (input.current_section_key && sec.section_key !== input.current_section_key) continue;
    for (let pIdx = 0; pIdx < sec.paras.length; pIdx++) {
      const p = sec.paras[pIdx]!;
      if (anchorForLocate.length >= 16 && (p.includes(anchorForLocate) || anchorForLocate.includes(p))) {
        locatedSecIdx = sIdx;
        locatedParaIdx = pIdx;
        bestLocateSim = 1;
        break;
      }
      const pTri = coherenceTrigrams(p);
      const sim = Math.max(trigramJaccard(anchorTri, pTri), trigramContainment(anchorTri, pTri));
      if (sim > bestLocateSim && sim >= 0.34) {
        bestLocateSim = sim;
        locatedSecIdx = sIdx;
        locatedParaIdx = pIdx;
      }
    }
    if (bestLocateSim === 1) break;
  }

  // 若指定了 current_section_key 未命中精确段，退回全篇搜索定位
  if (locatedSecIdx < 0 && input.current_section_key) {
    for (let sIdx = 0; sIdx < parsedSections.length; sIdx++) {
      const sec = parsedSections[sIdx]!;
      for (let pIdx = 0; pIdx < sec.paras.length; pIdx++) {
        const p = sec.paras[pIdx]!;
        const pTri = coherenceTrigrams(p);
        const sim = Math.max(trigramJaccard(anchorTri, pTri), trigramContainment(anchorTri, pTri));
        if (sim > bestLocateSim && sim >= 0.42) {
          bestLocateSim = sim;
          locatedSecIdx = sIdx;
          locatedParaIdx = pIdx;
        }
      }
    }
  }

  // 2. 提取前后相邻段落（或跨章首尾）并评估逻辑衔接
  let precedingTail: string | null = null;
  let followingHead: string | null = null;
  if (locatedSecIdx >= 0 && locatedParaIdx >= 0) {
    const curSec = parsedSections[locatedSecIdx]!;
    if (locatedParaIdx > 0) {
      const prevP = curSec.paras[locatedParaIdx - 1]!;
      precedingTail = prevP.length <= 140 ? prevP : `…${prevP.slice(-140)}`;
    } else if (locatedSecIdx > 0) {
      const prevSec = parsedSections[locatedSecIdx - 1]!;
      const prevLast = prevSec.paras[prevSec.paras.length - 1];
      if (prevLast) {
        precedingTail = `【上章「${prevSec.heading}」收尾】${prevLast.length <= 130 ? prevLast : `…${prevLast.slice(-130)}`}`;
      }
    }
    if (locatedParaIdx + 1 < curSec.paras.length) {
      const nextP = curSec.paras[locatedParaIdx + 1]!;
      followingHead = nextP.length <= 140 ? nextP : `${nextP.slice(0, 140)}…`;
    } else if (locatedSecIdx + 1 < parsedSections.length) {
      const nextSec = parsedSections[locatedSecIdx + 1]!;
      const nextFirst = nextSec.paras[0];
      followingHead = `【下章「${nextSec.heading}」开篇】${nextFirst ? (nextFirst.length <= 120 ? nextFirst : `${nextFirst.slice(0, 120)}…`) : ''}`;
    }
  }

  const evalBg = coherenceContentBigrams(evalText);
  const hasBridgeFromPrev =
    !precedingTail ||
    countSharedBigrams(evalBg, coherenceContentBigrams(precedingTail), 1) > 0 ||
    COHERENCE_PIVOT_OPENER_RE.test(evalText);
  const hasBridgeToNext =
    !followingHead ||
    countSharedBigrams(evalBg, coherenceContentBigrams(followingHead), 1) > 0 ||
    COHERENCE_PIVOT_OPENER_RE.test(followingHead.replace(/^【[^】]+】/, ''));

  let transitionAdvisory: string | null = null;
  if (!hasBridgeFromPrev && precedingTail) {
    transitionAdvisory = '当前改写起首与上一段收尾缺少核心概念回指或因果过渡钩子，请用条件/范围从句或指代锚点自然承接上文。';
  } else if (!hasBridgeToNext && followingHead) {
    transitionAdvisory = '当前改写收尾与下一段开篇衔接偏生硬，建议在段末点出引向下一段命题的约束或传导后果。';
  }

  // 3. 跨全文（所有其他章节 + 本节其余段落）扫描段级与句级重复论述
  const hits: LocalPassageCoherenceCheck['manuscript_redundancies'] = [];
  for (let sIdx = 0; sIdx < parsedSections.length; sIdx++) {
    const sec = parsedSections[sIdx]!;
    for (let pIdx = 0; pIdx < sec.paras.length; pIdx++) {
      if (sIdx === locatedSecIdx && pIdx === locatedParaIdx) continue;
      const p = sec.paras[pIdx]!;
      const pTri = coherenceTrigrams(p);
      const paraJaccard = trigramJaccard(evalTri, pTri);
      const paraContain = evalTri.size >= 12 ? trigramContainment(evalTri, pTri) : 0;

      // 单句级查重：即便只改写一两句话，只要与其他章节某句高度重复即刻捕获
      let bestSentSim = 0;
      let matchedSent: string | null = null;
      if (evalSentTris.length > 0 && (paraJaccard >= 0.06 || paraContain >= 0.18)) {
        const targetSents = splitAuditSentences(p).filter((s) => countChars(s) >= 20);
        const targetSentTris = targetSents.map((s) => coherenceTrigrams(s));
        for (const es of evalSentTris) {
          for (const tt of targetSentTris) {
            const sSim = Math.max(trigramJaccard(es.tri, tt), trigramContainment(es.tri, tt));
            if (sSim > bestSentSim) {
              bestSentSim = sSim;
              matchedSent = es.sent;
            }
          }
        }
      }

      const sharedConcepts = evalConcepts.filter((c) => p.includes(c));
      const score = Math.round(Math.max(paraJaccard, paraContain * 0.85, bestSentSim * 0.88) * 100) / 100;

      if (paraJaccard >= 0.22 || paraContain >= 0.42 || bestSentSim >= 0.45 || (paraJaccard >= 0.15 && sharedConcepts.length >= 3)) {
        const isOtherSec = locatedSecIdx < 0 || sIdx !== locatedSecIdx;
        hits.push({
          section_key: sec.section_key,
          heading: sec.heading,
          paragraph_index: pIdx + 1,
          preview: p.length > 88 ? `${p.slice(0, 88)}…` : p,
          matched_sentence: matchedSent ? (matchedSent.length > 72 ? `${matchedSent.slice(0, 72)}…` : matchedSent) : null,
          similarity_score: score,
          shared_concepts: sharedConcepts.slice(0, 5),
          warning: isOtherSec
            ? `与章节「${sec.heading}」第 ${pIdx + 1} 段存在重复论述（相似度 ${score}）：请删去在其他章节已展开的相同背景/事实重述，仅保留本处新增的因果环节。`
            : `与本节第 ${pIdx + 1} 段存在重复论述（相似度 ${score}）：请合并或删去同节内重复判断，保持单向递进。`,
        });
      }
    }
  }

  hits.sort((a, b) => b.similarity_score - a.similarity_score);

  return {
    located_in_section: locatedSecIdx >= 0 ? parsedSections[locatedSecIdx]!.section_key : (input.current_section_key ?? null),
    located_paragraph_index: locatedParaIdx >= 0 ? locatedParaIdx + 1 : null,
    surrounding_context: {
      preceding_tail: precedingTail,
      following_head: followingHead,
      has_bridge_from_prev: hasBridgeFromPrev,
      has_bridge_to_next: hasBridgeToNext,
      transition_advisory: transitionAdvisory,
    },
    manuscript_redundancies: hits.slice(0, 5),
  };
}

export function runMacroManuscriptCoherenceAudit(input: {
  sections: CoherenceSectionSlice[];
  core_concepts?: string[];
  argument_spec?: MacroArgumentSpec;
  section_share_baseline?: JournalSectionShareBaseline | null;
  evidence_by_code?: Map<string, CoherenceEvidenceBinding>;
}): MacroCoherenceReport {
  const closure = auditMacroArgumentClosure(input.sections, input.argument_spec);
  const proportions = auditSectionProportions(input.sections, input.section_share_baseline);
  const drift = auditConceptDrift(input.sections, input.core_concepts ?? []);
  const overclaims = auditEpistemicOverclaims(input.sections, input.evidence_by_code);
  const redAndTrans = auditManuscriptRedundancyAndTransitions(input.sections, input.core_concepts ?? []);

  return {
    argument_closure: closure.summary,
    section_proportions: proportions.summary,
    concept_drift: drift.summary,
    epistemic_overclaims: overclaims.items,
    redundancies: redAndTrans.redundancies,
    transition_gaps: redAndTrans.transition_gaps,
    advisories: [
      ...closure.advisories,
      ...proportions.advisories,
      ...drift.advisories,
      ...overclaims.advisories,
      ...redAndTrans.advisories,
    ],
  };
}

// ---------------------------------------------------------------------------
// 5. Stage ④ 专用：多轮改稿版本隐式偏好离线归因（consolidate_style_memory）
// ---------------------------------------------------------------------------

export interface RevisionPairForAttribution {
  source_kind: 'section_chain' | 'exemplar';
  project_id: string | null;
  section_key: string | null;
  is_user_authored: boolean;
  before_text: string;
  after_text: string;
}

export interface ImplicitPreferenceAttribution {
  pattern_id: string;
  title: string;
  observed_occurrences: number;
  user_direct_edits: number;
  projects_involved: string[];
  evidence_samples: {
    project_id: string | null;
    section_key: string | null;
    before_snippet: string;
    after_snippet: string;
  }[];
  suggested_rule_draft: {
    statement: string;
    rule_kind: 'avoid' | 'prefer' | 'rhythm';
    applies_when: string;
    exceptions: string;
    detector: DetectorSpec;
  };
}

interface AttributionFamilySpec {
  pattern_id: string;
  title: string;
  existing_rule_keywords: RegExp;
  detectShift: (before: string, after: string) => { matched: boolean; before_hit: string; after_preview: string };
  rule_draft: ImplicitPreferenceAttribution['suggested_rule_draft'];
}

function extractMatchingSentence(text: string, re: RegExp): string {
  const sents = splitAuditSentences(text);
  for (const s of sents) {
    if (re.test(s)) return s.length > 84 ? `${s.slice(0, 84)}…` : s;
  }
  const m = re.exec(text);
  if (!m) return text.slice(0, 84);
  const start = Math.max(0, m.index - 16);
  return text.slice(start, start + 84);
}

const ATTRIBUTION_FAMILIES: readonly AttributionFamilySpec[] = [
  {
    pattern_id: 'passive_translationese_pruned',
    title: '反复剔除“被……所……”西式被动机翻句式并改为主动施动谓语',
    existing_rule_keywords: /(?:被.{0,6}所|西式被动|被动语态|翻译腔)/,
    detectShift: (before, after) => {
      const re = /被[^，。；\n]{1,18}所[\u4e00-\u9fff]{2}/g;
      const bMatches = [...before.matchAll(re)];
      const aMatches = [...after.matchAll(re)];
      if (bMatches.length >= 1 && aMatches.length === 0) {
        return {
          matched: true,
          before_hit: extractMatchingSentence(before, /被[^，。；\n]{1,18}所[\u4e00-\u9fff]{2}/),
          after_preview: splitAuditSentences(after)[0]?.slice(0, 84) ?? after.slice(0, 84),
        };
      }
      return { matched: false, before_hit: '', after_preview: '' };
    },
    rule_draft: {
      statement: '避免“被……所塑造/决定/制约”西式被动机翻结构，改用主语直驱或“受制于……”学术句式',
      rule_kind: 'avoid',
      applies_when: '全篇因果机制陈述与经验分析自然段',
      exceptions: '直接引述外文一手译文时除外',
      detector: {
        type: 'regex',
        pattern: '被[^，。；\\n]{1,18}所[\\u4e00-\\u9fff]{2}',
        min_in_window: 1,
        window_chars: 200,
      },
    },
  },
  {
    pattern_id: 'light_verb_nominalization_upgraded',
    title: '反复将“对……进行/加以/予以 + 名词化宾语”收紧为 C 刊强学术谓语',
    existing_rule_keywords: /(?:进行了|加以|予以|弱动词|形式动词|名词化)/,
    detectShift: (before, after) => {
      const re = /(?:进行|加以|予以|作出)了?[\u4e00-\u9fff]{0,6}(?:调整|分析|改革|重塑|限制|制约|整合|布局|应对|重构)/g;
      const bCnt = [...before.matchAll(re)].length;
      const aCnt = [...after.matchAll(re)].length;
      if (bCnt >= 2 && aCnt === 0) {
        return {
          matched: true,
          before_hit: extractMatchingSentence(
            before,
            /(?:进行|加以|予以|作出)了?[\u4e00-\u9fff]{0,6}(?:调整|分析|改革|重塑|限制|制约|整合|布局|应对|重构)/,
          ),
          after_preview: splitAuditSentences(after)[0]?.slice(0, 84) ?? after.slice(0, 84),
        };
      }
      return { matched: false, before_hit: '', after_preview: '' };
    },
    rule_draft: {
      statement: '减少“对……进行了/加以/予以调整（重塑、制约）”形式动词结构，直接以强因果动词作谓语',
      rule_kind: 'avoid',
      applies_when: '理论推演与实证追踪正文段落',
      exceptions: '官方公报或法律条文固定表述除外',
      detector: {
        type: 'regex',
        pattern: '(?:进行|加以|予以|作出)了?[\\u4e00-\\u9fff]{0,6}(?:调整|分析|改革|重塑|限制|制约|整合|布局|应对|重构)',
        min_in_window: 2,
        window_chars: 260,
      },
    },
  },
  {
    pattern_id: 'template_signpost_pruned',
    title: '反复删去“与此同时/由此可见/综上所述/值得注意的是”过渡套话',
    existing_rule_keywords: /(?:与此同时|由此可见|综上所述|值得注意的是|总而言之|路标套话)/,
    detectShift: (before, after) => {
      const re = /(?:与此同时|由此可见|综上所述|总而言之|值得注意的是|需要指出的是|不难发现)/g;
      const bCnt = [...before.matchAll(re)].length;
      const aCnt = [...after.matchAll(re)].length;
      if (bCnt >= 1 && aCnt === 0) {
        return {
          matched: true,
          before_hit: extractMatchingSentence(
            before,
            /(?:与此同时|由此可见|综上所述|总而言之|值得注意的是|需要指出的是|不难发现)/,
          ),
          after_preview: splitAuditSentences(after)[0]?.slice(0, 84) ?? after.slice(0, 84),
        };
      }
      return { matched: false, before_hit: '', after_preview: '' };
    },
    rule_draft: {
      statement: '避免使用“与此同时/由此可见/综上所述/值得注意的是”空泛路标词，改用“这一机制/在此进程中”实质概念回指衔接',
      rule_kind: 'avoid',
      applies_when: '全篇句间与段首过渡位置',
      exceptions: '无特殊豁免',
      detector: {
        type: 'regex',
        pattern: '与此同时|由此可见|综上所述|总而言之|值得注意的是|需要指出的是|不难发现',
        min_in_window: 2,
        window_chars: 300,
      },
    },
  },
  {
    pattern_id: 'absolute_assertion_bounded',
    title: '反复将“彻底/全面/完全/必然”满话论断收敛为带条件边界的学术分寸表达',
    existing_rule_keywords: /(?:彻底|全面实现|绝对化|满话|论断过载)/,
    detectShift: (before, after) => {
      const absRe = /(?:彻底(?:扭转|打破|解决|摆脱)|全面(?:实现|取代|瓦解)|完全(?:摆脱|掌控|消除)|必然导致)/g;
      const boundRe = /(?:阶段性|局部|受制于|受限于|尚不足以|在[^，。]{2,20}条件下)/;
      const bAbs = [...before.matchAll(absRe)].length;
      const aAbs = [...after.matchAll(absRe)].length;
      if (bAbs >= 1 && aAbs === 0 && boundRe.test(after)) {
        return {
          matched: true,
          before_hit: extractMatchingSentence(
            before,
            /(?:彻底(?:扭转|打破|解决|摆脱)|全面(?:实现|取代|瓦解)|完全(?:摆脱|掌控|消除)|必然导致)/,
          ),
          after_preview: extractMatchingSentence(after, boundRe),
        };
      }
      return { matched: false, before_hit: '', after_preview: '' };
    },
    rule_draft: {
      statement: '避免无条件限定的“彻底扭转/全面实现/完全摆脱/必然导致”终局性满话，改用带生效前提与证据边界的分寸表述',
      rule_kind: 'avoid',
      applies_when: '经验评估、战略效能判断与结语收束',
      exceptions: '“并未彻底/难以全面/尚未完全”等否定边界限定句除外',
      detector: {
        type: 'regex',
        pattern: '彻底(?:扭转|打破|解决|摆脱)|全面(?:实现|取代|瓦解)|完全(?:摆脱|掌控|消除)|必然导致',
        min_in_window: 1,
        window_chars: 240,
      },
    },
  },
  {
    pattern_id: 'fragmented_short_clauses_consolidated',
    title: '反复将连续平铺碎短句整合为带条件/让步从句的 C 刊厚重长复句',
    existing_rule_keywords: /(?:碎短句|口水短句|句均|复句厚度)/,
    detectShift: (before, after) => {
      const bNorm = normalizeForStyle(before);
      const aNorm = normalizeForStyle(after);
      if (countChars(bNorm) < 80 || countChars(aNorm) < 80) {
        return { matched: false, before_hit: '', after_preview: '' };
      }
      const bDen = measureSyntacticAndCausalDensity(bNorm);
      const aDen = measureSyntacticAndCausalDensity(aNorm);
      if (
        bDen.sentence_count >= 4 &&
        bDen.max_consecutive_flat_shorts >= 3 &&
        aDen.max_consecutive_flat_shorts <= 1 &&
        aDen.avg_sentence_chars >= bDen.avg_sentence_chars + 8
      ) {
        return {
          matched: true,
          before_hit: bNorm.slice(0, 84),
          after_preview: aNorm.slice(0, 84),
        };
      }
      return { matched: false, before_hit: '', after_preview: '' };
    },
    rule_draft: {
      statement: '避免连续 3 句以上无从句支撑的平铺短碎句，优先整合为“条件/让步限定 + 概念主干 + 因果传导”复句',
      rule_kind: 'rhythm',
      applies_when: '理论机制阐释与案例因果追踪段落',
      exceptions: '段首单句凝练立论句（后接长复句展开）除外',
      detector: {
        type: 'regex',
        pattern: '[。！？][^，。！？；]{4,18}[。！？][^，。！？；]{4,18}[。！？][^，。！？；]{4,18}[。！？]',
        min_in_window: 1,
        window_chars: 180,
      },
    },
  },
];

export function detectMultiRoundImplicitPreferences(
  pairs: RevisionPairForAttribution[],
  existingUserRuleStatements: string[],
): ImplicitPreferenceAttribution[] {
  const joinedExisting = existingUserRuleStatements.join('\n');
  const out: ImplicitPreferenceAttribution[] = [];

  for (const fam of ATTRIBUTION_FAMILIES) {
    // 若用户已有活跃/候选个人规则覆盖该维度，绝不重复啰嗦推荐
    if (fam.existing_rule_keywords.test(joinedExisting)) continue;

    let count = 0;
    let userDirect = 0;
    const projects = new Set<string>();
    const samples: ImplicitPreferenceAttribution['evidence_samples'] = [];

    for (const p of pairs) {
      if (!p.before_text.trim() || !p.after_text.trim() || p.before_text.trim() === p.after_text.trim()) continue;
      const res = fam.detectShift(p.before_text, p.after_text);
      if (!res.matched) continue;
      count++;
      if (p.is_user_authored) userDirect++;
      if (p.project_id) projects.add(p.project_id);
      if (samples.length < 2) {
        samples.push({
          project_id: p.project_id,
          section_key: p.section_key,
          before_snippet: res.before_hit,
          after_snippet: res.after_preview,
        });
      }
    }

    // 触发门槛：跨改稿对累计出现 ≥2 次，或由 Jasmine 亲手改稿（userDirect ≥ 1）明确示范过
    if (count >= 2 || userDirect >= 1) {
      out.push({
        pattern_id: fam.pattern_id,
        title: fam.title,
        observed_occurrences: count,
        user_direct_edits: userDirect,
        projects_involved: [...projects],
        evidence_samples: samples,
        suggested_rule_draft: fam.rule_draft,
      });
    }
  }

  out.sort((a, b) => b.user_direct_edits - a.user_direct_edits || b.observed_occurrences - a.observed_occurrences);
  return out;
}
