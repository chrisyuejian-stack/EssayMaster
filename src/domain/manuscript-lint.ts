import {
  evaluateUrlAgainstWhitelist,
  extractUrlsFromText,
  hasAiSearchTrackingParam,
  type TrustedSourceRow,
} from '../db/sources';
import {
  CITATION_EXPORT_STYLE_LABELS,
  type CitationExportStyle,
  type ConcreteCitationMode,
} from '../shared/constants';
import {
  countAcademicWords,
  detectCitationHygieneWarnings,
  detectDraftStyleWarnings,
  detectStyleCardCopyOverlaps,
  parseEvidenceCitationMarkers,
} from './draft-checks';
import {
  runMacroManuscriptCoherenceAudit,
  type CoherenceEvidenceBinding,
  type JournalSectionShareBaseline,
  type JournalWordLengthBaseline,
  type MacroArgumentSpec,
  type MacroCoherenceReport,
} from './manuscript-coherence';

// ---------------------------------------------------------------------------
// 1. 目标期刊引注模式解析
// ---------------------------------------------------------------------------

export interface ResolvedCitationMode {
  mode: ConcreteCitationMode;
  label: string;
  uses_footnotes: boolean;
  includes_bibliography: boolean;
  language: 'zh' | 'en';
  reason: string;
}

const AUTHOR_YEAR_EN_JOURNALS = new Set([
  'international organization',
  'international studies quarterly',
  'european journal of international relations',
  'review of international political economy',
]);

export function resolveCitationMode(opts: {
  explicit?: CitationExportStyle | null;
  journalLanguage?: 'zh' | 'en' | null;
  journalNameZh?: string | null;
  journalNameEn?: string | null;
  journalCitationStyle?: string | null;
  profileCitationFormat?: string | null;
}): ResolvedCitationMode {
  const lang: 'zh' | 'en' = opts.journalLanguage === 'en' ? 'en' : 'zh';
  const build = (mode: ConcreteCitationMode, reason: string): ResolvedCitationMode => ({
    mode,
    label: CITATION_EXPORT_STYLE_LABELS[mode],
    uses_footnotes: mode !== 'author_year',
    includes_bibliography: mode !== 'cssci_footnote',
    language: mode === 'ssci_footnote' ? 'en' : mode.startsWith('cssci') ? 'zh' : lang,
    reason,
  });

  if (opts.explicit && opts.explicit !== 'auto') {
    return build(opts.explicit, `按显式指定体例（${opts.explicit}）拼装`);
  }

  const hint = `${opts.journalCitationStyle ?? ''} ${opts.profileCitationFormat ?? ''}`.trim();
  const hintLower = hint.toLowerCase();

  if (/author[-_\s]?year|apa|harvard|作者[-—\s]*年份|括号夹注|文内夹注/.test(hintLower)) {
    return build('author_year', '依据目标期刊注释体例描述匹配为文内（作者，年份）+ 参考文献表');
  }

  if (lang === 'en') {
    if (/footnote|chicago|页下注|尾注/.test(hintLower)) {
      return build('ssci_footnote', '依据英文期刊注释体例描述匹配为 Chicago 页下注 + Bibliography');
    }
    const enName = (opts.journalNameEn || opts.journalNameZh || '').trim().toLowerCase();
    if (AUTHOR_YEAR_EN_JOURNALS.has(enName)) {
      return build('author_year', `依据《${opts.journalNameEn || opts.journalNameZh}》惯例采用文内 Author-Year + References`);
    }
    return build('ssci_footnote', `英文期刊默认采用 Chicago / SSCI 页下注 + Bibliography`);
  }

  // 中文期刊：除非明确要求附文末参考文献表，默认采用《世界经济与政治》《中国社会科学》通行页下注体例
  const negBib = /(?:不设|不附|无需|没有|无)文?末?参考文献/.test(hint);
  const posBib = !negBib && /(?:附|含|带|加|并列|文末)参考文献|参考文献表/.test(hint);
  if (posBib) {
    return build('cssci_footnote_with_bib', '依据期刊档案要求采用中文页下注并附文末参考文献表');
  }
  return build(
    'cssci_footnote',
    `采用中文国关 CSSCI 通行页下注体例（连续编号，再次引用自动转为短注，不另附文末参考文献表）`,
  );
}

// ---------------------------------------------------------------------------
// 2. 跨节术语一致性检测
// ---------------------------------------------------------------------------

/** 国际关系与政治学写作中常见易混同义词/译名对（仅当同一篇稿件同时出现两种写法时告警）。 */
const IR_VARIANT_GROUPS: readonly (readonly [string, string, string])[] = [
  ['安全困境', '安全两难', '同一核心概念建议统一译法（国内国关 C 刊多用“安全困境”）'],
  ['离岸平衡', '离岸制衡', 'Offshore Balancing 译名混用，请全篇统一'],
  ['势力均衡', '均势', '若非刻意区分概念史语境，Balance of Power 译名建议统一'],
  ['新古典现实主义', '新古典实在论', '流派译名混用，建议统一为“新古典现实主义”'],
  ['进攻性现实主义', '攻势现实主义', '流派译名混用，建议全篇统一'],
  ['防御性现实主义', '守势现实主义', '流派译名混用，建议全篇统一'],
  ['新自由制度主义', '自由制度主义', '请确认是有意区分还是同一流派简称漂移'],
  ['社会建构主义', '建构主义', '请确认全篇对建构主义流派称谓是否一致'],
  ['霸权稳定论', '霸权稳定理论', '理论名称后缀“论/理论”在各节间摇摆，建议统一'],
  ['权力转移理论', '权力转移论', '理论名称后缀“论/理论”在各节间摇摆，建议统一'],
  ['威慑', '慑止', 'Deterrence 译名混用，请统一'],
  ['规锁', '制度制衡', '若指同一机制概念请统一术语；若系区分两个概念请在理论节显式界定'],
  ['特朗普', '川普', '专名译法混用，国内学术期刊须统一为新华社规范译名“特朗普”'],
  ['泽连斯基', '泽伦斯基', '专名译法混用，国内学术期刊须统一为规范译名“泽连斯基”'],
];

export interface TermVariantHit {
  variants: { term: string; count: number; sections: string[] }[];
  note: string;
}

export interface CoreConceptCoverage {
  concept: string;
  count: number;
  sections: string[];
  missing: boolean;
}

export interface TermConsistencyReport {
  variant_conflicts: TermVariantHit[];
  core_concepts: CoreConceptCoverage[];
}

function countOccurrences(text: string, sub: string): number {
  if (!sub) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = text.indexOf(sub, idx)) !== -1) {
    count++;
    idx += sub.length;
  }
  return count;
}

export function checkTermConsistency(
  sections: { section_key: string; heading: string; content_md: string }[],
  frontMatterText: string,
  coreConcepts: string[],
): TermConsistencyReport {
  const units = [
    ...(frontMatterText.trim() ? [{ key: 'front_matter', text: frontMatterText }] : []),
    ...sections.map((s) => ({ key: s.section_key, text: s.content_md })),
  ];

  const variantConflicts: TermVariantHit[] = [];
  for (const [a, b, note] of IR_VARIANT_GROUPS) {
    // 排除子串包含导致的假阳性（如“新自由制度主义”包含“自由制度主义”时先剥离长词再数短词）
    const [longer, shorter] = a.length >= b.length ? [a, b] : [b, a];
    const isSub = longer.includes(shorter);

    let countLong = 0;
    const secsLong: string[] = [];
    let countShort = 0;
    const secsShort: string[] = [];

    for (const u of units) {
      const nL = countOccurrences(u.text, longer);
      if (nL > 0) {
        countLong += nL;
        secsLong.push(u.key);
      }
      const residual = isSub ? u.text.split(longer).join(' ') : u.text;
      const nS = countOccurrences(residual, shorter);
      if (nS > 0) {
        countShort += nS;
        secsShort.push(u.key);
      }
    }

    if (countLong > 0 && countShort > 0) {
      variantConflicts.push({
        variants: [
          { term: longer, count: countLong, sections: secsLong },
          { term: shorter, count: countShort, sections: secsShort },
        ],
        note,
      });
    }
  }

  const uniqConcepts = [...new Set(coreConcepts.map((c) => c.trim()).filter((c) => c.length >= 2 && c.length <= 40))].slice(0, 16);
  const bodyUnits = sections.map((s) => ({ key: s.section_key, text: s.content_md }));
  const coreCoverage: CoreConceptCoverage[] = uniqConcepts.map((concept) => {
    let total = 0;
    const hitSecs: string[] = [];
    for (const u of bodyUnits) {
      const n = countOccurrences(u.text, concept);
      if (n > 0) {
        total += n;
        hitSecs.push(u.key);
      }
    }
    return {
      concept,
      count: total,
      sections: hitSecs,
      missing: bodyUnits.length > 0 && total === 0,
    };
  });

  return {
    variant_conflicts: variantConflicts,
    core_concepts: coreCoverage,
  };
}

// ---------------------------------------------------------------------------
// 3. 全稿体检（Lint）数据结构与确定性规则
// ---------------------------------------------------------------------------

export type LintSeverity = 'blocker' | 'warning' | 'info';
export type LintCategory =
  | 'section_completeness'
  | 'citation_integrity'
  | 'anti_copy'
  | 'de_ai_style'
  | 'journal_compliance'
  | 'term_consistency'
  | 'argument_coherence';

export interface LintIssue {
  severity: LintSeverity;
  category: LintCategory;
  code: string;
  section_key: string | null;
  message: string;
  suggestion?: string;
}

export interface LintSectionInput {
  section_key: string;
  heading: string;
  section_type: string;
  word_budget: number;
  artifact_id: string | null;
  version: number | null;
  status: 'approved' | 'draft' | 'missing';
  stale: boolean;
  content_md: string;
  style_card_ids_referenced: string[];
}

export interface LintEvidenceLite {
  code: string;
  kind: string;
  status: 'verified' | 'unverified_external' | 'needs_user';
  exact_quote_verified: boolean;
  printed_page: string | null;
  paper_id: string | null;
  claim_or_summary?: string | null;
  excerpt: string | null;
  source_citation: string | null;
  bib_url?: string | null;
  has_bibliography: boolean;
}

export interface LintFrontMatterInput {
  title: string;
  abstract_zh: string | null;
  keywords_zh: string[];
  title_en: string | null;
  abstract_en: string | null;
  keywords_en: string[];
  author: string | null;
  affiliation: string | null;
  fund_note: string | null;
}

export interface RunManuscriptLintInput {
  front_matter: LintFrontMatterInput;
  outline_exists: boolean;
  outline_approved: boolean;
  total_word_budget: number | null;
  preference_word_target: number | null;
  preference_conclusion_max_words?: number | null;
  sections: LintSectionInput[];
  orphan_section_keys: string[];
  evidence: LintEvidenceLite[];
  trusted_sources?: TrustedSourceRow[];
  style_cards: { id: string; original_excerpt: string }[];
  /** P5：按章节预先由行文记忆仲裁层算好的文风体检（提供时取代旧版内置套话检测，避免重复计数） */
  style_evaluations?: Record<string, LintStyleEvaluation>;
  core_concepts: string[];
  /** P5.7 统稿阶段专属：跨节论证靶点规格、分刊篇幅配比与各刊实证纯正文字数基线 */
  macro_argument_spec?: MacroArgumentSpec;
  section_share_baseline?: JournalSectionShareBaseline | null;
  journal_word_baseline?: JournalWordLengthBaseline | null;
  journal: {
    name: string | null;
    language: 'zh' | 'en';
    has_profile: boolean;
    profile_approved: boolean;
    taboos: string | null;
    citation_mode: ResolvedCitationMode;
  };
}

export interface LintStyleEvaluation {
  warnings: string[];
  hints: string[];
  metrics: Record<string, unknown>;
  baseline_summary: string | null;
  triggered_rule_ids: string[];
}

export interface ManuscriptLintResult {
  passed: boolean;
  ready_for_export: boolean;
  blocker_count: number;
  warning_count: number;
  info_count: number;
  metrics: {
    total_body_words: number;
    abstract_zh_words: number;
    abstract_en_words: number;
    target_word_budget: number | null;
    section_count: number;
    approved_section_count: number;
    draft_section_count: number;
    missing_section_count: number;
    cited_evidence_count: number;
    verified_cited_count: number;
    external_cited_count: number;
    open_gap_count: number;
  };
  citation_mode: ResolvedCitationMode;
  section_breakdown: {
    section_key: string;
    heading: string;
    status: 'approved' | 'draft' | 'missing';
    version: number | null;
    stale: boolean;
    word_count: number;
    word_budget: number;
    deviation_pct: number | null;
    cited_codes: string[];
  }[];
  term_consistency: TermConsistencyReport;
  macro_coherence?: MacroCoherenceReport;
  /** P5：逐章文风对照（草稿指标 vs 目标期刊同章节基线 + 命中规则） */
  style_comparison?: {
    section_key: string;
    heading: string;
    section_type: string;
    metrics: Record<string, unknown>;
    baseline: string | null;
    warnings: string[];
    hints: string[];
    triggered_rule_ids: string[];
  }[];
  issues: LintIssue[];
  report_md: string;
}

const EN_AI_CLICHES = [
  'it is worth noting',
  'in conclusion',
  'to sum up',
  'delve into',
  'delves into',
  'plays a crucial role',
  'underscores the importance',
  'needless to say',
  'in today’s world',
  "in today's world",
];

export function runDeterministicManuscriptLint(input: RunManuscriptLintInput): ManuscriptLintResult {
  const issues: LintIssue[] = [];

  // 1. 大纲与章节齐套检查
  if (!input.outline_exists) {
    issues.push({
      severity: 'blocker',
      category: 'section_completeness',
      code: 'missing_outline',
      section_key: null,
      message: '项目尚无期刊化结构（outline），无法拼装或统稿。',
      suggestion: '请先完成 S4 期刊化结构并经 Jasmine 认可。',
    });
  } else if (!input.outline_approved) {
    issues.push({
      severity: 'warning',
      category: 'section_completeness',
      code: 'outline_not_approved',
      section_key: null,
      message: '当前期刊化结构（outline）仍为草稿状态，尚未经 Jasmine 认可。',
      suggestion: '请先请 Jasmine 确认结构并调用 review_project_artifact(approve)。',
    });
  }

  for (const orphanKey of input.orphan_section_keys) {
    issues.push({
      severity: 'info',
      category: 'section_completeness',
      code: 'orphan_section_draft',
      section_key: orphanKey,
      message: `存在不属于当前结构章节的分节稿「${orphanKey}」（导出时将忽略）。`,
    });
  }

  const evByCode = new Map(input.evidence.map((e) => [e.code.toUpperCase(), e]));
  const verifiedQuotes = input.evidence
    .filter((e) => e.exact_quote_verified && Boolean(e.excerpt))
    .map((e) => e.excerpt!);

  const allCitedCodesOrdered: string[] = [];
  const allCitedSet = new Set<string>();
  const sectionBreakdown: ManuscriptLintResult['section_breakdown'] = [];
  let totalBodyWords = 0;
  let prevLastParaHead: { section_key: string; head4: string } | null = null;

  for (const sec of input.sections) {
    if (sec.status === 'missing') {
      issues.push({
        severity: 'blocker',
        category: 'section_completeness',
        code: 'missing_section',
        section_key: sec.section_key,
        message: `章节「${sec.heading}」（${sec.section_key}）尚未撰写分节稿。`,
        suggestion: `调用 get_section_brief(section_key="${sec.section_key}") 完成起草并经 Jasmine 认可。`,
      });
      sectionBreakdown.push({
        section_key: sec.section_key,
        heading: sec.heading,
        status: 'missing',
        version: null,
        stale: false,
        word_count: 0,
        word_budget: sec.word_budget,
        deviation_pct: null,
        cited_codes: [],
      });
      continue;
    }

    if (sec.status === 'draft') {
      issues.push({
        severity: 'warning',
        category: 'section_completeness',
        code: 'unapproved_section',
        section_key: sec.section_key,
        message: `章节「${sec.heading}」（${sec.section_key} v${sec.version}）仍为草稿，未经 Jasmine 认可。`,
        suggestion: '正式导出前须向 Jasmine 展示本节全文并获 approve。',
      });
    } else if (sec.stale) {
      issues.push({
        severity: 'warning',
        category: 'section_completeness',
        code: 'stale_section',
        section_key: sec.section_key,
        message: `章节「${sec.heading}」（${sec.section_key} v${sec.version}）认可时间早于最新期刊化结构（outline），可能与最新章节安排脱节。`,
        suggestion: '核对本节是否受大纲调整影响；若有变动请另起新版分节稿。',
      });
    }

    const md = sec.content_md;
    const words = countAcademicWords(md);
    totalBodyWords += words;
    const devPct = sec.word_budget > 0 ? Math.round(((words - sec.word_budget) / sec.word_budget) * 100) : null;

    if (devPct !== null && Math.abs(devPct) > 25) {
      issues.push({
        severity: 'warning',
        category: 'journal_compliance',
        code: 'section_word_budget_deviation',
        section_key: sec.section_key,
        message: `章节「${sec.heading}」实测 ${words} 字，与结构预算 ${sec.word_budget} 字偏差 ${devPct > 0 ? `+${devPct}` : devPct}%（超过 ±25%）。`,
        suggestion: devPct > 0 ? '精简枝节论述或次要背景铺垫。' : '充实因果机制推演或过程追踪经验证据。',
      });
    }

    // 2. 引注标记与台账核验
    const parsed = parseEvidenceCitationMarkers(md);
    if (parsed.invalid.length > 0) {
      issues.push({
        severity: 'blocker',
        category: 'citation_integrity',
        code: 'invalid_citation_marker',
        section_key: sec.section_key,
        message: `章节「${sec.heading}」存在非法引注标记：${parsed.invalid.slice(0, 6).join('、')}。`,
        suggestion: '引注占位符仅允许 [[E1]] 或 [[E1, E2]] / [[E1；E3]]，请勿在括号内夹带页码或文字。',
      });
    }

    for (const c of parsed.codes) {
      const upper = c.toUpperCase();
      if (!allCitedSet.has(upper)) {
        allCitedSet.add(upper);
        allCitedCodesOrdered.push(upper);
      }
      const ev = evByCode.get(upper);
      if (!ev) {
        issues.push({
          severity: 'blocker',
          category: 'citation_integrity',
          code: 'unknown_evidence_code',
          section_key: sec.section_key,
          message: `章节「${sec.heading}」引用了台账中不存在的证据编号 [[${upper}]]。`,
          suggestion: '先通过 add_evidence 将文献或材料登记核验，或删除失真引注。',
        });
      } else if (ev.status === 'needs_user') {
        issues.push({
          severity: 'blocker',
          category: 'citation_integrity',
          code: 'unready_evidence_cited',
          section_key: sec.section_key,
          message: `章节「${sec.heading}」引用了尚未补齐材料的缺口项 [[${upper}]]（status="needs_user"）。`,
          suggestion: '请 Jasmine 补充该材料并 update_evidence 后再正式引用。',
        });
      }
    }

    if (parsed.codes.length === 0 && sec.section_type !== 'conclusion') {
      issues.push({
        severity: 'warning',
        category: 'citation_integrity',
        code: 'section_without_citations',
        section_key: sec.section_key,
        message: `章节「${sec.heading}」未包含任何 [[E..]] 台账引注。`,
        suggestion: '核查本节文献对话或经验论断是否遗漏出处标注。',
      });
    }

    // 直接引语必须挂经逐字核验的证据（设计规范第七.1 硬闸门：库内直接引语未核验报 blocker）
    // 允许引号与 [[E..]] 之间出现句读（“……”。[[E1]]），并覆盖 “” / 「」 / 『』 / ASCII ""。
    const directQuoteMatches = [
      ...md.matchAll(/“([^”\n]{10,})”[。．.！？!?；;，、,]?\s*\[\[([^\]]+)\]\]/g),
      ...md.matchAll(/「([^」\n]{10,})」[。．.！？!?；;，、,]?\s*\[\[([^\]]+)\]\]/g),
      ...md.matchAll(/『([^』\n]{10,})』[。．.！？!?；;，、,]?\s*\[\[([^\]]+)\]\]/g),
      ...md.matchAll(/"([^"\n]{20,})"[.!?。．！？；;，、,]?\s*\[\[([^\]]+)\]\]/g),
    ];
    for (const qm of directQuoteMatches) {
      const snippet = qm[1]!.slice(0, 22);
      const codesInBracket = [...qm[2]!.matchAll(/\bE(\d+)\b/gi)].map((m) => `E${Number(m[1])}`);
      const citedItems = codesInBracket.map((c) => evByCode.get(c)).filter(Boolean);
      if (
        citedItems.length > 0 &&
        citedItems.every((it) => (it!.kind === 'library_paraphrase' || it!.kind === 'library_quote') && !it!.exact_quote_verified)
      ) {
        issues.push({
          severity: 'blocker',
          category: 'citation_integrity',
          code: 'unverified_direct_quote',
          section_key: sec.section_key,
          message: `章节「${sec.heading}」中的直接引语「“${snippet}……”」所挂 [[${codesInBracket.join(', ')}]] 未通过库内原文逐字核验（exact_quote_verified=false）。`,
          suggestion: '调用 verify_citation 核对连续原句并以 library_quote 重新入账，或将该句改写为不加双引号的间接转述。',
        });
      }
    }

    // 3. 反照抄文法卡原句检测
    const overlaps = detectStyleCardCopyOverlaps(md, input.style_cards, verifiedQuotes);
    for (const h of overlaps.slice(0, 4)) {
      issues.push({
        severity: 'warning',
        category: 'anti_copy',
        code: 'style_card_overlap',
        section_key: sec.section_key,
        message: `章节「${sec.heading}」与文法卡片 ${h.card_id} 原句存在连续重合片段：「${h.overlap}」。`,
        suggestion: '只保留抽象句法骨架，彻底改写具体措辞与经验事实。',
      });
    }

    // 4. 去 AI 腔、机械段首（含跨节首尾段衔接）与学术散文排版检查
    const styleEval = input.style_evaluations?.[sec.section_key];
    if (styleEval) {
      for (const w of styleEval.warnings) {
        issues.push({ severity: 'warning', category: 'de_ai_style', code: 'style_rule', section_key: sec.section_key, message: `章节「${sec.heading}」：${w}` });
      }
      for (const h of styleEval.hints) {
        issues.push({ severity: 'info', category: 'de_ai_style', code: 'style_hint', section_key: sec.section_key, message: `章节「${sec.heading}」：${h}` });
      }
    }
    for (const w of styleEval ? detectCitationHygieneWarnings(md) : detectDraftStyleWarnings(md)) {
      const isBareCite = w.includes('脚注号') || w.includes('作者年份') || w.includes('长直接引语');
      issues.push({
        severity: 'warning',
        category: isBareCite ? 'citation_integrity' : 'de_ai_style',
        code: isBareCite ? 'bare_or_uncited_quote' : 'ai_style_warning',
        section_key: sec.section_key,
        message: `章节「${sec.heading}」：${w}`,
      });
    }

    const lowerMd = md.toLowerCase();
    const enHits = EN_AI_CLICHES.filter((p) => lowerMd.includes(p));
    if (enHits.length > 0) {
      issues.push({
        severity: 'warning',
        category: 'de_ai_style',
        code: 'en_ai_cliche',
        section_key: sec.section_key,
        message: `章节「${sec.heading}」出现英文 AI 模板套话：${enHits.join(', ')}。`,
        suggestion: '替换为直接的因果陈述或学术史对话转折。',
      });
    }

    // 检测学术正文中滥用项目符号列表（PPT 式碎片化列点，国内国关 C 刊大忌）
    const listLines = md
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^(?:[-*+]\s+|\d+\.\s+)/.test(l));
    if (listLines.length >= 4) {
      issues.push({
        severity: 'warning',
        category: 'de_ai_style',
        code: 'excessive_bullet_lists',
        section_key: sec.section_key,
        message: `章节「${sec.heading}」包含 ${listLines.length} 行项目符号/编号列表，呈碎片化提纲感。`,
        suggestion: '国关学术期刊正文宜采用连贯成段的学术散文推进，避免大段罗列 bullet points。',
      });
    }

    // 跨节相邻自然段四字同词起首检查
    const paras = md
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter((p) => p.length > 20 && !p.startsWith('#') && !p.startsWith('>'));
    if (paras.length > 0) {
      const firstHead = paras[0]!.slice(0, 4);
      if (prevLastParaHead && /^[\u4e00-\u9fff]{4}$/.test(firstHead) && firstHead === prevLastParaHead.head4) {
        issues.push({
          severity: 'info',
          category: 'de_ai_style',
          code: 'cross_section_opening_repeat',
          section_key: sec.section_key,
          message: `本节首段与上一节（${prevLastParaHead.section_key}）末段均以「${firstHead}……」起首，可适当变换过渡句式。`,
        });
      }
      prevLastParaHead = { section_key: sec.section_key, head4: paras[paras.length - 1]!.slice(0, 4) };
    }

    sectionBreakdown.push({
      section_key: sec.section_key,
      heading: sec.heading,
      status: sec.status,
      version: sec.version,
      stale: sec.stale,
      word_count: words,
      word_budget: sec.word_budget,
      deviation_pct: devPct,
      cited_codes: parsed.codes,
    });
  }

  // 5. 全局证据台账印刷页码、三级权威信源白名单与缺口复核
  let verifiedCitedCount = 0;
  let externalCitedCount = 0;
  let tier3MediaCitedCount = 0;
  const missingPrintedPages: string[] = [];
  const externalMissingBib: string[] = [];
  const unlistedDomainsCited: { code: string; host: string }[] = [];

  for (const code of allCitedCodesOrdered) {
    const ev = evByCode.get(code);
    if (!ev) continue;
    if (ev.status === 'verified') {
      verifiedCitedCount++;
      if (ev.paper_id && !ev.printed_page) {
        missingPrintedPages.push(code);
      }
    } else if (ev.status === 'unverified_external') {
      externalCitedCount++;
      if (input.journal.citation_mode.includes_bibliography && ev.kind === 'external_literature' && !ev.has_bibliography) {
        externalMissingBib.push(code);
      }
    }

    const evUrls = [...new Set([...extractUrlsFromText(ev.source_citation), ...(ev.bib_url?.trim() ? [ev.bib_url.trim()] : [])])];
    let hitTier3 = false;
    for (const u of evUrls) {
      if (hasAiSearchTrackingParam(u)) {
        issues.push({
          severity: 'blocker',
          category: 'citation_integrity',
          code: 'ai_tracking_url_in_citation',
          section_key: null,
          message: `已引用证据 [[${code}]] 的注释 URL 含有 AI 搜索追踪参数（${u}），正式投稿严禁带此类追踪尾缀。`,
          suggestion: '通过 update_evidence 去除 ?utm_source=... 等追踪参数并直接核验原始权威页面。',
        });
      }
      if (input.trusted_sources && input.trusted_sources.length > 0) {
        const evaluated = evaluateUrlAgainstWhitelist(u, input.trusted_sources);
        if (evaluated.effective_tier === 'blocked') {
          issues.push({
            severity: 'blocker',
            category: 'citation_integrity',
            code: 'blocked_external_source',
            section_key: null,
            message: `已引用证据 [[${code}]] 命中禁引黑名单域名“${evaluated.matched_source!.domain_pattern}”（${evaluated.matched_source!.name}）。`,
            suggestion: evaluated.matched_source!.usage_rule ?? '替换为一级官方公报或二级同行评议学术文献/权威智库一手源。',
          });
        } else if (evaluated.effective_tier === 'unlisted' && evaluated.host) {
          unlistedDomainsCited.push({ code, host: evaluated.host });
        } else if (evaluated.effective_tier === 'tier3_media') {
          hitTier3 = true;
        }
      }
    }
    if (hitTier3) tier3MediaCitedCount++;
  }

  if (unlistedDomainsCited.length > 0) {
    issues.push({
      severity: 'warning',
      category: 'citation_integrity',
      code: 'unlisted_external_domain',
      section_key: null,
      message: `以下已引用外部链接所属域名尚未列入三级权威信源白名单：${unlistedDomainsCited.map((d) => `[[${d.code}]](${d.host})`).join('、')}。`,
      suggestion: '请核查其机构权威性；确属权威来源可在管理后台「信源与引源」补充白名单，否则建议回溯一级/二级一手源。',
    });
  }

  if (allCitedCodesOrdered.length >= 4 && tier3MediaCitedCount / allCitedCodesOrdered.length > 0.3) {
    const sharePct = Math.round((tier3MediaCitedCount / allCitedCodesOrdered.length) * 100);
    issues.push({
      severity: 'warning',
      category: 'journal_compliance',
      code: 'tier3_media_overreliance',
      section_key: null,
      message: `全稿已引用证据中三级媒体报道占比达 ${sharePct}%（${tier3MediaCitedCount}/${allCitedCodesOrdered.length}），超出学术期刊常规上限（30%）。`,
      suggestion: '国内国关核心期刊要求核心政策与数据论断回溯一级政府/国际组织公报与二级学术文献/智库报告，媒体报道仅宜辅证事件时点。',
    });
  }

  if (missingPrintedPages.length > 0) {
    issues.push({
      severity: 'warning',
      category: 'citation_integrity',
      code: 'missing_printed_page',
      section_key: null,
      message: `以下已引用的库内证据尚未标定原刊印刷页码：${missingPrintedPages.join('、')}（导出脚注将暂带“待核原刊页码”提示）。`,
      suggestion: '在论文详情页校准 printed_page_offset，或通过 update_evidence 指定准确页码。',
    });
  }

  if (externalMissingBib.length > 0) {
    issues.push({
      severity: 'info',
      category: 'citation_integrity',
      code: 'external_literature_unstructured_bib',
      section_key: null,
      message: `当前导出体例需附文末参考文献表，库外文献 ${externalMissingBib.join('、')} 未填结构化 bibliography（将回退使用 source_citation 原串排入参考文献）。`,
      suggestion: '可通过 update_evidence 补充 bibliography 字段以获得更精准的参考文献与短注格式。',
    });
  }

  const openGaps = input.evidence.filter((e) => e.status === 'needs_user');
  if (openGaps.length > 0) {
    issues.push({
      severity: 'warning',
      category: 'citation_integrity',
      code: 'open_evidence_gaps',
      section_key: null,
      message: `证据台账仍有 ${openGaps.length} 项待 Jasmine 补充的缺口（${openGaps.map((g) => g.code).join('、')}），正文虽未引用，请确认是否已放弃或仍需补齐。`,
    });
  }

  const unusedUsable = input.evidence.filter((e) => e.status !== 'needs_user' && !allCitedSet.has(e.code.toUpperCase()));
  if (unusedUsable.length > 0) {
    issues.push({
      severity: 'info',
      category: 'citation_integrity',
      code: 'unused_evidence_items',
      section_key: null,
      message: `台账中有 ${unusedUsable.length} 条可用证据未在任何章节中被引用：${unusedUsable.slice(0, 12).map((e) => e.code).join('、')}。`,
    });
  }

  // 6. 期刊合规与封面前置元数据检查（各刊自适应纯正文篇幅、结语上限、摘要、关键词、英文题要）
  const fm = input.front_matter;
  const targetWordBudget = input.preference_word_target ?? input.total_word_budget ?? null;
  const jwb = input.journal_word_baseline ?? null;
  if (targetWordBudget && totalBodyWords > 0) {
    const totalDev = (totalBodyWords - targetWordBudget) / targetWordBudget;
    if (Math.abs(totalDev) > 0.15) {
      const pct = Math.round(totalDev * 100);
      const budgetSource = input.preference_word_target ? '本项目显式设定目标篇幅' : '当前期刊化结构纯正文总预算';
      issues.push({
        severity: 'warning',
        category: 'journal_compliance',
        code: 'total_word_budget_deviation',
        section_key: null,
        message: `全稿纯正文字数（不含页下注与参考文献）实测约 ${totalBodyWords} 字，偏离${budgetSource}（${targetWordBudget} 字）${pct > 0 ? `+${pct}` : pct}%（超过 ±15%）。`,
        suggestion: jwb
          ? `对照各节字数分布调整详略（${jwb.source_label}纯正文参考区间为 ${jwb.recommended_body_range[0]}–${jwb.recommended_body_range[1]} 字）。`
          : '对照各节字数分布调整详略，契合目标期刊版面容量。',
      });
    }
  } else if (!targetWordBudget && totalBodyWords > 0 && jwb) {
    const [minBody, maxBody] = jwb.recommended_body_range;
    const isTargetJournal = jwb.basis_level === 'target_journal';
    if (totalBodyWords < minBody || totalBodyWords > maxBody) {
      issues.push({
        severity: isTargetJournal ? 'warning' : 'info',
        category: 'journal_compliance',
        code: isTargetJournal ? 'journal_word_range_deviation' : 'atypical_cssci_length',
        section_key: null,
        message: `全稿纯正文字数（不含页下注与参考文献）实测约 ${totalBodyWords} 字，超出${jwb.source_label}纯正文常见区间（${minBody}–${maxBody} 字，中位数 ${jwb.body_words_p50} 字）。`,
        suggestion: '依据目标期刊实际版面容量调整纯正文篇幅；若本项目有特殊篇幅约定，可在项目偏好设置 word_target。',
      });
    }
  } else if (!targetWordBudget && totalBodyWords > 0) {
    if (input.journal.language === 'zh' && (totalBodyWords < 9000 || totalBodyWords > 26000)) {
      issues.push({
        severity: 'info',
        category: 'journal_compliance',
        code: 'atypical_cssci_length',
        section_key: null,
        message: `当前中文纯正文（不含页下注与参考文献）约 ${totalBodyWords} 字（国内国关主流 CSSCI 期刊常见纯正文篇幅为 11,000–22,000 字）。`,
      });
    }
  }

  // 结语篇幅上限检查（项目显式设定 > 目标期刊库内结语实证上限 > 通用结语上限）
  const conclusionCap =
    input.preference_conclusion_max_words ??
    jwb?.recommended_conclusion_max ??
    (input.journal.language === 'en' ? 1200 : 1500);
  const conclusionCapSource = input.preference_conclusion_max_words
    ? '本项目显式设定'
    : jwb
      ? jwb.source_label
      : input.journal.language === 'en'
        ? '英文 SSCI 通用结语上限'
        : '中文核心期刊通用结语上限';
  const activeNonMissing = input.sections.filter((s) => s.status !== 'missing');
  const lastActiveSec = activeNonMissing[activeNonMissing.length - 1] ?? null;
  for (const sec of activeNonMissing) {
    const isConclusion =
      sec.section_type === 'conclusion' ||
      (sec === lastActiveSec && /(?:结语|结论|余论|conclusion)/i.test(sec.heading));
    if (!isConclusion) continue;
    const secWords = sectionBreakdown.find((b) => b.section_key === sec.section_key)?.word_count ?? countAcademicWords(sec.content_md);
    if (secWords > conclusionCap) {
      issues.push({
        severity: 'warning',
        category: 'journal_compliance',
        code: 'conclusion_length_exceeded',
        section_key: sec.section_key,
        message: `结语章节「${sec.heading}」纯正文实测 ${secWords} 字，超出结语精炼上限 ${conclusionCap} 字（基准：${conclusionCapSource}）。`,
        suggestion: '结语应凝练回扣核心因果命题、点明理论边界与现实战略意涵，删去与前文经验章节重复的事实铺陈。',
      });
    }
  }

  const absZhWords = fm.abstract_zh ? countAcademicWords(fm.abstract_zh) : 0;
  const absEnWords = fm.abstract_en ? countAcademicWords(fm.abstract_en) : 0;

  if (input.journal.language === 'zh') {
    if (!fm.abstract_zh?.trim()) {
      issues.push({
        severity: 'warning',
        category: 'journal_compliance',
        code: 'missing_abstract_zh',
        section_key: null,
        message: '尚未填写中文摘要（abstract_zh），正式投稿前须补齐。',
        suggestion: '调用 update_project_metadata 写入 250–350 字客观第三人称中文摘要。',
      });
    } else {
      if (absZhWords < 150 || absZhWords > 450) {
        issues.push({
          severity: 'warning',
          category: 'journal_compliance',
          code: 'abstract_zh_length',
          section_key: null,
          message: `中文摘要当前约 ${absZhWords} 字，偏离 CSSCI 期刊常见区间（200–350 字）。`,
        });
      }
      if (/笔者|我们认为|本文试图探讨/.test(fm.abstract_zh)) {
        issues.push({
          severity: 'info',
          category: 'journal_compliance',
          code: 'abstract_self_reference',
          section_key: null,
          message: '中文摘要出现“笔者/我们认为/本文试图探讨”等主观自指表述，多数国关 C 刊要求摘要直陈核心命题与因果机制。',
        });
      }
    }

    if (fm.keywords_zh.length === 0) {
      issues.push({
        severity: 'warning',
        category: 'journal_compliance',
        code: 'missing_keywords_zh',
        section_key: null,
        message: '尚未填写中文关键词（keywords_zh）。',
        suggestion: '调用 update_project_metadata 补充 3–5 个反映核心变量、机制与经验域的中文关键词。',
      });
    } else if (fm.keywords_zh.length < 3 || fm.keywords_zh.length > 6) {
      issues.push({
        severity: 'warning',
        category: 'journal_compliance',
        code: 'keywords_zh_count',
        section_key: null,
        message: `当前中文关键词为 ${fm.keywords_zh.length} 个（国内 C 刊标准通常为 3–5 个）。`,
      });
    }

    if (!fm.title_en?.trim() || !fm.abstract_en?.trim() || fm.keywords_en.length === 0) {
      issues.push({
        severity: 'info',
        category: 'journal_compliance',
        code: 'missing_en_front_matter',
        section_key: null,
        message: '英文标题 / 英文摘要 / 英文关键词尚未配齐（《世界经济与政治》《外交评论》《国际政治科学》等刊投稿通常要求附英文题要）。',
        suggestion: '定稿导出前可用 update_project_metadata 一并补齐 title_en、abstract_en 与 keywords_en。',
      });
    }
  } else {
    // 英文期刊
    if (!fm.abstract_en?.trim() && !fm.abstract_zh?.trim()) {
      issues.push({
        severity: 'warning',
        category: 'journal_compliance',
        code: 'missing_abstract_en',
        section_key: null,
        message: '目标期刊为英文刊，尚未填写英文摘要（abstract_en）。',
        suggestion: '调用 update_project_metadata 补充 120–250 词英文摘要与 keywords_en。',
      });
    } else if (absEnWords > 0 && (absEnWords < 90 || absEnWords > 280)) {
      issues.push({
        severity: 'warning',
        category: 'journal_compliance',
        code: 'abstract_en_length',
        section_key: null,
        message: `英文摘要当前约 ${absEnWords} 词，偏离 SSCI 期刊常见区间（120–250 词）。`,
      });
    }
    if (fm.keywords_en.length === 0) {
      issues.push({
        severity: 'warning',
        category: 'journal_compliance',
        code: 'missing_keywords_en',
        section_key: null,
        message: '目标期刊为英文刊，尚未填写英文关键词（keywords_en）。',
      });
    }
  }

  if (!input.journal.has_profile) {
    issues.push({
      severity: 'info',
      category: 'journal_compliance',
      code: 'journal_profile_missing',
      section_key: null,
      message: `主投期刊《${input.journal.name ?? '未定'}》尚无期刊风格档案，本次按通用 ${input.journal.language === 'en' ? 'SSCI' : 'CSSCI'} 国关规范体检。`,
    });
  }

  // 7. 跨节术语一致性检查
  const frontText = [fm.title, fm.abstract_zh ?? '', fm.keywords_zh.join(' ')].join('\n');
  const draftedSections = input.sections
    .filter((s) => s.status !== 'missing')
    .map((s) => ({ section_key: s.section_key, heading: s.heading, content_md: s.content_md }));
  const termConsistency = checkTermConsistency(draftedSections, frontText, input.core_concepts);

  for (const vc of termConsistency.variant_conflicts) {
    const desc = vc.variants.map((v) => `「${v.term}」（${v.count} 次，见 ${v.sections.join('/')}）`).join(' vs. ');
    issues.push({
      severity: 'warning',
      category: 'term_consistency',
      code: 'terminology_variant_conflict',
      section_key: null,
      message: `检测到跨节同义概念/译名混用：${desc}。`,
      suggestion: vc.note,
    });
  }

  const missingCore = termConsistency.core_concepts.filter((c) => c.missing);
  if (missingCore.length > 0) {
    issues.push({
      severity: 'warning',
      category: 'term_consistency',
      code: 'core_concept_missing_in_body',
      section_key: null,
      message: `题卡/论证框架界定的核心概念或变量在正文中未原词出现：${missingCore.map((c) => `「${c.concept}」`).join('、')}。`,
      suggestion: '核查正文中是否悄然更换了核心变量命名，保持题卡—理论框架—经验检验的概念前后一致。',
    });
  }

  // 8. P5.7 统稿级跨节论证靶点闭合、分刊章节篇幅配比、核心概念漂移与证据效力过载体检（仅在统稿阶段运行，零硬阻断）
  const coherenceEvMap = new Map<string, CoherenceEvidenceBinding>();
  for (const e of input.evidence) {
    let effTier: string | null = null;
    if (input.trusted_sources && input.trusted_sources.length > 0) {
      const urls = [...new Set([...extractUrlsFromText(e.source_citation), ...(e.bib_url?.trim() ? [e.bib_url.trim()] : [])])];
      for (const u of urls) {
        const evaluated = evaluateUrlAgainstWhitelist(u, input.trusted_sources);
        if (evaluated.effective_tier) {
          effTier = evaluated.effective_tier;
          break;
        }
      }
    }
    coherenceEvMap.set(e.code.toUpperCase(), {
      code: e.code.toUpperCase(),
      kind: e.kind,
      status: e.status,
      source_citation: e.source_citation,
      claim_or_summary: e.claim_or_summary ?? null,
      effective_tier: effTier,
    });
  }

  const wordMap = new Map(sectionBreakdown.map((b) => [b.section_key, b.word_count]));
  const macroCoherence = runMacroManuscriptCoherenceAudit({
    sections: input.sections
      .filter((s) => s.status !== 'missing')
      .map((s) => ({
        section_key: s.section_key,
        heading: s.heading,
        section_type: s.section_type,
        content_md: s.content_md,
        word_count: wordMap.get(s.section_key),
      })),
    core_concepts: input.core_concepts,
    argument_spec: input.macro_argument_spec,
    section_share_baseline: input.section_share_baseline,
    evidence_by_code: coherenceEvMap,
  });

  for (const adv of macroCoherence.advisories) {
    const cat: LintCategory =
      adv.kind === 'section_proportion'
        ? 'journal_compliance'
        : adv.kind === 'concept_drift'
          ? 'term_consistency'
          : 'argument_coherence';
    issues.push({
      severity: adv.severity,
      category: cat,
      code: adv.code,
      section_key: adv.section_key,
      message: adv.message,
      suggestion: adv.suggestion,
    });
  }

  // 排序：blocker → warning → info
  const sevRank: Record<LintSeverity, number> = { blocker: 0, warning: 1, info: 2 };
  issues.sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);

  const blockerCount = issues.filter((i) => i.severity === 'blocker').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  const infoCount = issues.filter((i) => i.severity === 'info').length;
  const approvedSecCount = input.sections.filter((s) => s.status === 'approved').length;
  const draftSecCount = input.sections.filter((s) => s.status === 'draft').length;
  const missingSecCount = input.sections.filter((s) => s.status === 'missing').length;

  const passed = blockerCount === 0;
  const readyForExport =
    passed && input.outline_exists && input.sections.length > 0 && missingSecCount === 0 && draftSecCount === 0;

  const metrics: ManuscriptLintResult['metrics'] = {
    total_body_words: totalBodyWords,
    abstract_zh_words: absZhWords,
    abstract_en_words: absEnWords,
    target_word_budget: targetWordBudget,
    section_count: input.sections.length,
    approved_section_count: approvedSecCount,
    draft_section_count: draftSecCount,
    missing_section_count: missingSecCount,
    cited_evidence_count: allCitedCodesOrdered.length,
    verified_cited_count: verifiedCitedCount,
    external_cited_count: externalCitedCount,
    open_gap_count: openGaps.length,
  };

  const reportMd = renderLintReportMd({
    title: fm.title,
    journalName: input.journal.name,
    citationMode: input.journal.citation_mode,
    passed,
    readyForExport,
    blockerCount,
    warningCount,
    infoCount,
    metrics,
    sectionBreakdown,
    issues,
  });

  return {
    passed,
    ready_for_export: readyForExport,
    blocker_count: blockerCount,
    warning_count: warningCount,
    info_count: infoCount,
    metrics,
    citation_mode: input.journal.citation_mode,
    section_breakdown: sectionBreakdown,
    term_consistency: termConsistency,
    macro_coherence: macroCoherence,
    ...(input.style_evaluations
      ? {
          style_comparison: input.sections
            .filter((sec) => input.style_evaluations![sec.section_key])
            .map((sec) => {
              const e = input.style_evaluations![sec.section_key]!;
              return {
                section_key: sec.section_key,
                heading: sec.heading,
                section_type: sec.section_type,
                metrics: e.metrics,
                baseline: e.baseline_summary,
                warnings: e.warnings,
                hints: e.hints,
                triggered_rule_ids: e.triggered_rule_ids,
                disclosed_overrides: e.hints.filter((h) => h.includes('已声明豁免')),
              };
            }),
        }
      : {}),
    issues,
    report_md: reportMd,
  };
}

function renderLintReportMd(r: {
  title: string;
  journalName: string | null;
  citationMode: ResolvedCitationMode;
  passed: boolean;
  readyForExport: boolean;
  blockerCount: number;
  warningCount: number;
  infoCount: number;
  metrics: ManuscriptLintResult['metrics'];
  sectionBreakdown: ManuscriptLintResult['section_breakdown'];
  issues: LintIssue[];
}): string {
  const lines: string[] = [
    `# 全稿统稿体检报告：《${r.title}》`,
    '',
    `- **主投期刊**：${r.journalName ? `《${r.journalName}》` : '（未定）'}`,
    `- **匹配引注体例**：${r.citationMode.label}`,
    `- **体检结论**：${r.passed ? (r.readyForExport ? '通过（各节已认可，具备导出条件）' : '无硬性阻断项（仍有待认可草稿或建议优化项）') : `未通过（含 ${r.blockerCount} 项硬性阻断错误，须先修复）`}`,
    `- **正文字数**：${r.metrics.total_body_words} 字${r.metrics.target_word_budget ? ` / 预算 ${r.metrics.target_word_budget} 字` : ''}｜中文摘要 ${r.metrics.abstract_zh_words} 字`,
    `- **章节进度**：已认可 ${r.metrics.approved_section_count}/${r.metrics.section_count} 节（草稿 ${r.metrics.draft_section_count}，未写 ${r.metrics.missing_section_count}）`,
    `- **引证统计**：正文实引 ${r.metrics.cited_evidence_count} 条证据（库内已核验 ${r.metrics.verified_cited_count} 条，外部来源 ${r.metrics.external_cited_count} 条，未决缺口 ${r.metrics.open_gap_count} 条）`,
    '',
    '## 一、各节篇幅与引证分布',
    '',
    '| 章节键 | 标题 | 状态 | 实测字数 | 预算 | 偏差 | 引用证据 |',
    '|---|---|---|---:|---:|---:|---|',
  ];

  for (const s of r.sectionBreakdown) {
    const st = s.status === 'approved' ? `已认可 v${s.version}${s.stale ? ' (陈旧)' : ''}` : s.status === 'draft' ? `草稿 v${s.version}` : '未撰写';
    const dev = s.deviation_pct === null ? '—' : `${s.deviation_pct > 0 ? `+${s.deviation_pct}` : s.deviation_pct}%`;
    lines.push(
      `| ${s.section_key} | ${s.heading} | ${st} | ${s.word_count} | ${s.word_budget} | ${dev} | ${s.cited_codes.join(', ') || '—'} |`,
    );
  }

  lines.push('', `## 二、问题清单（阻断 ${r.blockerCount}｜警告 ${r.warningCount}｜提示 ${r.infoCount}）`, '');
  if (r.issues.length === 0) {
    lines.push('- 未发现任何阻断项、警告或术语冲突。');
  } else {
    for (const it of r.issues) {
      const tag = it.severity === 'blocker' ? '[阻断]' : it.severity === 'warning' ? '[警告]' : '[提示]';
      const loc = it.section_key ? `（${it.section_key}）` : '';
      lines.push(`- **${tag}**${loc}${it.message}${it.suggestion ? ` —— *建议：${it.suggestion}*` : ''}`);
    }
  }

  return lines.join('\n');
}
