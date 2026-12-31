import { countAcademicWords } from '../domain/draft-checks';
import {
  buildManuscriptDocx,
  makeInternalFootnoteToken,
  parseAcademicMarkdownBlocks,
  type DocxBlock,
  type DocxFootnoteItem,
} from '../domain/docx';
import type { MacroArgumentSpec } from '../domain/manuscript-coherence';
import {
  resolveCitationMode,
  runDeterministicManuscriptLint,
  type LintEvidenceLite,
  type LintSectionInput,
  type LintStyleEvaluation,
  type ManuscriptLintResult,
} from '../domain/manuscript-lint';
import type { Actor, Env } from '../env';
import { clip, newId, nowIso, parseJson, sha256Hex } from '../lib/util';
import {
  ARTIFACT_KIND_LABELS,
  PROJECT_STAGES,
  type CitationExportStyle,
  type ProjectStage,
} from '../shared/constants';
import { activityStmt } from './activity';
import { getJournal, getJournalProfileBundle } from './journals';
import {
  checkGate,
  getArtifact,
  getEffectiveArtifact,
  getWritingProject,
  listArtifactHeaders,
  type ArtifactRow,
  type WritingProjectRow,
} from './projects';
import { loadJournalSectionShareBaseline, loadJournalWordLengthBaseline } from './section-architecture';
import { listTrustedSources } from './sources';
import { evaluateDraftStyle } from './style-memory';
import { DomainValidationError } from './theory';
import type { ExternalBibliography } from './writing';

// ---------------------------------------------------------------------------
// 内部辅助：读取大纲、各节草稿、核心概念与证据台账
// ---------------------------------------------------------------------------

interface OutlineSectionFull {
  section_key: string;
  heading: string;
  section_type: string;
  word_budget: number;
}

interface RawEvidenceForManuscript {
  id: string;
  code: string;
  kind: string;
  status: 'verified' | 'unverified_external' | 'needs_user';
  paper_id: string | null;
  pdf_page: number | null;
  printed_page: string | null;
  exact_quote_verified: number;
  claim_or_summary: string;
  excerpt: string | null;
  source_citation: string | null;
  formatted_citations: string;
  bib_json: string;
}

interface HydratedEvidence extends LintEvidenceLite {
  claim_or_summary: string;
  formatted: Record<string, string>;
  bib: ExternalBibliography;
}

function cleanConceptCandidate(raw: string): string | null {
  const stripped = raw
    .replace(/^[XMY]\d*\s*[:：\-—]\s*/i, '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/^[“"「『]|[”"」』]$/g, '')
    .trim();
  if (!stripped) return null;
  const hasCjk = /\p{Script=Han}/u.test(stripped);
  if (hasCjk) {
    if (stripped.length < 2 || stripped.length > 10) return null;
    if (/[，。；、：？！→⟹/\s]/.test(stripped)) return null;
    return stripped;
  }
  if (stripped.length < 3 || stripped.length > 28) return null;
  if (/[,.;:?!→⟹/]/.test(stripped) || stripped.split(/\s+/).length > 3) return null;
  return stripped;
}

function extractCoreConcepts(topicCard: ArtifactRow | null, argument: ArtifactRow | null): string[] {
  const pool: string[] = [];
  const collectQuoted = (text: unknown) => {
    if (typeof text !== 'string') return;
    for (const m of text.matchAll(/“([^”\n]{2,10})”/g)) {
      if (m[1]) pool.push(m[1]);
    }
  };

  if (topicCard) {
    const cc = topicCard.content_json.causal_chain as Record<string, unknown> | undefined;
    if (cc) {
      if (typeof cc.x === 'string') pool.push(cc.x);
      if (typeof cc.y === 'string') pool.push(cc.y);
      if (Array.isArray(cc.mechanisms)) for (const m of cc.mechanisms) if (typeof m === 'string') pool.push(m);
      if (Array.isArray(cc.independent_vars)) for (const x of cc.independent_vars) if (typeof x === 'string') pool.push(x);
      if (Array.isArray(cc.mechanism)) for (const m of cc.mechanism) if (typeof m === 'string') pool.push(m);
      if (typeof cc.dependent_var === 'string') pool.push(cc.dependent_var);
    }
    collectQuoted(topicCard.content_json.research_question);
  }
  if (argument) {
    collectQuoted(argument.content_json.core_argument);
    if (Array.isArray(argument.content_json.mechanism)) {
      for (const step of argument.content_json.mechanism) {
        if (step && typeof step === 'object' && typeof (step as { step?: unknown }).step === 'string') {
          pool.push((step as { step: string }).step);
        }
      }
    }
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of pool) {
    const cleaned = cleanConceptCandidate(raw);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out.slice(0, 12);
}

function resolveManuscriptTitle(
  project: WritingProjectRow,
  outline: ArtifactRow | null,
  topicCard: ArtifactRow | null,
): string {
  const autoDefaultTitle = clip(project.direction, 60).trim();
  const explicitChanged = project.title.trim() !== autoDefaultTitle;
  const outlineTitle = typeof outline?.content_json.title === 'string' ? outline.content_json.title.trim() : '';
  const topicTitle = typeof topicCard?.content_json.title === 'string' ? topicCard.content_json.title.trim() : '';
  if (explicitChanged && project.title.trim()) return project.title.trim();
  return outlineTitle || topicTitle || project.title.trim();
}

async function loadManuscriptContext(
  db: D1Database,
  project: WritingProjectRow,
  opts: { citation_style?: CitationExportStyle | null; approved_sections_only?: boolean } = {},
) {
  const primaryJid = project.target_journal_ids[0] ?? null;
  const journalBundle = primaryJid ? await getJournalProfileBundle(db, primaryJid, { include_stats: false }) : null;
  const journal = journalBundle?.journal ?? (primaryJid ? await getJournal(db, primaryJid) : null);
  const profile = journalBundle?.current_profile ?? null;

  const citationMode = resolveCitationMode({
    explicit: opts.citation_style ?? 'auto',
    journalLanguage: journal?.language ?? 'zh',
    journalNameZh: journal?.name_zh ?? null,
    journalNameEn: journal?.name_en ?? null,
    journalCitationStyle: journal?.citation_style ?? null,
    profileCitationFormat: profile?.citation_format ?? null,
  });

  const [outline, topicCard, argument, allHeaders] = await Promise.all([
    getEffectiveArtifact(db, project.id, 'outline'),
    getEffectiveArtifact(db, project.id, 'topic_card'),
    getEffectiveArtifact(db, project.id, 'argument'),
    listArtifactHeaders(db, project.id, 'section_draft'),
  ]);

  const outlineApprovedAt = outline?.status === 'approved' ? (outline.reviewed_at ?? outline.updated_at) : null;
  const outlineSections: OutlineSectionFull[] =
    outline && Array.isArray(outline.content_json.sections)
      ? (outline.content_json.sections as Record<string, unknown>[])
          .filter((s) => s && typeof s.section_key === 'string')
          .map((s) => ({
            section_key: String(s.section_key),
            heading: String(s.heading ?? s.section_key),
            section_type: String(s.section_type ?? 'introduction'),
            word_budget: typeof s.word_budget === 'number' ? s.word_budget : 2000,
          }))
      : [];

  const outlineKeySet = new Set(outlineSections.map((s) => s.section_key));
  const orphanSectionKeys = [
    ...new Set(
      allHeaders
        .filter((h) => (h.status === 'approved' || h.status === 'draft') && h.section_key && !outlineKeySet.has(h.section_key))
        .map((h) => h.section_key!),
    ),
  ];

  // 一次拉取该项目所有 active（approved / draft）分节稿全文
  const { results: rawDraftRows } = await db
    .prepare(
      `SELECT id, section_key, version, status, content_md, content_json, updated_at, reviewed_at
       FROM project_artifacts
       WHERE project_id = ? AND kind = 'section_draft' AND status IN ('approved', 'draft')
       ORDER BY CASE status WHEN 'approved' THEN 0 ELSE 1 END, version DESC`,
    )
    .bind(project.id)
    .all<{
      id: string;
      section_key: string | null;
      version: number;
      status: 'approved' | 'draft';
      content_md: string;
      content_json: string;
      updated_at: string;
      reviewed_at: string | null;
    }>();

  const chosenBySec = new Map<string, (typeof rawDraftRows)[number]>();
  for (const row of rawDraftRows) {
    if (!row.section_key) continue;
    if (opts.approved_sections_only && row.status !== 'approved') continue;
    if (!chosenBySec.has(row.section_key)) {
      chosenBySec.set(row.section_key, row);
    }
  }

  const refCardIdSet = new Set<string>();
  const sections: LintSectionInput[] = outlineSections.map((sec) => {
    const picked = chosenBySec.get(sec.section_key) ?? null;
    if (!picked) {
      return {
        section_key: sec.section_key,
        heading: sec.heading,
        section_type: sec.section_type,
        word_budget: sec.word_budget,
        artifact_id: null,
        version: null,
        status: 'missing',
        stale: false,
        content_md: '',
        style_card_ids_referenced: [],
      };
    }
    const cjson = parseJson<Record<string, unknown>>(picked.content_json, {});
    const refIds = Array.isArray(cjson.style_card_ids_referenced)
      ? cjson.style_card_ids_referenced.map(String).filter(Boolean)
      : [];
    for (const cid of refIds) refCardIdSet.add(cid);
    const effTime = picked.reviewed_at ?? picked.updated_at;
    return {
      section_key: sec.section_key,
      heading: sec.heading,
      section_type: sec.section_type,
      word_budget: sec.word_budget,
      artifact_id: picked.id,
      version: picked.version,
      status: picked.status,
      stale: Boolean(picked.status === 'approved' && outlineApprovedAt && effTime && outlineApprovedAt > effTime),
      content_md: picked.content_md,
      style_card_ids_referenced: refIds,
    };
  });

  // 证据台账
  const { results: rawEvRows } = await db
    .prepare(
      `SELECT id, code, kind, status, paper_id, pdf_page, printed_page, exact_quote_verified,
              claim_or_summary, excerpt, source_citation, formatted_citations, bib_json
       FROM evidence_items WHERE project_id = ? ORDER BY id ASC`,
    )
    .bind(project.id)
    .all<RawEvidenceForManuscript>();

  const evidence: HydratedEvidence[] = rawEvRows.map((r) => {
    const bib = parseJson<ExternalBibliography>(r.bib_json ?? '{}', {});
    const hasBib = Boolean(bib.title || (bib.authors && bib.authors.length) || bib.container_title || bib.year);
    return {
      code: r.code.toUpperCase(),
      kind: r.kind,
      status: r.status,
      exact_quote_verified: Boolean(r.exact_quote_verified),
      printed_page: r.printed_page,
      paper_id: r.paper_id,
      claim_or_summary: r.claim_or_summary,
      excerpt: r.excerpt,
      source_citation: r.source_citation,
      bib_url: bib.url ?? null,
      has_bibliography: hasBib,
      formatted: parseJson<Record<string, string>>(r.formatted_citations, {}),
      bib,
    };
  });

  // 文法卡片池（引用过的卡片 + 主投期刊卡片池，供全文反照抄复核）
  const cardMap = new Map<string, { id: string; original_excerpt: string }>();
  const refCardIds = [...refCardIdSet].slice(0, 80);
  if (refCardIds.length > 0) {
    const { results: refCards } = await db
      .prepare(`SELECT id, original_excerpt FROM style_cards WHERE id IN (${refCardIds.map(() => '?').join(',')})`)
      .bind(...refCardIds)
      .all<{ id: string; original_excerpt: string }>();
    for (const c of refCards) cardMap.set(c.id, c);
  }
  const poolSql = primaryJid
    ? `SELECT id, original_excerpt FROM style_cards WHERE review_status != 'rejected' AND journal_id = ? LIMIT 80`
    : `SELECT id, original_excerpt FROM style_cards WHERE review_status != 'rejected' LIMIT 80`;
  const [{ results: poolCards }, trustedSources] = await Promise.all([
    db.prepare(poolSql).bind(...(primaryJid ? [primaryJid] : [])).all<{ id: string; original_excerpt: string }>(),
    listTrustedSources(db, { enabled_only: false }),
  ]);
  for (const c of poolCards) cardMap.set(c.id, c);

  const manuscriptTitle = resolveManuscriptTitle(project, outline, topicCard);
  const totalWordBudget =
    outline && typeof outline.content_json.total_word_budget === 'number' ? outline.content_json.total_word_budget : null;

  return {
    project,
    manuscriptTitle,
    journal,
    profile,
    citationMode,
    outline,
    topicCard,
    argument,
    totalWordBudget,
    sections,
    orphanSectionKeys,
    evidence,
    trustedSources,
    styleCards: [...cardMap.values()],
    coreConcepts: extractCoreConcepts(topicCard, argument),
  };
}

function extractMacroArgumentSpec(argument: ArtifactRow | null): MacroArgumentSpec {
  if (!argument) return {};
  const cj = argument.content_json;
  const comp: string[] = [];
  if (Array.isArray(cj.competing_explanations)) {
    for (const item of cj.competing_explanations) {
      if (typeof item === 'string' && item.trim()) comp.push(item.trim());
      else if (item && typeof item === 'object') {
        const exp = (item as { explanation?: unknown; name?: unknown }).explanation ?? (item as { name?: unknown }).name;
        if (typeof exp === 'string' && exp.trim()) comp.push(exp.trim());
      }
    }
  }
  const mech: string[] = [];
  if (Array.isArray(cj.mechanism)) {
    for (const item of cj.mechanism) {
      if (typeof item === 'string' && item.trim()) mech.push(item.trim());
      else if (item && typeof item === 'object') {
        const st = (item as { step?: unknown; name?: unknown }).step ?? (item as { name?: unknown }).name;
        if (typeof st === 'string' && st.trim()) mech.push(st.trim());
      }
    }
  }
  let scope: string | null = null;
  if (typeof cj.scope_conditions === 'string') scope = cj.scope_conditions;
  else if (Array.isArray(cj.scope_conditions)) scope = cj.scope_conditions.map(String).join('；');
  return {
    competing_explanations: comp,
    mechanism_steps: mech,
    scope_conditions: scope,
  };
}

// ---------------------------------------------------------------------------
// 1. S7 全稿确定性体检（lint_manuscript）
// ---------------------------------------------------------------------------

export async function lintManuscript(
  db: D1Database,
  projectId: string,
  opts: { citation_style?: CitationExportStyle; approved_sections_only?: boolean } = {},
): Promise<ManuscriptLintResult> {
  const project = await getWritingProject(db, projectId);
  if (!project) throw new DomainValidationError('not_found', `写作项目 ${projectId} 不存在。`);

  const primaryJournalId = project.target_journal_ids[0] ?? null;
  const [ctx, sectionShareBaseline] = await Promise.all([
    loadManuscriptContext(db, project, {
      citation_style: opts.citation_style ?? 'auto',
      approved_sections_only: opts.approved_sections_only ?? false,
    }),
    loadJournalSectionShareBaseline(db, {
      journal_id: primaryJournalId,
    }),
  ]);
  const journalWordBaseline = await loadJournalWordLengthBaseline(db, {
    journal_id: primaryJournalId,
    journal_name: ctx.journal?.name_zh ?? null,
    language: ctx.journal?.language ?? 'zh',
  });

  // P5：逐章经行文记忆仲裁层体检（与分节简报、保存体检同一引擎）
  const styleEvaluations: Record<string, LintStyleEvaluation> = {};
  for (const sec of ctx.sections) {
    if (!sec.content_md.trim()) continue;
    const artJson = sec.artifact_id
      ? parseJson<Record<string, unknown>>(
          (await db.prepare('SELECT content_json FROM project_artifacts WHERE id = ?').bind(sec.artifact_id).first<{ content_json: string }>())?.content_json,
          {},
        )
      : {};
    const ev = await evaluateDraftStyle(db, {
      md: sec.content_md,
      ctx: { journal_id: primaryJournalId, section_type: sec.section_type, language: ctx.journal?.language ?? 'zh', project_id: project.id },
      style_overrides: (artJson.style_overrides as { rule_id: string; reason: string }[] | undefined) ?? [],
    });
    styleEvaluations[sec.section_key] = {
      warnings: ev.warnings,
      hints: ev.hints,
      metrics: ev.metrics as unknown as Record<string, unknown>,
      baseline_summary: ev.baseline_summary,
      triggered_rule_ids: ev.triggered_rule_ids,
    };
  }

  const prefConclusionMax =
    typeof project.preferences.conclusion_max_words === 'number' ? project.preferences.conclusion_max_words : null;

  return runDeterministicManuscriptLint({
    style_evaluations: styleEvaluations,
    front_matter: {
      title: ctx.manuscriptTitle,
      abstract_zh: project.abstract_zh,
      keywords_zh: project.keywords_zh,
      title_en: project.title_en,
      abstract_en: project.abstract_en,
      keywords_en: project.keywords_en,
      author: project.author,
      affiliation: project.affiliation,
      fund_note: project.fund_note,
    },
    outline_exists: Boolean(ctx.outline),
    outline_approved: ctx.outline?.status === 'approved',
    total_word_budget: ctx.totalWordBudget,
    preference_word_target: project.preferences.word_target ?? null,
    preference_conclusion_max_words: prefConclusionMax,
    sections: ctx.sections,
    orphan_section_keys: ctx.orphanSectionKeys,
    evidence: ctx.evidence,
    trusted_sources: ctx.trustedSources,
    style_cards: ctx.styleCards,
    core_concepts: ctx.coreConcepts,
    macro_argument_spec: extractMacroArgumentSpec(ctx.argument),
    section_share_baseline: sectionShareBaseline,
    journal_word_baseline: journalWordBaseline,
    journal: {
      name: ctx.journal?.name_zh ?? null,
      language: ctx.journal?.language ?? 'zh',
      has_profile: Boolean(ctx.profile),
      profile_approved: ctx.profile?.review_status === 'approved',
      taboos: ctx.profile?.taboos ?? null,
      citation_mode: ctx.citationMode,
    },
  });
}

// ---------------------------------------------------------------------------
// 2. S8 成稿拼装与 Markdown + Word (.docx) 导出（assemble_manuscript）
// ---------------------------------------------------------------------------

function normalizeHeadingForCompare(h: string): string {
  return h
    .replace(/^#{1,6}\s+/, '')
    .replace(/[\s　、.．:：()（）\-—]+/g, '')
    .toLowerCase();
}

/** 对齐章节一级标题为 `## ${secHeading}`，避免大纲标题与分节稿首行标题重复，并确保正文内部不再出现单 `# `。 */
export function normalizeSectionMarkdownHeading(rawMd: string, secHeading: string): string {
  const lines = rawMd.replace(/\r\n/g, '\n').trim().split('\n');
  let firstNonEmpty = 0;
  while (firstNonEmpty < lines.length && !lines[firstNonEmpty]!.trim()) firstNonEmpty++;

  const wantNorm = normalizeHeadingForCompare(secHeading);
  let startIdx = firstNonEmpty;
  if (firstNonEmpty < lines.length) {
    const firstLine = lines[firstNonEmpty]!.trim();
    const hm = /^(#{1,3})\s+(.+)$/.exec(firstLine);
    if (hm) {
      const gotNorm = normalizeHeadingForCompare(hm[2]!);
      if (gotNorm === wantNorm || (wantNorm.length >= 4 && (gotNorm.includes(wantNorm) || wantNorm.includes(gotNorm)))) {
        startIdx = firstNonEmpty + 1;
        while (startIdx < lines.length && !lines[startIdx]!.trim()) startIdx++;
      }
    }
  }

  // 正文内部若误用了 `# 子标题`，降级为 `### 子标题`（保留 `##` 给一级节标题）
  const bodyLines = lines.slice(startIdx).map((l) => {
    const m = /^(#{1,2})\s+(.+)$/.exec(l.trim());
    if (m) return `### ${m[2]!.trim()}`;
    return l;
  });

  return `## ${secHeading.trim()}\n\n${bodyLines.join('\n').trim()}`;
}

function stripTrailingPeriod(s: string): string {
  return s.trim().replace(/[。.；;]+$/, '');
}

function unwrapOuterParens(s: string): string {
  const t = s.trim();
  if ((t.startsWith('（') && t.endsWith('）')) || (t.startsWith('(') && t.endsWith(')'))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function normalizeExternalCitationIdentity(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[，,]\s*(?:第\s*[\d０-９]+(?:\s*[—\-–~～]\s*[\d０-９]+)?\s*页|pp?\.\s*\d+(?:\s*[—\-–]\s*\d+)?)/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/[。.]+$/g, '')
    .trim();
}

function sourceIdentityKey(ev: HydratedEvidence): string {
  if (ev.paper_id) return `paper:${ev.paper_id}`;
  const bibTitle = ev.bib.title?.trim().toLowerCase();
  if (bibTitle) {
    const authors = (ev.bib.authors ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean).join('|');
    return authors ? `bib:${authors}::${bibTitle}` : `bib:${bibTitle}`;
  }
  const cite = ev.source_citation?.trim();
  if (cite) return `cite:${normalizeExternalCitationIdentity(cite)}`;
  return `ev:${ev.code}`;
}

function isChineseText(s: string): boolean {
  return /\p{Script=Han}/u.test(s.slice(0, 24));
}

export interface AssembleManuscriptOptions {
  citation_style?: CitationExportStyle;
  include_en_abstract?: boolean;
  allow_draft_sections?: boolean;
  skip_gate_reason?: string | null;
  session_id?: string | null;
}

const stageIdx = (s: ProjectStage) => PROJECT_STAGES.indexOf(s);

export function safeDownloadFilenameStem(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80);
  return cleaned || 'manuscript';
}

export function exportDownloadHeaders(mimeType: string, filename: string): Record<string, string> {
  const asciiFallback =
    filename
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/["\\]/g, '_')
      .slice(0, 120) || 'manuscript';
  const encoded = encodeURIComponent(filename);
  return {
    'content-type': mimeType,
    'content-disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`,
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cache-control': 'private, no-store',
  };
}

export async function assembleManuscript(
  env: Env,
  projectId: string,
  opts: AssembleManuscriptOptions,
  actor: Actor,
) {
  const db = env.DB;
  const project = await getWritingProject(db, projectId);
  if (!project) throw new DomainValidationError('not_found', `写作项目 ${projectId} 不存在。`);

  const allowDrafts = Boolean(opts.allow_draft_sections);
  const skipReason = opts.skip_gate_reason?.trim() || null;

  // 1. 实时跑全稿确定性体检：任何硬阻断（缺章节、失真/缺口 [[E..]]、未逐字核验直接引语）均绝对不可导出
  const lint = await lintManuscript(db, project.id, {
    citation_style: opts.citation_style ?? 'auto',
    approved_sections_only: !allowDrafts,
  });

  if (!lint.passed) {
    const blockerMsgs = lint.issues
      .filter((i) => i.severity === 'blocker')
      .slice(0, 8)
      .map((i) => `${i.section_key ? `[${i.section_key}] ` : ''}${i.message}`);
    throw new DomainValidationError(
      'lint_blocked',
      `成稿拼装被质量闸门拦截（共 ${lint.blocker_count} 项硬性阻断）：\n- ${blockerMsgs.join('\n- ')}`,
    );
  }

  // 2. 严格门禁校验：各节定稿状态 + S7 review_report 认可状态
  if (lint.metrics.draft_section_count > 0) {
    if (!allowDrafts) {
      const draftKeys = lint.section_breakdown.filter((s) => s.status === 'draft').map((s) => s.section_key);
      throw new DomainValidationError(
        'gate_locked',
        `门禁未开：章节 ${draftKeys.join('、')} 仍为草稿，尚未获 Jasmine 认可。请先逐节认可；若她明确要求先导出草稿预览，请传 allow_draft_sections=true 并附 skip_gate_reason。`,
      );
    }
    if (actor.actor !== 'user' && !skipReason) {
      throw new DomainValidationError(
        'gate_locked',
        '包含尚未认可的分节草稿时，AI 调用 assemble_manuscript 必须以 Jasmine 明确授权的原话填写 skip_gate_reason。',
      );
    }
  }

  const gate = await checkGate(db, project.id, 'manuscript');
  if (!gate.open && actor.actor !== 'user' && !skipReason) {
    throw new DomainValidationError(
      'gate_locked',
      `门禁未开：${gate.blocking_reason}。如 Jasmine 明确授权跳过统稿审查直接导出，请以她的原话填写 skip_gate_reason。`,
    );
  }
  const gateSkipped = (!gate.open || lint.metrics.draft_section_count > 0) && Boolean(skipReason || actor.actor === 'user');
  const recordedOverride = gateSkipped ? (skipReason ?? '管理后台直接生成成稿快照') : null;

  // 3. 加载拼装上下文，将所有章节的 [[E..]] 统一渲染为目标期刊体例
  const ctx = await loadManuscriptContext(db, project, {
    citation_style: opts.citation_style ?? 'auto',
    approved_sections_only: !allowDrafts,
  });
  const evByCode = new Map(ctx.evidence.map((e) => [e.code.toUpperCase(), e]));
  const mode = ctx.citationMode;

  const seenInFootnotes = new Set<string>();
  const bibliographyBySource = new Map<string, string>();
  const footnotes: { id: number; codes: string[]; text: string }[] = [];

  const mdSections: string[] = [];
  const docxBlocks: DocxBlock[] = [];

  const MARKER_RE = /\[\[([^\]]+)\]\]/g;

  for (const sec of ctx.sections) {
    const normalizedSecMd = normalizeSectionMarkdownHeading(sec.content_md, sec.heading);
    let secForDocx = '';
    let secForMd = '';
    let lastIndex = 0;
    MARKER_RE.lastIndex = 0;
    let m: RegExpExecArray | null;

    while ((m = MARKER_RE.exec(normalizedSecMd)) !== null) {
      const before = normalizedSecMd.slice(lastIndex, m.index);
      secForMd += before;
      secForDocx += before;

      const codes = [...m[1]!.matchAll(/E(\d+)/gi)].map((cm) => `E${Number(cm[1])}`);
      const items = codes.map((c) => evByCode.get(c)!).filter(Boolean);

      // 记录参考文献去重池
      for (const ev of items) {
        const sKey = sourceIdentityKey(ev);
        if (!bibliographyBySource.has(sKey)) {
          const bibEntry =
            mode.language === 'en'
              ? ev.formatted.ssci_bibliography || ev.formatted.ssci_footnote || ev.source_citation || ev.claim_or_summary
              : ev.formatted.cssci_bibliography || ev.formatted.cssci_footnote || ev.source_citation || ev.claim_or_summary;
          if (bibEntry) bibliographyBySource.set(sKey, bibEntry.trim());
        }
      }

      if (mode.uses_footnotes) {
        const parts: string[] = [];
        for (const ev of items) {
          const sKey = sourceIdentityKey(ev);
          const alreadySeen = seenInFootnotes.has(sKey);
          let citeText: string;
          if (mode.mode === 'ssci_footnote') {
            citeText = alreadySeen
              ? ev.formatted.ssci_short || ev.formatted.ssci_footnote || ev.source_citation || ev.claim_or_summary
              : ev.formatted.ssci_footnote || ev.source_citation || ev.claim_or_summary;
          } else {
            citeText = alreadySeen
              ? ev.formatted.cssci_short || ev.formatted.cssci_footnote || ev.source_citation || ev.claim_or_summary
              : ev.formatted.cssci_footnote || ev.source_citation || ev.claim_or_summary;
          }
          seenInFootnotes.add(sKey);
          parts.push(stripTrailingPeriod(citeText));
        }
        const sep = mode.language === 'en' ? '; ' : '；';
        const endDot = mode.language === 'en' ? '.' : '。';
        const combinedText = `${parts.join(sep)}${endDot}`;
        const fnId = footnotes.length + 1;
        footnotes.push({ id: fnId, codes, text: combinedText });
        secForMd += `[^${fnId}]`;
        secForDocx += makeInternalFootnoteToken(fnId);
      } else {
        // author_year 文内夹注
        const inlineParts = items.map((ev) =>
          unwrapOuterParens(ev.formatted.inline_author_year || ev.source_citation || ev.code),
        );
        const inlineStr =
          mode.language === 'en' ? `(${inlineParts.join('; ')})` : `（${inlineParts.join('；')}）`;
        secForMd += inlineStr;
        secForDocx += inlineStr;
      }

      lastIndex = m.index + m[0]!.length;
    }

    secForMd += normalizedSecMd.slice(lastIndex);
    secForDocx += normalizedSecMd.slice(lastIndex);

    mdSections.push(secForMd);
    docxBlocks.push(...parseAcademicMarkdownBlocks(secForDocx));
  }

  // 4. 参考文献排序与组装
  let bibliographyBlock: { heading: string; entries: string[] } | null = null;
  if (mode.includes_bibliography && bibliographyBySource.size > 0) {
    const rawEntries = [...bibliographyBySource.values()];
    const entries =
      mode.language === 'zh'
        ? [
            ...rawEntries.filter(isChineseText).sort((a, b) => a.localeCompare(b, 'zh-CN')),
            ...rawEntries.filter((x) => !isChineseText(x)).sort((a, b) => a.localeCompare(b, 'en')),
          ]
        : [...rawEntries].sort((a, b) => a.localeCompare(b, 'en'));
    bibliographyBlock = {
      heading: mode.language === 'en' ? 'References' : '参考文献',
      entries,
    };
  }

  // 5. 拼装完整 Markdown 成稿全文
  const includeEn = opts.include_en_abstract !== false;
  const mdOut: string[] = [`# ${ctx.manuscriptTitle}`, ''];
  if (project.author?.trim() || project.affiliation?.trim()) {
    const who = [project.author?.trim(), project.affiliation?.trim()].filter(Boolean).join('　');
    mdOut.push(`**${who}**`, '');
  }
  if (project.fund_note?.trim()) {
    mdOut.push(`> **${mode.language === 'en' ? 'Funding / Author Note' : '基金项目与作者注'}**：${project.fund_note.trim()}`, '');
  }
  if (project.abstract_zh?.trim()) {
    mdOut.push(`**【内容提要】** ${project.abstract_zh.trim()}`, '');
  }
  if (project.keywords_zh.length > 0) {
    mdOut.push(`**【关键词】** ${project.keywords_zh.join('；')}`, '');
  }
  if (includeEn && (project.title_en?.trim() || project.abstract_en?.trim() || project.keywords_en.length > 0)) {
    if (project.title_en?.trim() && project.title_en.trim() !== ctx.manuscriptTitle) {
      mdOut.push(`### ${project.title_en.trim()}`, '');
    }
    if (project.abstract_en?.trim()) {
      mdOut.push(`**Abstract:** ${project.abstract_en.trim()}`, '');
    }
    if (project.keywords_en.length > 0) {
      mdOut.push(`**Keywords:** ${project.keywords_en.join('; ')}`, '');
    }
  }
  mdOut.push('---', '', mdSections.join('\n\n'));

  if (bibliographyBlock && bibliographyBlock.entries.length > 0) {
    mdOut.push('', `## ${bibliographyBlock.heading}`, '');
    for (const entry of bibliographyBlock.entries) {
      mdOut.push(`- ${entry}`);
    }
  }

  if (footnotes.length > 0) {
    mdOut.push('', `## ${mode.language === 'en' ? 'Notes' : '注释'}`, '');
    for (const fn of footnotes) {
      mdOut.push(`[^${fn.id}]: ${fn.text}`);
    }
  }

  const fullMarkdown = `${mdOut.join('\n').trim()}\n`;

  // 6. 生成原生页下注 Word (.docx) 二进制并存入 R2
  const now = nowIso();
  const docxFootnotes: DocxFootnoteItem[] = footnotes.map((f) => ({ id: f.id, text: f.text }));
  const docxBytes = await buildManuscriptDocx({
    language: mode.language,
    title: ctx.manuscriptTitle,
    author: project.author,
    affiliation: project.affiliation,
    fund_note: project.fund_note,
    abstract_zh: project.abstract_zh,
    keywords_zh: project.keywords_zh,
    title_en: project.title_en,
    abstract_en: project.abstract_en,
    keywords_en: project.keywords_en,
    include_en_front_matter: includeEn,
    blocks: docxBlocks,
    footnotes: docxFootnotes,
    bibliography: bibliographyBlock,
    created_at_iso: now,
  });

  const docxSha256 = await sha256Hex(docxBytes.buffer.slice(docxBytes.byteOffset, docxBytes.byteOffset + docxBytes.byteLength) as ArrayBuffer);
  const artifactId = newId('pa');
  const nextVerRow = await db
    .prepare(`SELECT coalesce(max(version), 0) + 1 AS v FROM project_artifacts WHERE project_id = ? AND kind = 'manuscript'`)
    .bind(project.id)
    .first<{ v: number }>();
  const version = nextVerRow?.v ?? 1;
  const filenameStem = `${safeDownloadFilenameStem(ctx.manuscriptTitle)}_v${version}`;
  let docxR2Key: string | null = null;

  if (typeof env.PAPERS?.put === 'function') {
    docxR2Key = `projects/${project.id}/exports/${artifactId}.docx`;
    await env.PAPERS.put(docxR2Key, docxBytes, {
      httpMetadata: {
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      },
    });
  }

  const lintWarnings = lint.issues
    .filter((i) => i.severity === 'warning')
    .map((i) => `${i.section_key ? `[${i.section_key}] ` : ''}${i.message}`);

  const bodyWordCount = lint.metrics.total_body_words;
  const footnoteWordCount = footnotes.reduce((acc, f) => acc + countAcademicWords(f.text), 0);
  const bibliographyWordCount = (bibliographyBlock?.entries ?? []).reduce((acc, e) => acc + countAcademicWords(e), 0);
  const totalWithFootnotesWordCount = bodyWordCount + footnoteWordCount + bibliographyWordCount;

  const contentJson = {
    title: ctx.manuscriptTitle,
    target_journal: ctx.journal?.name_zh ?? null,
    citation_mode: mode,
    word_count: bodyWordCount,
    body_word_count: bodyWordCount,
    footnote_word_count: footnoteWordCount,
    bibliography_word_count: bibliographyWordCount,
    total_with_footnotes_word_count: totalWithFootnotesWordCount,
    abstract_zh_words: lint.metrics.abstract_zh_words,
    abstract_en_words: lint.metrics.abstract_en_words,
    section_manifest: ctx.sections.map((s) => ({
      section_key: s.section_key,
      heading: s.heading,
      artifact_id: s.artifact_id,
      version: s.version,
      status: s.status,
    })),
    footnote_count: footnotes.length,
    bibliography_count: bibliographyBlock?.entries.length ?? 0,
    docx_r2_key: docxR2Key,
    docx_size: docxBytes.byteLength,
    docx_sha256: docxSha256,
    filename_stem: filenameStem,
    download_urls: {
      docx: `/api/projects/${project.id}/exports/${artifactId}/file?format=docx`,
      md: `/api/projects/${project.id}/exports/${artifactId}/file?format=md`,
    },
    lint_summary: {
      warning_count: lint.warning_count,
      info_count: lint.info_count,
      cited_evidence_count: lint.metrics.cited_evidence_count,
      verified_cited_count: lint.metrics.verified_cited_count,
      external_cited_count: lint.metrics.external_cited_count,
    },
  };

  const newStage: ProjectStage = stageIdx('export') > stageIdx(project.current_stage) ? 'export' : project.current_stage;

  // 注意：成稿快照一律先以 draft 写入，避免多次导出快照时与已 approved 定稿发生唯一索引冲突。
  try {
    await db.batch([
      db
        .prepare(
          `INSERT INTO project_artifacts (id, project_id, kind, section_key, version, content_md, content_json, warnings, status,
                                          gate_override_reason, created_by, client, model, session_id, created_at, updated_at)
           VALUES (?, ?, 'manuscript', NULL, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          artifactId,
          project.id,
          version,
          fullMarkdown,
          JSON.stringify(contentJson),
          JSON.stringify(lintWarnings),
          recordedOverride,
          actor.actor,
          actor.client,
          actor.model ?? null,
          opts.session_id ?? null,
          now,
          now,
        ),
      db.prepare('UPDATE writing_projects SET current_stage = ?, updated_at = ? WHERE id = ?').bind(newStage, now, project.id),
      activityStmt(db, actor, {
        action: gateSkipped ? 'gate_skip' : 'create',
        entity_type: 'project_artifact',
        entity_id: artifactId,
        summary: `${project.title}｜${ARTIFACT_KIND_LABELS.manuscript} v${version}（纯正文 ${bodyWordCount} 字，含注总计 ${totalWithFootnotesWordCount} 字，注释 ${footnotes.length} 条，.docx ${Math.ceil(docxBytes.byteLength / 1024)} KB）`,
      }),
    ]);
  } catch (err) {
    if (docxR2Key && typeof env.PAPERS?.delete === 'function') {
      await env.PAPERS.delete(docxR2Key).catch(() => undefined);
    }
    throw err;
  }

  const saved = (await getArtifact(db, artifactId))!;
  return {
    artifact: saved,
    gate_skipped: gateSkipped,
    docx_bytes: docxBytes,
    summary: contentJson,
  };
}

/** 读取某个 manuscript 快照（传 'latest' 则取当前生效版本）的 .md 或 .docx 下载字节与安全响应头。 */
export async function getManuscriptExportDownload(
  env: Env,
  projectId: string,
  artifactIdOrLatest: string,
  format: 'md' | 'docx',
): Promise<{ body: Uint8Array | ReadableStream; headers: Record<string, string> } | null> {
  const art =
    artifactIdOrLatest === 'latest'
      ? await getEffectiveArtifact(env.DB, projectId, 'manuscript')
      : await getArtifact(env.DB, artifactIdOrLatest);
  if (!art || art.project_id !== projectId || art.kind !== 'manuscript') return null;

  const stem =
    typeof art.content_json.filename_stem === 'string' && art.content_json.filename_stem.trim()
      ? art.content_json.filename_stem.trim()
      : `${safeDownloadFilenameStem(String(art.content_json.title ?? 'manuscript'))}_v${art.version}`;

  if (format === 'md') {
    const bytes = new TextEncoder().encode(art.content_md);
    return {
      body: bytes,
      headers: exportDownloadHeaders('text/markdown; charset=utf-8', `${stem}.md`),
    };
  }

  const r2Key = typeof art.content_json.docx_r2_key === 'string' ? art.content_json.docx_r2_key : null;
  if (!r2Key) return null;
  const obj = await env.PAPERS.get(r2Key);
  if (!obj) return null;
  return {
    body: obj.body as ReadableStream | Uint8Array,
    headers: exportDownloadHeaders(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      `${stem}.docx`,
    ),
  };
}
