import { classifyEvidenceEpistemicTier } from '../domain/discourse-topology';
import { countAcademicWords } from '../domain/draft-checks';
import { clip, parseJson } from '../lib/util';
import type { SectionType } from '../shared/constants';
import { SECTION_TYPES } from '../shared/constants';
import { fetchDiscourseUnitsForWriting } from './discourse-units';
import { listEvidence, listProjectAttachments, loadProjectOutlineSections } from './evidence';
import { getJournalProfileBundle } from './journals';
import { getEffectiveArtifact, getWritingProject } from './projects';
import { buildSectionArchitectureBlueprint, loadJournalWordLengthBaseline } from './section-architecture';
import { analyzeEmpiricalCitations, listCitationPatterns } from './sources';
import { resolveStylePack } from './style-memory';
import { DomainValidationError } from './theory';
import { fetchStyleCardsForWriting, queryTheoryMatrix } from './writing';

function collectLinkedPaperIds(v: unknown, out: Set<string>, key = ''): void {
  if (Array.isArray(v)) {
    for (const x of v) {
      if (typeof x === 'string' && /paper_ids?$/.test(key)) out.add(x);
      else collectLinkedPaperIds(x, out, key);
    }
  } else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) collectLinkedPaperIds(x, out, k);
  } else if (typeof v === 'string' && /paper_id$/.test(key)) {
    out.add(v);
  }
}

function headParagraph(md: string, maxChars = 220): string {
  const paras = md
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith('#') && !p.startsWith('|'));
  const first = paras[0] ?? md.trim();
  return clip(first, maxChars);
}

function tailParagraph(md: string, maxChars = 280): string {
  const paras = md
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith('#') && !p.startsWith('|'));
  const last = paras[paras.length - 1] ?? md.trim();
  return last.length <= maxChars ? last : `……${last.slice(-maxChars)}`;
}

/**
 * S6 分节写作简报：一次性为指定 section_key 组装
 * 1) 本节大纲任务与前后节衔接上下文；
 * 2) 题卡与论证框架锚点；
 * 3) 主投期刊风格档案与禁忌红线；
 * 4) 按本节修辞动作（moves）匹配的去事实化句法骨架卡；
 * 5) 相关库内理论模型；
 * 6) 本节可用证据（[[E..]]）与待补缺口；
 * 7) Jasmine 的项目原话笔记与已有本节草稿。
 */
export async function getSectionBrief(db: D1Database, projectId: string, rawSectionKey: string) {
  const project = await getWritingProject(db, projectId);
  if (!project) throw new DomainValidationError('not_found', `写作项目 ${projectId} 不存在。`);

  const outline = await loadProjectOutlineSections(db, project.id);
  if (!outline || !outline.sections.length) {
    throw new DomainValidationError('missing_outline', '该项目尚未生成「期刊化结构（outline）」，请先完成并认可 S4 结构后再调取分节简报。');
  }

  const sectionKey = rawSectionKey.trim();
  const idx = outline.sections.findIndex((s) => s.section_key === sectionKey);
  if (idx < 0) {
    throw new DomainValidationError(
      'unknown_section_key',
      `结构中不存在 section_key="${sectionKey}"；可选章节：${outline.sections.map((s) => `${s.section_key}（${s.heading}）`).join('、')}。`,
    );
  }
  const sec = outline.sections[idx]!;
  const sectionType: SectionType = (SECTION_TYPES as readonly string[]).includes(sec.section_type)
    ? (sec.section_type as SectionType)
    : 'introduction';

  // 前后节衔接上下文
  const prevSec = idx > 0 ? outline.sections[idx - 1]! : null;
  const nextSec = idx + 1 < outline.sections.length ? outline.sections[idx + 1]! : null;
  const prevDraft = prevSec ? await getEffectiveArtifact(db, project.id, 'section_draft', prevSec.section_key) : null;
  const existingDraft = await getEffectiveArtifact(db, project.id, 'section_draft', sec.section_key);

  // 题卡与论证框架锚点
  const [topicCard, argument] = await Promise.all([
    getEffectiveArtifact(db, project.id, 'topic_card'),
    getEffectiveArtifact(db, project.id, 'argument'),
  ]);

  // 主投期刊档案
  const primaryJournalId = project.target_journal_ids[0] ?? null;
  const journalBundle = primaryJournalId ? await getJournalProfileBundle(db, primaryJournalId, { include_stats: false }) : null;
  const primaryJournalName = journalBundle?.journal.name_zh ?? outline.target_journal ?? null;
  const profile = journalBundle?.current_profile ?? null;

  // 修辞动作 → 文法骨架卡片（按 move 逐个检索并去重，不足 3 张时按 section_type 补足）
  const seenCardIds = new Set<string>();
  const styleCards: {
    id: string;
    match_tier: string;
    matched_for_move: string | null;
    journal: string | null;
    section_type: string;
    rhetorical_move: string | null;
    abstract_skeleton: string;
    connectors: string[];
    usage_notes: string | null;
    style_memory?: unknown;
    reference_only_excerpt: {
      do_not_copy: boolean;
      text: string;
      source_paper: string | null;
      printed_page: string | null;
    };
  }[] = [];

  for (const mv of sec.moves.slice(0, 6)) {
    try {
      const res = await fetchStyleCardsForWriting(db, {
        journal: primaryJournalName ?? undefined,
        section_type: sectionType,
        rhetorical_move: mv,
        limit: 3,
        project_id: project.id,
      });
      for (const c of res.cards) {
        if (seenCardIds.has(c.id)) continue;
        seenCardIds.add(c.id);
        styleCards.push({
          id: c.id,
          match_tier: c.match_tier,
          matched_for_move: mv,
          journal: c.journal,
          section_type: c.section_type,
          rhetorical_move: c.rhetorical_move,
          abstract_skeleton: c.abstract_skeleton,
          connectors: c.connectors,
          usage_notes: c.usage_notes,
          style_memory: c.style_memory,
          reference_only_excerpt: {
            do_not_copy: true,
            text: c.reference_only_excerpt.text,
            source_paper: c.reference_only_excerpt.source_paper,
            printed_page: c.reference_only_excerpt.printed_page,
          },
        });
      }
    } catch {
      // 非受控词表的自由动作描述：跳过精确词条查询，后续以 section_type 兜底补卡
    }
  }

  const semanticQuery = [
    sec.heading,
    sec.purpose,
    ...sec.moves.slice(0, 4),
    typeof argument?.content_json?.core_argument === 'string' ? argument.content_json.core_argument : '',
    typeof topicCard?.content_json?.research_question === 'string' ? topicCard.content_json.research_question : '',
    project.direction,
  ]
    .filter(Boolean)
    .join(' ')
    .slice(0, 360);

  if (styleCards.length < 3) {
    try {
      const fallback = await fetchStyleCardsForWriting(db, {
        journal: primaryJournalName ?? undefined,
        section_type: sectionType,
        q: semanticQuery.slice(0, 180) || undefined,
        limit: 5,
        project_id: project.id,
      });
      for (const c of fallback.cards) {
        if (seenCardIds.has(c.id)) continue;
        seenCardIds.add(c.id);
        styleCards.push({
          id: c.id,
          match_tier: c.match_tier,
          matched_for_move: null,
          journal: c.journal,
          section_type: c.section_type,
          rhetorical_move: c.rhetorical_move,
          abstract_skeleton: c.abstract_skeleton,
          connectors: c.connectors,
          usage_notes: c.usage_notes,
          style_memory: c.style_memory,
          reference_only_excerpt: {
            do_not_copy: true,
            text: c.reference_only_excerpt.text,
            source_paper: c.reference_only_excerpt.source_paper,
            printed_page: c.reference_only_excerpt.printed_page,
          },
        });
        if (styleCards.length >= 8) break;
      }
    } catch {
      // 忽略空库兜底异常
    }
  }

  // 相关库内理论模型：优先取题卡/论证框架点名的论文，再按去国别化因果机制同构方向跨议题补齐
  const anchorPaperIds = new Set<string>();
  if (topicCard) collectLinkedPaperIds(topicCard.content_json, anchorPaperIds);
  if (argument) collectLinkedPaperIds(argument.content_json, anchorPaperIds);

  const theoryModels: {
    model_id: string;
    paper_id: string;
    paper_title: string;
    label: string;
    paradigm: string | null;
    dependent_var: string | null;
    independent_vars: unknown[];
    mechanism_summary: string[];
    scope_conditions: string | null;
  }[] = [];
  const seenModelIds = new Set<string>();

  if (anchorPaperIds.size > 0) {
    const ids = [...anchorPaperIds].slice(0, 30);
    const { results } = await db
      .prepare(
        `SELECT tm.id, tm.paper_id, p.title AS paper_title, tm.label, tt.name AS paradigm,
                tm.dependent_var, tm.independent_vars, tm.mechanism_chain, tm.scope_conditions
         FROM theory_models tm
         JOIN papers p ON p.id = tm.paper_id
         LEFT JOIN taxonomy_terms tt ON tt.id = tm.paradigm_term_id
         WHERE tm.review_status != 'rejected' AND tm.paper_id IN (${ids.map(() => '?').join(',')})
         LIMIT 8`,
      )
      .bind(...ids)
      .all<{
        id: string;
        paper_id: string;
        paper_title: string;
        label: string;
        paradigm: string | null;
        dependent_var: string;
        independent_vars: string;
        mechanism_chain: string;
        scope_conditions: string | null;
      }>();
    for (const r of results) {
      seenModelIds.add(r.id);
      const steps = parseJson<{ step?: string; description?: string }[]>(r.mechanism_chain, []);
      theoryModels.push({
        model_id: r.id,
        paper_id: r.paper_id,
        paper_title: r.paper_title,
        label: r.label,
        paradigm: r.paradigm,
        dependent_var: r.dependent_var,
        independent_vars: parseJson<unknown[]>(r.independent_vars, []),
        mechanism_summary: steps.map((s) => `${s.step ?? ''}：${clip(s.description ?? '', 120)}`),
        scope_conditions: r.scope_conditions,
      });
    }
  }

  if (theoryModels.length < 4) {
    const matrix = await queryTheoryMatrix(db, {
      topic: semanticQuery || project.direction.slice(0, 80),
      limit: 4,
    }).catch(() => null);
    for (const m of matrix?.items ?? []) {
      if (seenModelIds.has(m.model_id)) continue;
      seenModelIds.add(m.model_id);
      theoryModels.push({
        model_id: m.model_id,
        paper_id: m.paper.id,
        paper_title: m.paper.title,
        label: m.label,
        paradigm: m.paradigm,
        dependent_var: m.dependent_var,
        independent_vars: m.independent_vars,
        mechanism_summary: m.mechanism_chain.map((s) => `${s.step}：${clip(s.description, 120)}`),
        scope_conditions: m.scope_conditions,
      });
      if (theoryModels.length >= 6) break;
    }
  }

  // 本节证据（含全局无 section_key 的通用证据）、附件摘要与主投期刊引源偏好
  const stylePack = await resolveStylePack(db, {
    journal_id: primaryJournalId,
    section_type: sectionType,
    language: 'zh',
    project_id: project.id,
  });

  const journalLanguage = journalBundle?.journal.language ?? 'zh';
  const [
    evBundle,
    attachments,
    notesRes,
    journalCitationPatterns,
    empiricalCitations,
    sectionArchitecture,
    discourseBundle,
    journalWordBaseline,
    otherDraftRows,
  ] = await Promise.all([
    listEvidence(db, project.id, { section_key: sec.section_key, include_global: true }),
    listProjectAttachments(db, project.id),
    db
      .prepare('SELECT id, author, kind, content, created_at FROM notes WHERE project_id = ? ORDER BY created_at DESC LIMIT 20')
      .bind(project.id)
      .all<{ id: string; author: string; kind: string; content: string; created_at: string }>(),
    primaryJournalId ? listCitationPatterns(db, { journal_id: primaryJournalId, limit: 15 }) : Promise.resolve([]),
    primaryJournalId ? analyzeEmpiricalCitations(db, { journal_id: primaryJournalId }) : Promise.resolve(null),
    buildSectionArchitectureBlueprint(db, {
      journal_id: primaryJournalId,
      journal_name: primaryJournalName,
      section_type: sectionType,
      language: journalLanguage,
    }),
    fetchDiscourseUnitsForWriting(db, {
      journal_id: primaryJournalId,
      journal: primaryJournalName,
      section_type: sectionType,
      query_text: semanticQuery,
      limit: 3,
      project_id: project.id,
    }).catch(() => ({ count: 0, journals_represented: [] as string[], units: [] })),
    loadJournalWordLengthBaseline(db, {
      journal_id: primaryJournalId,
      journal_name: primaryJournalName,
      language: journalLanguage,
    }),
    db
      .prepare(
        `SELECT section_key, version, status, content_md
         FROM project_artifacts
         WHERE project_id = ? AND kind = 'section_draft' AND coalesce(section_key, '') != ? AND status NOT IN ('rejected', 'superseded')
         ORDER BY CASE status WHEN 'approved' THEN 0 ELSE 1 END, version DESC`,
      )
      .bind(project.id, sec.section_key)
      .all<{ section_key: string | null; version: number; status: string; content_md: string }>(),
  ]);

  const outlineOrder = new Map(outline.sections.map((s, i) => [s.section_key, { order: i, heading: s.heading }]));
  const seenOtherKeys = new Set<string>();
  const otherDraftedSectionsDigest: {
    section_key: string;
    heading: string;
    status: string;
    word_count: number;
    opening_thesis: string;
    closing_thesis: string;
    order: number;
  }[] = [];
  for (const r of otherDraftRows.results ?? []) {
    const k = r.section_key ?? '';
    if (!k || seenOtherKeys.has(k) || !r.content_md.trim()) continue;
    seenOtherKeys.add(k);
    const meta = outlineOrder.get(k);
    otherDraftedSectionsDigest.push({
      section_key: k,
      heading: meta?.heading ?? k,
      status: r.status,
      word_count: countAcademicWords(r.content_md),
      opening_thesis: headParagraph(r.content_md, 190),
      closing_thesis: tailParagraph(r.content_md, 190),
      order: meta?.order ?? 999,
    });
  }
  otherDraftedSectionsDigest.sort((a, b) => a.order - b.order);

  const prefConclusionMax =
    typeof project.preferences.conclusion_max_words === 'number' ? project.preferences.conclusion_max_words : null;
  const effectiveConclusionMax = prefConclusionMax ?? journalWordBaseline.recommended_conclusion_max;

  // 减法原则：当已有 ≥2 个完整原刊段落句群拓扑示范时，单句骨架卡自动收敛至 4 张以内作局部修辞补充，避免上下文指令膨胀
  const slimmedCards = discourseBundle.count >= 2 ? styleCards.slice(0, 4) : styleCards;

  // 写前注意力聚焦：置顶最多 6 条最关键的个人固化/强抑制规则供落笔时主动遵守，其余规则由保存时后台静默全量对账兜底
  const priorityRules = stylePack.rules.slice(0, 6);
  const silentBackstopCount = Math.max(0, stylePack.rules.length - priorityRules.length);

  const usableEvidence = evBundle.items
    .filter((e) => e.status !== 'needs_user')
    .map((e) => ({
      code: e.code,
      placeholder: e.placeholder,
      scope: e.section_key ? '本节专属' : '全篇通用',
      kind: e.kind,
      kind_label: e.kind_label,
      status: e.status,
      exact_quote_verified: e.exact_quote_verified,
      slot_hint: e.slot_hint,
      claim_or_summary: e.claim_or_summary,
      excerpt: e.excerpt,
      source_citation: e.source_citation,
      printed_page: e.printed_page,
      attachment_id: e.attachment_id,
      epistemic_bound: classifyEvidenceEpistemicTier({
        kind: e.kind,
        source_tier: (e as unknown as { source_tier?: string | null }).source_tier ?? null,
        claim_or_summary: e.claim_or_summary,
        citation_text: e.source_citation,
      }),
    }));

  const sectionGaps = evBundle.items
    .filter((e) => e.status === 'needs_user')
    .map((e) => ({
      code: e.code,
      slot_hint: e.slot_hint,
      kind_label: e.kind_label,
      need: e.claim_or_summary,
      note: e.note,
    }));

  return {
    project: {
      id: project.id,
      title: project.title,
      direction: project.direction,
      preferences: project.preferences,
    },
    outline_status_warning:
      outline.status !== 'approved' ? `注意：期刊化结构当前状态为「${outline.status}」（尚未获 Jasmine 认可）。` : null,
    section_plan: {
      index: idx + 1,
      total_sections: outline.sections.length,
      section_key: sec.section_key,
      heading: sec.heading,
      section_type: sec.section_type,
      purpose: sec.purpose,
      moves: sec.moves,
      word_budget: sec.word_budget,
      word_range_recommended:
        sectionType === 'conclusion'
          ? [Math.min(Math.round(sec.word_budget * 0.8), effectiveConclusionMax), Math.min(Math.round(sec.word_budget * 1.1), effectiveConclusionMax)]
          : [Math.round(sec.word_budget * 0.85), Math.round(sec.word_budget * 1.15)],
      evidence_slots: sec.evidence_slots,
      citation_slots: sec.citation_slots,
    },
    word_budget_policy: {
      body_excludes_footnotes: project.preferences.body_excludes_footnotes !== false,
      accounting_note: '全篇及各节字数统一按纯正文字数核算（不含页下注与参考文献），导出时同时汇报纯正文字数与含注总字数。',
      scope_resolution_priority: '项目显式设定（preferences.word_target / conclusion_max_words） > 目标期刊库内实证基线 > 通用核心期刊基线',
      project_word_target: project.preferences.word_target ?? null,
      target_journal_empirical_baseline: journalWordBaseline,
      ...(sectionType === 'conclusion'
        ? {
            effective_conclusion_max_words: effectiveConclusionMax,
            conclusion_cap_source: prefConclusionMax ? '本项目显式设定' : journalWordBaseline.source_label,
          }
        : {}),
    },
    neighbors: {
      previous_section: prevSec
        ? {
            section_key: prevSec.section_key,
            heading: prevSec.heading,
            draft_status: prevDraft?.status ?? null,
            closing_excerpt: prevDraft ? tailParagraph(prevDraft.content_md) : null,
            transition_hook:
              prevDraft && typeof prevDraft.content_json.transition_to_next === 'string'
                ? prevDraft.content_json.transition_to_next
                : null,
          }
        : null,
      next_section: nextSec
        ? {
            section_key: nextSec.section_key,
            heading: nextSec.heading,
            purpose: nextSec.purpose,
          }
        : null,
    },
    cross_section_anti_redundancy_and_flow: {
      other_drafted_sections_count: otherDraftedSectionsDigest.length,
      other_drafted_sections_digest: otherDraftedSectionsDigest.map(({ order: _o, ...rest }) => rest),
      mandate:
        '严守各章节职责边界并确保章节与段落逻辑自然衔接：1) 对照 other_drafted_sections_digest，凡其他章节已展开的历史背景、政策文件定义或相同案例事实，本节严禁重新铺陈（跨章涉及同一事实时仅以半句条件状语回指，直接切入本节增量因果环节）；2) 首段须自然承接 neighbors.previous_section 的收尾未决问题，末段须自然引出 neighbors.next_section 的分析任务，段与段之间以实质逻辑咬合推进，杜绝机械“首先/其次”堆叠。',
    },
    project_anchors: {
      topic_card: topicCard
        ? {
            title: topicCard.content_json.title,
            research_question: topicCard.content_json.research_question,
            puzzle: topicCard.content_json.puzzle,
            causal_chain: topicCard.content_json.causal_chain,
            contribution: topicCard.content_json.contribution,
          }
        : null,
      argument: argument
        ? {
            core_argument: argument.content_json.core_argument,
            mechanism: argument.content_json.mechanism,
            competing_explanations: argument.content_json.competing_explanations,
            scope_conditions: argument.content_json.scope_conditions,
            case_selection: argument.content_json.case_selection,
          }
        : null,
    },
    journal_guidance: {
      target_journal: primaryJournalName,
      citation_style: journalBundle?.journal.citation_style ?? null,
      profile: profile
        ? {
            version: profile.version,
            review_status: profile.review_status,
            summary: profile.summary,
            structure_patterns: profile.structure_patterns,
            preferred_moves: profile.preferred_moves,
            stylistic_traits: profile.stylistic_traits,
            citation_format: profile.citation_format,
            taboos: profile.taboos,
          }
        : null,
      citation_sourcing_guidance: {
        empirical_channel_share: (empiricalCitations?.channel_breakdown ?? []).map((c) => ({
          channel: c.channel,
          label: c.label,
          share_pct: c.share_pct,
          top_outlets: c.top_outlets.slice(0, 4).map((o) => o.name),
        })),
        access_date_style: empiricalCitations?.access_date_style ?? null,
        learned_patterns: journalCitationPatterns
          .filter((p) => p.review_status !== 'rejected')
          .map((p) => ({
            channel: p.cited_channel_label,
            preferred_outlets: p.preferred_outlets,
            citation_role: p.citation_role,
            how_cited_convention: p.how_cited_convention,
            sample_footnote: p.sample_footnote,
            taboo_or_pitfall: p.taboo_or_pitfall,
          })),
      },
    },
    section_architecture: sectionArchitecture,
    discourse_topologies: {
      count: discourseBundle.count,
      journals_represented: discourseBundle.journals_represented,
      guidance:
        '优先参照以下 2–3 个原刊真实自然段的句群呼吸轮廓（短判断句立论 + 长条件因果复句拆解 + 证据咬合 + 边界收束）与跨句衔接词链成段，避免单句各自像 C 刊但整段松散断气。',
      units: discourseBundle.units,
    },
    style_skeletons: {
      matched_count: slimmedCards.length,
      referenced_card_ids: slimmedCards.map((c) => c.id),
      cards: slimmedCards,
    },
    style_memory: {
      ...stylePack,
      focused_attention: {
        priority_rules: priorityRules.map((r) => ({
          id: r.id,
          statement: r.statement,
          suppression_level: r.suppression_level,
          exceptions: r.exceptions,
        })),
        silent_backstop_count: silentBackstopCount,
        note: `写前聚焦以上 ${priorityRules.length} 条最高优先级固化规则即可，无需过度防御牺牲自然文气；其余 ${silentBackstopCount} 条规则在保存时由后台静默全量对账。`,
      },
    },
    theory_models: theoryModels,
    evidence: {
      usable_count: usableEvidence.length,
      usable_items: usableEvidence,
      gaps_needing_user: sectionGaps,
      project_attachments: attachments,
    },
    project_notes: notesRes.results ?? [],
    existing_draft: existingDraft
      ? {
          artifact_id: existingDraft.id,
          version: existingDraft.version,
          status: existingDraft.status,
          warnings: existingDraft.warnings,
          review_note: existingDraft.review_note,
          content_md: existingDraft.content_md,
        }
      : null,
    drafting_rules: [
      '1. 零幻觉引注与隐身归因分寸：正文每处引述必须标注本节可用 [[E..]]（禁引 needs_user）；除引言文献述评外，正文直接陈述经核实的政策与经验判断并将学者/智库姓名归入页下注，对尚未兑现的官方规划、企业预期或单方报道须显式标明主体口径（不把单方宣示写成既成事实）。',
      '2. 直接引语与纵向同源统计红线：凡加双引号直接引述库内文献原话，所挂 [[E..]] 必须是 library_quote（exact_quote_verified=true）；跨年度纵向统计表必须采用同一权威报告的最新回溯序列并复算分项与合计，严禁将不同年份报告当期初值机械拼接。',
      '3. 整段句群拓扑优先、平实厚重不造词：优先照着 discourse_topologies 中原刊自然段的句群衔接链成段，遵循 section_architecture.paragraph_arc 的推进逻辑，以平实准确的学术语言直接讲清制度约束与因果传导，严禁自造未经学界公认的多字复合大词（无论是否去引号），亦严禁照搬文法卡原句史实。',
      `4. 各刊自适应纯正文篇幅与跨刊隔离：本节纯正文参考区间约 ${Math.round(sec.word_budget * 0.85)}–${Math.round(sec.word_budget * 1.15)} 字${sectionType === 'conclusion' ? `（结语上限参考 ${effectiveConclusionMax} 字，依据：${prefConclusionMax ? '本项目显式设定' : journalWordBaseline.source_label}）` : ''}；《世界经济与政治》高抽象风格仅在主投该刊时重点参考，投其他期刊时次要考虑。`,
      '5. 全篇防重复与章节段落自然衔接：落笔前必查 cross_section_anti_redundancy_and_flow，严禁重复其他章节已论述的背景、文件或案例细节；首尾与相邻章节、段与段之间必须以实质因果或条件递进自然衔接。',
      '6. 协同指令必执行、行文习惯必固化：Jasmine 当场指令与 style_memory.focused_attention.priority_rules 必须严格执行；对话中未指定特定范围的要求按通用规则沉淀，指定特定期刊/章节/项目范围的要求严格按对应作用域记录沉淀。',
    ],
  };
}
