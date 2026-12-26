import { clip, parseJson } from '../lib/util';
import type { SectionType } from '../shared/constants';
import { SECTION_TYPES } from '../shared/constants';
import { listEvidence, listProjectAttachments, loadProjectOutlineSections } from './evidence';
import { getJournalProfileBundle } from './journals';
import { getEffectiveArtifact, getWritingProject } from './projects';
import { buildSectionArchitectureBlueprint } from './section-architecture';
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

function tailParagraph(md: string, maxChars = 280): string {
  const paras = md
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith('#'));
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

  if (styleCards.length < 3) {
    try {
      const fallback = await fetchStyleCardsForWriting(db, {
        journal: primaryJournalName ?? undefined,
        section_type: sectionType,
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

  // 相关库内理论模型：优先取题卡/论证框架点名的论文，再按选题方向补齐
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
    const matrix = await queryTheoryMatrix(db, { topic: project.direction.slice(0, 40), limit: 4 }).catch(() => null);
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

  const [evBundle, attachments, notesRes, journalCitationPatterns, empiricalCitations, sectionArchitecture] = await Promise.all([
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
      language: 'zh',
    }),
  ]);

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
      word_range_recommended: [Math.round(sec.word_budget * 0.85), Math.round(sec.word_budget * 1.15)],
      evidence_slots: sec.evidence_slots,
      citation_slots: sec.citation_slots,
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
    style_skeletons: {
      matched_count: styleCards.length,
      referenced_card_ids: styleCards.map((c) => c.id),
      cards: styleCards,
    },
    style_memory: stylePack,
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
      '1. 零幻觉引注：正文每一处文献引述、数据或档案出处必须标注本节可用证据编号（如 [[E1]] 或 [[E2, E5]]），严禁手写 [^1] / ① 脚注或未入账的（作者，年份），也严禁引用 status="needs_user" 的缺口项。',
      '2. 直接引语红线：凡加双引号直接引述库内文献原话，所挂 [[E..]] 必须是 library_quote（exact_quote_verified=true）；对 library_paraphrase 只能用自己的学术语言转述，不得伪装为直接引语。',
      '3. 只学骨架不抄史实：借鉴 style_skeletons 时只学 abstract_skeleton 的分句逻辑与 connectors，严禁照搬 reference_only_excerpt 中的具体国家/事件或连续超过 10 个汉字的原句片段（保存时服务器将自动比对报警）；请在 content_json.style_card_ids_referenced 中如实填入参考的卡片 ID。',
      `4. 文法第一主基准（库内 C 刊重要文章）与《世界经济与政治》跨刊隔离：参考区间约 ${Math.round(sec.word_budget * 0.85)}–${Math.round(sec.word_budget * 1.15)} 字；正面立文与去模板保深须重点学习目标期刊档案、style_skeletons 中库内 CSSCI 核心期刊重要文章的真实句法结构与 reference_only_excerpt 学术语域密度，并遵循 section_architecture.paragraph_arc 的四步论证弧线（核心判断起笔 → 中介机制展开 → 文献/一手证据咬合 → 边界限定与尾首承接）。特别注意：《世界经济与政治》风格高度理论化独特，仅在主投《世界经济与政治》时重点参考，投其他期刊时次要考虑该刊风格。`,
      '5. 协同指令必执行、行文习惯必固化（个人文笔让位 C 刊风格，明确要求严格落实）：对话协同写作中 Jasmine 当场下达的修改指令与已固化行文规则（style_memory.rules）必须严格执行，她在对话中提到的新习惯与要求须原话留痕并沉淀固化；同时在正面文风语域与句法组织上，个人随手文笔与历史改写范例（style_memory.exemplars）次要考虑、让位于目标刊及库内主流 C 刊重要文章的成熟学术句式（即“按她的指令和固化要求改，用 C 刊的厚重学术文法写”）；确有实质学术理由保留受限句式时，在 content_json.style_overrides 中写明 rule_id 与理由。引证诚信永远居于最高优先级。',
    ],
  };
}
