import { countAcademicWords } from '../domain/draft-checks';
import {
  runMacroManuscriptCoherenceAudit,
  type JournalWordLengthBaseline,
  type MacroArgumentSpec,
  type MacroCoherenceReport,
} from '../domain/manuscript-coherence';
import { hasAiSearchTrackingParam } from './sources';
import {
  countChars,
  extractAnchorTermsFromTexts,
  extractSubstantiveMarkers,
  guessSectionType,
  measureSyntacticAndCausalDensity,
  normalizeForStyle,
  splitParagraphs,
} from '../domain/style-detectors';
import { clip, parseJson } from '../lib/util';
import type { SectionType } from '../shared/constants';
import { SECTION_LABELS, SECTION_TYPES } from '../shared/constants';
import { findJournalByName } from './journals';
import { getWritingProject } from './projects';
import {
  buildSectionArchitectureBlueprint,
  loadJournalSectionShareBaseline,
  loadJournalWordLengthBaseline,
} from './section-architecture';
import { evaluateDraftStyle, loadProjectAcademicAnchors } from './style-memory';
import { DomainValidationError } from './theory';

export interface RelaySectionInput {
  section_key: string;
  heading: string;
  section_type: SectionType;
  content_md: string;
}

export interface RelayHeadingSkeletonItem {
  level: 1 | 2 | 3;
  heading: string;
  section_key: string;
}

export interface RelayOriginalFootnotesInventory {
  total_detected: number;
  zh_count: number;
  ru_count: number;
  en_count: number;
  tracking_url_count: number;
  samples: string[];
  inheritance_mandate: string;
}

export interface RelayRedundancyHit {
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
  suggestion: string;
}

export interface RelayCoherenceGap {
  kind: 'topic_jump' | 'mechanical_openers' | 'unfinished_tail';
  section_key: string;
  heading: string;
  location: string;
  detail: string;
  suggestion: string;
}

export interface RelaySectionDiagnosis {
  section_key: string;
  heading: string;
  section_type: SectionType;
  section_label: string;
  word_count: number;
  paragraph_count: number;
  syntactic_density: {
    avg_sentence_chars: number;
    target_p50_sentence_chars: number;
    short_fragment_ratio: number;
    causal_mediation_count: number;
    subordinate_clause_count: number;
    rhythm_assessment: string;
  };
  extracted_locks: {
    evidence_codes: string[];
    core_concepts: string[];
    designators: string[];
    ruling_out_clauses: string[];
    boundary_clauses: string[];
  };
  style_warnings: string[];
  style_hints: string[];
}

export interface RelayDiagnosisReport {
  overview: {
    project_id: string | null;
    target_journal: string | null;
    section_count: number;
    total_paragraphs: number;
    total_academic_words: number;
    has_unfinished_tail: boolean;
    total_style_warnings: number;
    redundancy_pairs_found: number;
    coherence_gaps_found: number;
  };
  journal_word_baseline: JournalWordLengthBaseline;
  original_heading_skeleton: {
    headings: RelayHeadingSkeletonItem[];
    preservation_mandate: string;
  };
  original_footnotes_inventory: RelayOriginalFootnotesInventory;
  global_concept_pool: string[];
  sections: RelaySectionDiagnosis[];
  cross_section_redundancies: RelayRedundancyHit[];
  coherence_and_transition_gaps: RelayCoherenceGap[];
  macro_coherence: MacroCoherenceReport;
  relay_workflow_guidance: string[];
}

const HEADING_LINE_RE =
  /^(?:#{1,3}\s+(.+)|([一二三四五六七八九十]+、\s*.+)|((?:引言|导论|问题的提出|文献综述|理论框架|分析框架|研究设计|结语|结论|余论)(?:[：:\s].*)?))$/;

const MAX_RELAY_SECTIONS = 36;
const MAX_RELAY_PAIRWISE_PARAS = 150;
const TERMINAL_PUNCT_RE = /[。！？!?．.；;）)\]］】”"」』’']$/;

const PIVOT_OPENER_RE =
  /^(?:然而|但|不过|与此同时|在此基础上|与上述|相较而言|进一步看|从|就|在|围绕|针对|伴随|随着|尽管|虽然|固然|受制于|依托|除|这一|上述|由此|因此|可见)/;

const MECHANICAL_ENUM_OPENER_RE = /^(?:第一[，,、]|第二[，,、]|第三[，,、]|第四[，,、]|首先[，,、]|其次[，,、]|再次[，,、]|最后[，,、]|其一[，,、]|其二[，,、]|一是|二是|三是)/;

function isRelayHeadingLine(trimmed: string): boolean {
  if (!trimmed || trimmed.length > 64) return false;
  if (/^>/.test(trimmed) || /^[-*+]\s+/.test(trimmed) || /^\|/.test(trimmed)) return false;
  if (/[。！？!?；;]$/.test(trimmed)) return false;
  return HEADING_LINE_RE.test(trimmed);
}

function parseRawMarkdownIntoSections(rawMd: string): RelaySectionInput[] {
  const lines = rawMd.replace(/\r\n/g, '\n').split('\n');
  const buckets: { heading: string; lines: string[] }[] = [];
  let current: { heading: string; lines: string[] } | null = null;
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      if (!current) current = { heading: '引言', lines: [] };
      current.lines.push(line);
      continue;
    }
    const m = !inFence ? HEADING_LINE_RE.exec(trimmed) : null;
    if (m && isRelayHeadingLine(trimmed)) {
      const heading = (m[1] ?? m[2] ?? m[3] ?? trimmed).replace(/^#+\s*/, '').trim();
      if (current && current.lines.join('\n').trim().length > 0) {
        buckets.push(current);
      } else if (current && current.heading && current.heading !== '引言') {
        // 误切出的空标题行回灌为正文，避免短句“一、……”被吞掉
        if (!buckets.length) buckets.push({ heading: '引言', lines: [current.heading] });
        else buckets[buckets.length - 1]!.lines.push(current.heading);
      }
      current = { heading, lines: [] };
      continue;
    }
    if (!current) {
      if (!trimmed) continue;
      current = { heading: '引言', lines: [] };
    }
    current.lines.push(line);
  }
  if (current && current.lines.join('\n').trim().length > 0) {
    buckets.push(current);
  } else if (current && current.heading && current.lines.join('\n').trim().length === 0 && current.heading !== '引言') {
    if (!buckets.length) buckets.push({ heading: '引言', lines: [current.heading] });
    else buckets[buckets.length - 1]!.lines.push(current.heading);
  }

  if (buckets.length === 0 && rawMd.trim()) {
    buckets.push({ heading: '正文', lines: [rawMd.trim()] });
  }

  if (buckets.length > MAX_RELAY_SECTIONS) {
    const kept = buckets.slice(0, MAX_RELAY_SECTIONS - 1);
    const overflow = buckets.slice(MAX_RELAY_SECTIONS - 1);
    kept.push({
      heading: overflow[0]?.heading ?? '其余章节',
      lines: overflow.flatMap((b) => [b.heading, ...b.lines]),
    });
    buckets.length = 0;
    buckets.push(...kept);
  }

  return buckets.map((b, idx) => {
    const total = buckets.length;
    let guessed = guessSectionType(b.heading) as SectionType;
    if (!(SECTION_TYPES as readonly string[]).includes(guessed)) guessed = 'case_tracing';
    if (idx === 0 && total >= 3 && guessed === 'case_tracing' && /引言|问题|背景|缘起/.test(b.heading)) {
      guessed = 'introduction';
    }
    if (idx === total - 1 && total >= 3 && /结语|结论|余论|思考|展望/.test(b.heading)) {
      guessed = 'conclusion';
    }
    return {
      section_key: `s${idx + 1}`,
      heading: b.heading,
      section_type: guessed,
      content_md: b.lines.join('\n').trim(),
    };
  });
}

function charTrigrams(text: string): Set<string> {
  const clean = text.replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, '');
  const set = new Set<string>();
  for (let i = 0; i + 3 <= clean.length; i++) {
    set.add(clean.slice(i, i + 3));
  }
  return set;
}

function contentBigrams(text: string): Set<string> {
  const clean = text.replace(/[^\u4e00-\u9fff]/g, '');
  const stop = new Set(['的是', '是在', '这一', '一种', '一个', '以及', '及其', '可以', '能够', '通过', '对于', '关于', '成为', '具有']);
  const set = new Set<string>();
  for (let i = 0; i + 2 <= clean.length; i++) {
    const bg = clean.slice(i, i + 2);
    if (!stop.has(bg)) set.add(bg);
  }
  return set;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (large.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * 半成品接力精修全篇诊断：
 * 支持对项目内已导入的各分节草稿（或直接粘贴的全篇半成品 Markdown）一次性执行：
 * 1) 反向提取全稿与各节实质学术锚点（概念锁、文号限定、因果命题、排他与边界）；
 * 2) 跨章节与跨段落论述重复扫描（3-gram 相似度 + 核心学理概念重叠）；
 * 3) 段落衔接断层、机械连接词堆叠与结尾未完扫描；
 * 4) 对照目标期刊 + 库内核心期刊基线的逐节文风与复句厚度评估。
 */
export async function diagnoseRelayManuscript(
  db: D1Database,
  input: {
    project_id?: string | null;
    raw_markdown?: string | null;
    journal?: string | null;
    journal_id?: string | null;
  },
): Promise<RelayDiagnosisReport> {
  let journalId = input.journal_id ?? null;
  let journalName: string | null = null;
  let journalLang: 'zh' | 'en' = 'zh';
  const projectId = input.project_id?.trim() || null;

  if (projectId) {
    const proj = await getWritingProject(db, projectId);
    if (!proj) throw new DomainValidationError('not_found', `写作项目 ${projectId} 不存在。`);
    if (!journalId) journalId = proj.target_journal_ids[0] ?? null;
  }
  if (!journalId && input.journal?.trim()) {
    const j = await findJournalByName(db, input.journal.trim());
    if (!j) throw new DomainValidationError('journal_not_found', `未找到期刊“${input.journal}”。`);
    journalId = j.id;
    journalName = j.name_zh;
    journalLang = j.language;
  }
  if (journalId && !journalName) {
    const j = await db
      .prepare('SELECT name_zh, language FROM journals WHERE id = ?')
      .bind(journalId)
      .first<{ name_zh: string; language: 'zh' | 'en' }>();
    journalName = j?.name_zh ?? null;
    if (j?.language) journalLang = j.language;
  }

  let sections: RelaySectionInput[] = [];
  if (input.raw_markdown?.trim()) {
    sections = parseRawMarkdownIntoSections(input.raw_markdown.trim().slice(0, 200_000));
  } else if (projectId) {
    const outlineRow = await db
      .prepare(
        `SELECT content_json FROM project_artifacts
         WHERE project_id = ? AND kind = 'outline' AND status NOT IN ('rejected', 'superseded')
         ORDER BY CASE status WHEN 'approved' THEN 0 ELSE 1 END, version DESC LIMIT 1`,
      )
      .bind(projectId)
      .first<{ content_json: string }>();
    const outlineSecs = outlineRow
      ? (parseJson<Record<string, unknown>>(outlineRow.content_json, {}).sections as Record<string, unknown>[] | undefined) ?? []
      : [];
    const orderMap = new Map<string, { idx: number; heading: string; section_type: SectionType }>();
    outlineSecs.forEach((s, idx) => {
      const k = typeof s.section_key === 'string' ? s.section_key : '';
      const rawSt = typeof s.section_type === 'string' ? s.section_type : '';
      const st: SectionType = (SECTION_TYPES as readonly string[]).includes(rawSt)
        ? (rawSt as SectionType)
        : (guessSectionType(String(s.heading ?? '')) as SectionType);
      if (k) orderMap.set(k, { idx, heading: String(s.heading ?? k), section_type: st });
    });

    const { results: draftRows } = await db
      .prepare(
        `SELECT section_key, version, status, content_md, content_json
         FROM project_artifacts
         WHERE project_id = ? AND kind = 'section_draft' AND status NOT IN ('rejected', 'superseded')
         ORDER BY CASE status WHEN 'approved' THEN 0 ELSE 1 END, version DESC`,
      )
      .bind(projectId)
      .all<{ section_key: string | null; version: number; status: string; content_md: string; content_json: string }>();

    const seenKeys = new Set<string>();
    const loaded: (RelaySectionInput & { order: number })[] = [];
    for (const r of draftRows) {
      const k = r.section_key ?? '';
      if (!k || seenKeys.has(k)) continue;
      seenKeys.add(k);
      const cj = parseJson<Record<string, unknown>>(r.content_json, {});
      const meta = orderMap.get(k);
      const heading = String(cj.heading ?? meta?.heading ?? k);
      const st = meta?.section_type ?? (guessSectionType(heading) as SectionType);
      loaded.push({
        section_key: k,
        heading,
        section_type: (SECTION_TYPES as readonly string[]).includes(st) ? st : 'case_tracing',
        content_md: r.content_md,
        order: meta?.idx ?? 999,
      });
    }
    loaded.sort((a, b) => a.order - b.order || a.section_key.localeCompare(b.section_key));
    sections = loaded.map(({ order: _o, ...rest }) => rest);
    if (sections.length > MAX_RELAY_SECTIONS) {
      const overflow = sections.slice(MAX_RELAY_SECTIONS - 1);
      sections = [
        ...sections.slice(0, MAX_RELAY_SECTIONS - 1),
        {
          ...overflow[0]!,
          heading: overflow[0]!.heading,
          content_md: overflow.map((s) => `${s.heading}\n${s.content_md}`).join('\n\n'),
        },
      ];
    }
  }

  if (sections.length === 0) {
    throw new DomainValidationError(
      'empty_manuscript',
      '未找到可诊断的正文内容：请传入 raw_markdown（待接力半成品全文）或已保存分节草稿的 project_id。',
    );
  }

  // 构建全局核心概念池（兼顾项目锚点与原稿各节文本）
  const anchorSeed = projectId ? await loadProjectAcademicAnchors(db, projectId) : null;
  const globalConceptPool = [
    ...new Set([
      ...(anchorSeed?.concept_pool ?? []),
      ...extractAnchorTermsFromTexts(sections.map((s) => s.content_md.slice(0, 5000))),
    ]),
  ].slice(0, 90);

  const sectionDiagnoses: RelaySectionDiagnosis[] = [];
  const allParas: {
    section_key: string;
    heading: string;
    para_idx: number;
    text: string;
    trigrams: Set<string>;
    concepts: string[];
  }[] = [];
  const coherenceGaps: RelayCoherenceGap[] = [];

  for (let sIdx = 0; sIdx < sections.length; sIdx++) {
    const sec = sections[sIdx]!;
    const paras = splitParagraphs(normalizeForStyle(sec.content_md)).filter((p) => countChars(p) >= 20);
    const words = countAcademicWords(sec.content_md);
    const density = measureSyntacticAndCausalDensity(sec.content_md);
    const markers = extractSubstantiveMarkers(sec.content_md, globalConceptPool);

    const [styleEval, arch] = await Promise.all([
      evaluateDraftStyle(db, {
        md: sec.content_md,
        ctx: { journal_id: journalId, section_type: sec.section_type, language: journalLang, project_id: projectId },
      }),
      buildSectionArchitectureBlueprint(db, {
        journal_id: journalId,
        journal_name: journalName,
        section_type: sec.section_type,
        language: journalLang,
      }),
    ]);

    const targetP50 = arch.paragraph_arc.rhythm_baseline.avg_sentence_chars_p50;
    let rhythmAssessment = '句法复句密度与目标刊基线匹配';
    if (density.sentence_count >= 3 && density.avg_sentence_chars < Math.max(22, targetP50 * 0.65) && density.short_fragment_ratio >= 0.4) {
      rhythmAssessment = `偏碎浅（句均 ${density.avg_sentence_chars} 字，低于基线 ${targetP50} 字，短碎句占 ${Math.round(density.short_fragment_ratio * 100)}%）：建议合并平铺短句为带条件限定与因果传导的学术复句`;
    } else if (density.sentence_count >= 3 && density.causal_mediation_count + density.subordinate_clause_count === 0) {
      rhythmAssessment = '因果传导与条件限定从句偏弱：建议按四步段落弧线补强“何以如此”的机制连接';
    }

    sectionDiagnoses.push({
      section_key: sec.section_key,
      heading: sec.heading,
      section_type: sec.section_type,
      section_label: SECTION_LABELS[sec.section_type] ?? sec.section_type,
      word_count: words,
      paragraph_count: paras.length,
      syntactic_density: {
        avg_sentence_chars: density.avg_sentence_chars,
        target_p50_sentence_chars: targetP50,
        short_fragment_ratio: density.short_fragment_ratio,
        causal_mediation_count: density.causal_mediation_count,
        subordinate_clause_count: density.subordinate_clause_count,
        rhythm_assessment: rhythmAssessment,
      },
      extracted_locks: {
        evidence_codes: markers.evidence_codes,
        core_concepts: [...new Set([...markers.matched_concepts, ...markers.quoted_concepts])].slice(0, 18),
        designators: markers.designators,
        ruling_out_clauses: markers.ruling_out_clauses,
        boundary_clauses: markers.boundary_clauses,
      },
      style_warnings: styleEval.warnings,
      style_hints: styleEval.hints,
    });

    // 收集段落供跨节重复检测，并检查段间衔接
    let consecutiveEnumOpeners = 0;
    for (let pIdx = 0; pIdx < paras.length; pIdx++) {
      const pText = paras[pIdx]!;
      if (countChars(pText) >= 45) {
        const pConcepts = globalConceptPool.filter((c) => c.length >= 4 && pText.includes(c));
        allParas.push({
          section_key: sec.section_key,
          heading: sec.heading,
          para_idx: pIdx + 1,
          text: pText,
          trigrams: charTrigrams(pText),
          concepts: pConcepts,
        });
      }

      if (MECHANICAL_ENUM_OPENER_RE.test(pText)) {
        consecutiveEnumOpeners++;
        if (consecutiveEnumOpeners >= 2) {
          coherenceGaps.push({
            kind: 'mechanical_openers',
            section_key: sec.section_key,
            heading: sec.heading,
            location: `第 ${pIdx}–${pIdx + 1} 段`,
            detail: `相邻自然段连续以序号或“首先/其次”机械起首（「${clip(pText, 26)}」）`,
            suggestion: '改用上一句未决约束回指或阶段性实质机制命题直接起段。',
          });
        }
      } else {
        consecutiveEnumOpeners = 0;
      }

      if (pIdx > 0) {
        const prevP = paras[pIdx - 1]!;
        if (countChars(prevP) >= 38 && countChars(pText) >= 38) {
          const prevBg = contentBigrams(prevP);
          const currBg = contentBigrams(pText);
          let shared = 0;
          for (const bg of currBg) {
            if (prevBg.has(bg)) {
              shared++;
              if (shared >= 2) break;
            }
          }
          if (shared === 0 && !PIVOT_OPENER_RE.test(pText)) {
            coherenceGaps.push({
              kind: 'topic_jump',
              section_key: sec.section_key,
              heading: sec.heading,
              location: `第 ${pIdx} 段 → 第 ${pIdx + 1} 段`,
              detail: `相邻两段零核心词回指且无转折/递进衔接钩子（后段起首：「${clip(pText, 30)}」）`,
              suggestion: '在前段末句点出传导后果，或在后段首句以条件状语承接前段主语/约束。',
            });
          }
        }
      }
    }

    // 检查末尾未完成或待续痕迹
    const rawTrimmed = sec.content_md.trim();
    const isLastSection = sIdx === sections.length - 1;
    const hasTodoMarker = /(?:TODO|待补|待续|未完|【待|……$|\.\.\.$)/i.test(rawTrimmed);
    const missingTerminalPunct = rawTrimmed.length > 0 && !TERMINAL_PUNCT_RE.test(rawTrimmed) && !/\d$/.test(rawTrimmed);
    if (hasTodoMarker || missingTerminalPunct || (isLastSection && words < 450)) {
      coherenceGaps.push({
        kind: 'unfinished_tail',
        section_key: sec.section_key,
        heading: sec.heading,
        location: isLastSection ? '全文收尾章节' : `${sec.section_key} 末尾`,
        detail:
          hasTodoMarker || missingTerminalPunct
            ? `段落末尾存在未收束痕迹或非完整句结尾（「……${rawTrimmed.slice(-32)}」）`
            : `末节（${sec.heading}）仅约 ${words} 字，结语学术回扣与战略限度/理论外推尚未充分展开`,
        suggestion: isLastSection
          ? '按结语四步弧线补足“核心因果命题回扣 → 中层理论边际贡献与边界 → 现实战略限度与中国学者视角意涵”。'
          : '补全未完句段并增设向下一节过渡的逻辑钩子。',
      });
    }
  }

  // 跨节与非相邻段落重复论述扫描：超长稿件只保留最长段落，避免 O(N^2) 拖垮 Worker CPU
  const parasForPairwise =
    allParas.length <= MAX_RELAY_PAIRWISE_PARAS
      ? allParas
      : [...allParas].sort((a, b) => countChars(b.text) - countChars(a.text)).slice(0, MAX_RELAY_PAIRWISE_PARAS);
  const redundancies: RelayRedundancyHit[] = [];
  for (let i = 0; i < parasForPairwise.length; i++) {
    for (let j = i + 1; j < parasForPairwise.length; j++) {
      const A = parasForPairwise[i]!;
      const B = parasForPairwise[j]!;
      if (A.section_key === B.section_key && Math.abs(A.para_idx - B.para_idx) < 2) continue;

      const triSim = jaccard(A.trigrams, B.trigrams);
      const setBConcepts = new Set(B.concepts);
      const sharedConcepts = A.concepts.filter((c) => setBConcepts.has(c));
      const conceptOverlapRatio =
        A.concepts.length && B.concepts.length ? sharedConcepts.length / Math.min(A.concepts.length, B.concepts.length) : 0;
      const combined = Math.round((triSim * 0.7 + conceptOverlapRatio * 0.3) * 100) / 100;

      if (triSim >= 0.24 || (triSim >= 0.16 && sharedConcepts.length >= 3 && combined >= 0.32)) {
        redundancies.push({
          section_a: A.section_key,
          heading_a: A.heading,
          paragraph_index_a: A.para_idx,
          preview_a: clip(A.text, 85),
          section_b: B.section_key,
          heading_b: B.heading,
          paragraph_index_b: B.para_idx,
          preview_b: clip(B.text, 85),
          similarity_score: combined,
          shared_concepts: sharedConcepts.slice(0, 6),
          suggestion:
            A.section_key === B.section_key
              ? '同节前后段重复铺陈同一判断：建议合并重复背景，前处立论、后处只推进新证据或新机制环节。'
              : '跨章节论述重复：建议前节聚焦概念/机制定位，后节删去重复背景铺垫、直接切入阶段性增量事实与深层限度。',
        });
      }
    }
  }
  redundancies.sort((a, b) => b.similarity_score - a.similarity_score);
  const topRedundancies = redundancies.slice(0, 12);

  const totalWords = sectionDiagnoses.reduce((acc, s) => acc + s.word_count, 0);
  const totalParas = sectionDiagnoses.reduce((acc, s) => acc + s.paragraph_count, 0);
  const totalWarnings = sectionDiagnoses.reduce((acc, s) => acc + s.style_warnings.length, 0);
  const hasUnfinishedTail = coherenceGaps.some((g) => g.kind === 'unfinished_tail');

  const [sectionShareBaseline, journalWordBaseline, attachmentRows, evidenceRows] = await Promise.all([
    loadJournalSectionShareBaseline(db, {
      journal_id: journalId,
      journal_name: journalName,
    }),
    loadJournalWordLengthBaseline(db, {
      journal_id: journalId,
      journal_name: journalName,
      language: journalLang,
    }),
    projectId
      ? db
          .prepare('SELECT filename, substr(extracted_text, 1, 120000) AS extracted_text FROM project_attachments WHERE project_id = ? ORDER BY created_at ASC LIMIT 4')
          .bind(projectId)
          .all<{ filename: string; extracted_text: string | null }>()
          .catch(() => ({ results: [] as { filename: string; extracted_text: string | null }[] }))
      : Promise.resolve({ results: [] as { filename: string; extracted_text: string | null }[] }),
    projectId
      ? db
          .prepare("SELECT source_citation FROM evidence_items WHERE project_id = ? AND status != 'needs_user' AND source_citation IS NOT NULL LIMIT 200")
          .bind(projectId)
          .all<{ source_citation: string | null }>()
          .catch(() => ({ results: [] as { source_citation: string | null }[] }))
      : Promise.resolve({ results: [] as { source_citation: string | null }[] }),
  ]);

  // 提取原稿一、二、三级标题骨架（提醒接力精修默认保留原题与标题骨架，不强加 AI 二元概念大帽子）
  const inferSemanticHeadingLevel = (h: string, fallback: 1 | 2 | 3 = 1): 1 | 2 | 3 => {
    const clean = h.replace(/^#+\s*/, '').trim();
    if (/^[（(][一二三四五六七八九十]+[)）]/.test(clean)) return 2;
    if (/^\d+[.、．]\s*\S+/.test(clean)) return 3;
    if (/^[一二三四五六七八九十]+、/.test(clean)) return 1;
    return fallback;
  };
  const headingSkeleton: RelayHeadingSkeletonItem[] = [];
  for (const sec of sections) {
    headingSkeleton.push({
      level: inferSemanticHeadingLevel(sec.heading, 1),
      heading: sec.heading,
      section_key: sec.section_key,
    });
    for (const rawLine of sec.content_md.split('\n')) {
      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.length > 72) continue;
      const mMd = /^(#{2,4})\s+(.+)$/.exec(trimmed);
      if (mMd) {
        const hashes = mMd[1]!.length;
        const hText = mMd[2]!.trim();
        const lvl: 1 | 2 | 3 = inferSemanticHeadingLevel(hText, hashes <= 2 ? 2 : 3);
        if (hText && hText !== sec.heading) {
          headingSkeleton.push({ level: lvl, heading: hText, section_key: sec.section_key });
        }
        continue;
      }
      if (/^[（(][一二三四五六七八九十]+[)）]\s*\S+/.test(trimmed) && !/[。！？!?；;]$/.test(trimmed)) {
        headingSkeleton.push({ level: 2, heading: trimmed, section_key: sec.section_key });
      } else if (/^\d+[.、．]\s*\S+/.test(trimmed) && trimmed.length <= 42 && !/[。！？!?；;]$/.test(trimmed)) {
        headingSkeleton.push({ level: 3, heading: trimmed, section_key: sec.section_key });
      }
    }
  }

  // 清点原稿或项目台账中的原始引注（中/俄/英三语识别 + AI 搜索追踪链接排查）
  const footnotePool: string[] = [];
  const rawSourcesToScan = [
    input.raw_markdown ?? '',
    ...sections.map((s) => s.content_md),
    ...(attachmentRows.results ?? []).map((a) => a.extracted_text ?? ''),
  ].filter(Boolean);
  const fnLineRe = /^(?:\[\^\d+\]:\s*(.+)|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]\s*(.+)|\[(\d{1,3})\]\s+(.+))$/;
  const seenFn = new Set<string>();
  for (const src of rawSourcesToScan) {
    for (const rawLine of src.split('\n')) {
      const t = rawLine.trim();
      if (t.length < 12 || t.length > 800) continue;
      const m = fnLineRe.exec(t);
      const body = (m?.[1] ?? m?.[2] ?? m?.[4] ?? '').trim();
      if (!body || seenFn.has(body)) continue;
      if (!/(?:\d{4}|http|第\s*\d+\s*页|pp?\.\s*\d+|《|“|"|[А-Яа-яЁё])/.test(body)) continue;
      seenFn.add(body);
      footnotePool.push(body);
    }
  }
  if (footnotePool.length === 0 && (evidenceRows.results ?? []).length > 0) {
    for (const r of evidenceRows.results ?? []) {
      const c = r.source_citation?.trim();
      if (c && !seenFn.has(c)) {
        seenFn.add(c);
        footnotePool.push(c);
      }
    }
  }
  let zhFn = 0;
  let ruFn = 0;
  let enFn = 0;
  let trackingUrlCount = 0;
  for (const fn of footnotePool) {
    if (/[А-Яа-яЁё]/.test(fn)) ruFn++;
    else if (/[\u4e00-\u9fff]/.test(fn)) zhFn++;
    else if (/[A-Za-z]/.test(fn)) enFn++;
    const urls = fn.match(/https?:\/\/[^\s)）\]>”"']+/gi) ?? [];
    if (urls.some((u) => hasAiSearchTrackingParam(u))) trackingUrlCount++;
  }

  const macroSpec: MacroArgumentSpec = {};
  if (anchorSeed?.argument) {
    const rawComp = anchorSeed.argument.competing_explanations;
    if (Array.isArray(rawComp)) {
      macroSpec.competing_explanations = rawComp
        .map((c) =>
          typeof c === 'string'
            ? c
            : c && typeof c === 'object'
              ? String((c as { explanation?: unknown }).explanation ?? '')
              : '',
        )
        .filter(Boolean);
    }
    const rawMech = anchorSeed.argument.mechanism;
    if (Array.isArray(rawMech)) {
      macroSpec.mechanism_steps = rawMech
        .map((m) =>
          typeof m === 'string'
            ? m
            : m && typeof m === 'object'
              ? String((m as { step?: unknown }).step ?? '')
              : '',
        )
        .filter(Boolean);
    }
    if (typeof anchorSeed.argument.scope_conditions === 'string') {
      macroSpec.scope_conditions = anchorSeed.argument.scope_conditions;
    } else if (Array.isArray(anchorSeed.argument.scope_conditions)) {
      macroSpec.scope_conditions = anchorSeed.argument.scope_conditions.map(String).join('；');
    }
  }

  const macroCoherence = runMacroManuscriptCoherenceAudit({
    sections: sections.map((s, idx) => ({
      section_key: s.section_key,
      heading: s.heading,
      section_type: s.section_type,
      content_md: s.content_md,
      word_count: sectionDiagnoses[idx]?.word_count,
    })),
    core_concepts: globalConceptPool.slice(0, 18),
    argument_spec: macroSpec,
    section_share_baseline: sectionShareBaseline,
  });

  return {
    overview: {
      project_id: projectId,
      target_journal: journalName,
      section_count: sectionDiagnoses.length,
      total_paragraphs: totalParas,
      total_academic_words: totalWords,
      has_unfinished_tail: hasUnfinishedTail,
      total_style_warnings: totalWarnings,
      redundancy_pairs_found: topRedundancies.length,
      coherence_gaps_found: coherenceGaps.length,
    },
    journal_word_baseline: journalWordBaseline,
    original_heading_skeleton: {
      headings: headingSkeleton.slice(0, 48),
      preservation_mandate:
        '接力改稿默认优先保留原作者题目（或仅作平实化微调，严禁擅自冠以“XX与XX：”预设二元对立概念大帽子）及原有一、二、三级标题骨架，仅对表述不准确、层级缺失或序号不统一的小标题作局部微调。',
    },
    original_footnotes_inventory: {
      total_detected: footnotePool.length,
      zh_count: zhFn,
      ru_count: ruFn,
      en_count: enFn,
      tracking_url_count: trackingUrlCount,
      samples: footnotePool.slice(0, 5).map((f) => clip(f, 140)),
      inheritance_mandate:
        '原稿已有的准确中/俄/英一手文献与学术引注必须优先继承并按目标期刊注释体例（含再次引用短注与访问日期规范）统一格式化；若核查发现原注页码、译名、链接追踪参数或可公开核验范围存在出入，应在保留或修正引注的同时单独附《原注核对与差异说明》。',
    },
    global_concept_pool: globalConceptPool.slice(0, 45),
    sections: sectionDiagnoses,
    cross_section_redundancies: topRedundancies,
    coherence_and_transition_gaps: coherenceGaps.slice(0, 15),
    macro_coherence: macroCoherence,
    relay_workflow_guidance: [
      '1. 保原题骨架与继承原注：严格遵守 original_heading_skeleton 与 original_footnotes_inventory，不强套“XX与XX：”概念化副标题，完整继承原稿严谨的一手及多语种引注并单列原注核对出入说明。',
      '2. 先锁核且平实不造词：守住各节 extracted_locks 中的概念、精确法案/项目标识、排他命题与边界限定；彻底清除“全谱系溃退/高周转轨道/体系化挤压”等自造宏大复合词（无论加不加引号），用平实厚重的学术语言直陈制度约束与因果传导。',
      '3. 隐身学术归因与区分单方口径：除文献述评外，正文直陈经核实的政策与经验判断、将学者与智库归入页下注；对未兑现的官方规划或单方报道须显式标明主体口径，跨年度纵向统计表统一采用同一权威报告的最新回溯序列并复算合计。',
      '4. 全文消重复与自然逻辑衔接：对照 cross_section_redundancies 与 macro_coherence 彻底消除跨章节及同节重复论述，对照 coherence_and_transition_gaps 修补章节与段落尾首实质逻辑咬合。',
      `5. 对齐目标刊纯正文篇幅与结语上限：参照 journal_word_baseline（${journalWordBaseline.source_label}纯正文区间 ${journalWordBaseline.recommended_body_range[0]}–${journalWordBaseline.recommended_body_range[1]} 字，结语上限 ${journalWordBaseline.recommended_conclusion_max} 字，均不含页下注）收束全稿并补全凝练结语。`,
    ],
  };
}
