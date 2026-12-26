// 后台 API 客户端（同源 Cookie 会话）。

export class ApiError extends Error {
  constructor(
    public status: number,
    public body: { error?: string; [k: string]: unknown },
  ) {
    super(body?.error ?? `HTTP ${status}`);
  }
}

let onUnauthorized: (() => void) | null = null;
export const setUnauthorizedHandler = (fn: () => void) => {
  onUnauthorized = fn;
};

async function request<T>(method: string, path: string, body?: unknown, init: RequestInit = {}): Promise<T> {
  const isRaw = body instanceof Blob || body instanceof ArrayBuffer || body instanceof FormData;
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(body !== undefined && !isRaw ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
    body: body === undefined ? undefined : isRaw ? (body as BodyInit) : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    if (res.status === 401 && !path.startsWith('/auth/')) onUnauthorized?.();
    throw new ApiError(res.status, (data ?? {}) as { error?: string });
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  patch: <T>(path: string, body: unknown) => request<T>('PATCH', path, body),
  put: <T>(path: string, body: unknown, headers?: Record<string, string>) => request<T>('PUT', path, body, { headers }),
  del: <T>(path: string) => request<T>('DELETE', path),
};

export const qs = (params: Record<string, string | number | undefined | null>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
};

// ---------------------------------------------------------------------------
// 类型（与 Worker 返回结构对应）
// ---------------------------------------------------------------------------

export interface Author {
  name: string;
  affiliation?: string | null;
}

export interface Paper {
  id: string;
  file_sha256: string;
  title: string;
  title_en: string | null;
  subtitle: string | null;
  authors: Author[];
  journal_id: string | null;
  journal_name: string | null;
  pub_year: number | null;
  volume: string | null;
  issue: string | null;
  page_start: string | null;
  page_end: string | null;
  doi: string | null;
  clc_code: string | null;
  fund: string | null;
  keywords: string[];
  abstract: string | null;
  language: 'zh' | 'en';
  page_count: number;
  printed_page_offset: number | null;
  r2_key: string | null;
  file_size: number | null;
  status: string;
  status_updated_at: string;
  created_at: string;
  updated_at: string;
}

export interface Analysis {
  core_question: string | null;
  core_argument: string | null;
  research_design: string | null;
  contributions: string[];
  limitations: string | null;
  section_outline: { heading: string; section_type?: string; pdf_page_start: number; pdf_page_end: number }[];
  created_by: 'user' | 'ai';
  client: string | null;
  model: string | null;
  review_status: string;
  updated_at: string;
  reviewed_at: string | null;
}

export interface PaperTag {
  term_id: string;
  facet: string;
  name: string;
  source: 'user' | 'ai';
  review_status: string;
}

export interface Note {
  id: string;
  target_type: string;
  target_id: string | null;
  author: 'user' | 'ai';
  kind: string;
  content: string;
  session_id: string | null;
  client: string | null;
  created_at: string;
}

export interface Journal {
  id: string;
  name_zh: string;
  name_en: string | null;
  language: 'zh' | 'en';
  tier: string;
  tier_list_version: string | null;
  journal_group: string | null;
  sponsor: string | null;
  citation_style: string | null;
  submission_notes: string | null;
  paper_count?: number;
  card_count?: number;
  current_profile_version?: number | null;
  current_profile_status?: string | null;
}

export interface Term {
  id: string;
  facet: string;
  name: string;
  description: string | null;
  parent_id: string | null;
  aliases: string[];
  status: 'active' | 'proposed' | 'deprecated';
  created_by: 'user' | 'ai';
  client: string | null;
  usage_count?: number;
}

export interface PageRow {
  pdf_page: number;
  printed_page: string | null;
  body_text: string;
  footnote_text: string;
  text_source: string;
  quality: string;
}

export interface Activity {
  id: string;
  ts: string;
  actor: string;
  client: string | null;
  model: string | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  summary: string | null;
  diff: string | null;
}

export interface Session {
  id: string;
  client: string | null;
  model: string | null;
  goal: string | null;
  started_at: string;
  ended_at: string | null;
  paper_ids: string[];
  summary: string | null;
  decisions: string | null;
  open_questions: string | null;
}

export interface TokenRow {
  id: string;
  name: string;
  token_prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface AiStatus {
  configured: boolean;
  model: string;
  thinking: boolean;
  reasoning_effort: 'max';
}

export interface AiExtractedMeta {
  title: string;
  subtitle: string | null;
  title_en: string | null;
  authors: Author[];
  journal_id: string | null;
  journal_hint: string | null;
  journal_name?: string | null;
  journal_created?: boolean;
  pub_year: number | null;
  volume: string | null;
  issue: string | null;
  page_start: string | null;
  page_end: string | null;
  printed_page_offset: number | null;
  doi: string | null;
  clc_code: string | null;
  fund: string | null;
  keywords: string[];
  abstract: string | null;
  language: 'zh' | 'en';
}

export interface IndependentVar {
  name: string;
  description: string;
}

export interface MechanismStep {
  step: string;
  description: string;
  evidence_pages: number[];
}

export interface CompetingExplanation {
  explanation: string;
  proponents?: string | null;
  how_ruled_out: string;
  evidence_pages?: number[];
}

export interface EmpiricalCase {
  case: string;
  period?: string | null;
  role?: string | null;
}

export interface TheoryModel {
  id: string;
  paper_id: string;
  paper_title?: string;
  journal_id?: string | null;
  journal_name?: string | null;
  pub_year?: number | null;
  label: string;
  paradigm_term_id: string | null;
  paradigm_name: string | null;
  literature_critique: string | null;
  independent_vars: IndependentVar[];
  mechanism_chain: MechanismStep[];
  dependent_var: string | null;
  scope_conditions: string | null;
  competing_explanations: CompetingExplanation[];
  empirical_cases: EmpiricalCase[];
  created_by: 'user' | 'ai';
  client: string | null;
  model: string | null;
  review_status: string;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
}

export interface StyleCard {
  id: string;
  paper_id: string;
  paper_title?: string;
  pub_year?: number | null;
  journal_id: string | null;
  journal_name: string | null;
  language: 'zh' | 'en';
  section_type: string;
  move_term_id: string | null;
  move_name: string | null;
  abstract_skeleton: string;
  original_excerpt: string;
  excerpt_pdf_page: number;
  printed_page: string | null;
  connectors: string[];
  usage_notes: string | null;
  created_by: 'user' | 'ai';
  client: string | null;
  model: string | null;
  review_status: string;
  validation_warnings: string[];
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
}

export interface OAuthGrant {
  id: string;
  client_id: string;
  client_name: string;
  scope: string;
  created_at: string;
  last_used_at: string | null;
  access_expires_at: string;
  refresh_expires_at: string;
  revoked_at: string | null;
}

export interface JournalProfile {
  id: string;
  journal_id: string;
  version: number;
  is_current: boolean;
  based_on_paper_ids: string[];
  structure_patterns: string | null;
  preferred_moves: string | null;
  stylistic_traits: string | null;
  taboos: string | null;
  citation_format: string | null;
  summary: string | null;
  created_by: 'user' | 'ai';
  client: string | null;
  model: string | null;
  review_status: string;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
}

export interface JournalCorpusStats {
  paper_count: number;
  reviewed_paper_count: number;
  deep_read_paper_count: number;
  avg_page_count: number | null;
  theory_model_count: number;
  style_card_count: number;
  approved_card_count: number;
  section_distribution: { section_type: string; count: number }[];
  top_rhetorical_moves: { move_name: string; count: number; share_pct: number }[];
  top_paradigms: { name: string; count: number }[];
  top_methodologies: { name: string; count: number }[];
  papers: { id: string; title: string; pub_year: number | null; issue: string | null; page_count: number; status: string }[];
}

export interface JournalProfileBundle {
  journal: Journal;
  current_profile: JournalProfile | null;
  pending_draft: JournalProfile | null;
  requested_profile: JournalProfile | null;
  versions: JournalProfile[];
  corpus_stats?: JournalCorpusStats;
}

export interface JournalComparisonItem {
  journal: {
    id: string;
    name_zh: string;
    name_en: string | null;
    tier: string;
    group: string | null;
    sponsor: string | null;
    citation_style: string | null;
    submission_notes: string | null;
  };
  profile: {
    version: number;
    review_status: string;
    based_on_count: number;
    summary: string | null;
    structure_patterns: string | null;
    preferred_moves: string | null;
    stylistic_traits: string | null;
    taboos: string | null;
    citation_format: string | null;
  } | null;
  corpus_metrics: {
    paper_count: number;
    avg_page_count: number | null;
    theory_model_count: number;
    style_card_count: number;
    top_paradigms: { name: string; count: number }[];
    top_methodologies: { name: string; count: number }[];
    section_distribution: { section_type: string; count: number }[];
    focused_moves: { move_name: string; count: number }[];
  };
  representative_skeletons: {
    id: string;
    section_type: string;
    rhetorical_move: string | null;
    abstract_skeleton: string;
    connectors: string[];
    usage_notes: string | null;
    review_status: string;
  }[];
}

export interface JournalComparisonResult {
  focus: { section_type: string | null; section_label: string | null; rhetorical_move: string | null };
  journals: JournalComparisonItem[];
}

export interface WritingProjectListItem {
  id: string;
  title: string;
  direction: string;
  target_journal_ids: string[];
  target_journals: string[];
  current_stage: string;
  stage_label: string;
  status: 'active' | 'paused' | 'done' | 'archived';
  artifact_count: number;
  pending_review_count: number;
  updated_at: string;
  created_at: string;
}

export interface ProjectArtifactVersionSummary {
  id: string;
  version: number;
  status: string;
  client: string | null;
  model: string | null;
  created_at: string;
  review_note: string | null;
}

export interface ProjectArtifactFull {
  id: string;
  project_id: string;
  kind: string;
  section_key: string | null;
  version: number;
  status: string;
  warnings: string[];
  gate_override_reason: string | null;
  review_note: string | null;
  reviewed_by: string | null;
  created_by: 'user' | 'ai';
  client: string | null;
  model: string | null;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
  content_md: string;
  content_json: Record<string, unknown>;
}

export interface ManuscriptExportItem {
  id: string;
  version: number;
  status: string;
  created_at: string;
  reviewed_at: string | null;
  word_count: number | null;
  footnote_count: number;
  bibliography_count: number;
  citation_mode: string | null;
  citation_label: string | null;
  has_docx: boolean;
  docx_size: number | null;
  warnings: string[];
  download_urls: {
    docx: string;
    md: string;
  };
}

export interface ProjectStateResponse {
  project: {
    id: string;
    title: string;
    direction: string;
    target_journal_ids: string[];
    current_stage: string;
    stage_label: string;
    status: 'active' | 'paused' | 'done' | 'archived';
    abstract_zh: string | null;
    title_en: string | null;
    abstract_en: string | null;
    keywords_zh: string[];
    keywords_en: string[];
    author: string | null;
    affiliation: string | null;
    fund_note: string | null;
    created_at: string;
    updated_at: string;
  };
  target_journals: {
    id: string;
    name: string;
    role: string;
    tier: string;
    paper_count: number;
    card_count: number;
    profile: { version: number; review_status: string; summary: string | null } | null;
    warning: string | null;
  }[];
  gates: {
    kind: string;
    label: string;
    open: boolean;
    requires: { kind: string; label: string; need: string } | null;
    blocking_reason: string | null;
    stale: boolean;
  }[];
  artifacts: {
    kind: string;
    label: string;
    effective: { id: string; version: number; status: string; warnings: string[]; gate_override_reason: string | null } | null;
    versions: ProjectArtifactVersionSummary[];
  }[];
  evidence_summary: {
    total: number;
    verified: number;
    unverified_external: number;
    needs_user: number;
    attachment_count: number;
  };
  external_scan?: ProjectExternalScanSummary;
  section_progress: {
    section_key: string;
    heading: string;
    word_budget: number | null;
    in_current_outline: boolean;
    evidence_usable_count: number;
    evidence_gap_count: number;
    effective: { id: string; version: number; status: string; warnings: string[]; stale: boolean } | null;
    versions: ProjectArtifactVersionSummary[];
  }[];
  manuscript_exports?: ManuscriptExportItem[];
  next_step: string;
  project_notes: { id: string; author: string; kind: string; content: string; created_at: string }[];
  radar_item_count: number;
}

export interface EvidenceItem {
  id: string;
  code: string;
  placeholder: string;
  kind: string;
  kind_label: string;
  section_key: string | null;
  slot_hint: string | null;
  paper_id: string | null;
  paper_title?: string | null;
  pdf_page: number | null;
  printed_page: string | null;
  exact_quote_verified: boolean;
  claim_or_summary: string;
  excerpt: string | null;
  source_citation: string | null;
  attachment_id: string | null;
  status: string;
  status_label: string;
  warnings: string[];
  note: string | null;
  updated_at: string;
}

export interface EvidenceListResponse {
  total: number;
  counts: { verified: number; unverified_external: number; needs_user: number };
  items: EvidenceItem[];
  gaps: EvidenceItem[];
}

export interface ProjectAttachmentItem {
  id: string;
  filename: string;
  mime_type: string;
  file_size: number;
  kind: string;
  kind_label: string;
  description: string | null;
  has_r2_file: boolean;
  meta: Record<string, unknown>;
  preview: string | null;
  created_at: string;
}

export interface ManuscriptLintResponse {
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
  citation_mode: {
    mode: string;
    label: string;
    uses_footnotes: boolean;
    includes_bibliography: boolean;
    reason: string;
  };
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
  term_consistency: {
    variant_conflicts: { variants: { term: string; count: number; sections: string[] }[]; note: string }[];
    core_concepts: { concept: string; count: number; sections: string[]; missing: boolean }[];
  };
  issues: {
    severity: 'blocker' | 'warning' | 'info';
    category: string;
    code: string;
    section_key: string | null;
    message: string;
    suggestion?: string;
  }[];
  report_md: string;
}

export interface TrustedSourceItem {
  id: string;
  name: string;
  domain_pattern: string;
  tier: 'tier1_official' | 'tier2_scholarly_thinktank' | 'tier3_media' | 'blocked';
  tier_label: string;
  source_category: string;
  category_label: string;
  region: string | null;
  paywall_type: 'free' | 'metered' | 'paywall';
  paywall_label: string;
  usage_rule: string | null;
  citation_example: string | null;
  enabled: boolean;
  created_by: string;
  client: string | null;
  created_at: string;
  updated_at: string;
}

export interface TrustedSourcesListResponse {
  items: TrustedSourceItem[];
  counts: {
    total: number;
    tier1_official: number;
    tier2_scholarly_thinktank: number;
    tier3_media: number;
    blocked: number;
    paywall: number;
  };
}

export interface CitationPatternItem {
  id: string;
  origin_type: 'journal_synthesis' | 'library_paper' | 'external_report';
  origin_type_label: string;
  journal_id: string | null;
  journal_name: string | null;
  paper_id: string | null;
  paper_title: string | null;
  external_origin_name: string | null;
  cited_channel_type: string;
  cited_channel_label: string;
  preferred_outlets: string[];
  citation_role: string;
  how_cited_convention: string;
  sample_footnote: string | null;
  frequency_pct: number | null;
  taboo_or_pitfall: string | null;
  created_by: string;
  client: string | null;
  model: string | null;
  review_status: 'draft' | 'approved' | 'rejected';
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
}

export interface EmpiricalCitationProfile {
  paper_count: number;
  total_footnotes: number;
  repeat_shorthand_count: number;
  url_footnote_count: number;
  access_date_style: string | null;
  channel_breakdown: {
    channel: string;
    label: string;
    count: number;
    share_pct: number;
    top_outlets: { name: string; count: number }[];
    sample_footnotes: string[];
  }[];
  top_domains: { domain: string; tier: string; count: number }[];
  top_zh_journals: { name: string; count: number }[];
  top_en_outlets: { name: string; count: number }[];
  flagged_unreliable_urls: string[];
}

export interface JournalCitationStatsResponse {
  journal: Journal;
  empirical: EmpiricalCitationProfile;
  patterns: CitationPatternItem[];
}

export interface ProjectExternalSourceItem {
  id: string;
  project_id: string;
  title: string;
  url: string | null;
  domain: string | null;
  trusted_source_id: string | null;
  trusted_source_name?: string | null;
  tier: string;
  tier_label: string;
  source_category: string;
  authors_or_org: string | null;
  pub_year: number | null;
  pub_date: string | null;
  access_status: 'fetched_fulltext' | 'abstract_only_paywall' | 'metadata_only_paywall';
  access_status_label: string;
  paywall_notice: string | null;
  summary: string;
  key_claims_or_data: string | null;
  upstream_citations: {
    title: string;
    outlet_or_org?: string | null;
    channel_type?: string | null;
    url?: string | null;
    how_used?: string | null;
  }[];
  attachment_id: string | null;
  created_at: string;
}

export interface ProjectExternalScanSummary {
  completed: boolean;
  total: number;
  fetched_fulltext_count: number;
  paywall_needed_count: number;
  by_tier: Record<string, number>;
  paywall_items: {
    id: string;
    title: string;
    authors_or_org: string | null;
    pub_year: number | null;
    domain: string | null;
    url: string | null;
    access_status: string;
    paywall_notice: string | null;
  }[];
  items: ProjectExternalSourceItem[];
}

// ---------------------------------------------------------------------------
// P5 作者行文记忆 × 库内文法协同
// ---------------------------------------------------------------------------

export type StyleScopeLevel = 'global' | 'language' | 'section_type' | 'journal' | 'journal_section' | 'project';
export type StyleRuleKind = 'avoid' | 'prefer' | 'structure' | 'lexicon';
export type StyleRuleOrigin = 'user_correction' | 'user_edit' | 'user_endorsement' | 'journal_profile' | 'corpus_mined' | 'system_builtin';
export type StyleRuleStatus = 'candidate' | 'active' | 'narrowed' | 'retired' | 'rejected';
export type StyleVerdict = 'allowed_here' | 'disallowed_here' | 'never';
export type StyleReviewAction = 'activate' | 'narrow' | 'retire' | 'reject' | 'update';
export type StyleSeverity = 'hint' | 'warn';

export interface StyleCorpusEvidence {
  scanned_cards?: number;
  triggered_cards?: number;
  in_scope?: { scanned: number; triggered: number; label: string } | null;
  by_journal_section?: { journal: string | null; journal_id: string | null; section_type: string; total: number; triggered: number }[];
  baseline?: { journal: string | null; section_type: string; metric: string; p50: number; p90: number; samples: number }[];
  assessment?: string;
  computed_at?: string;
}

export interface StyleRuleSummary {
  id: string;
  version: number;
  status: StyleRuleStatus;
  statement: string;
  rule_kind: StyleRuleKind;
  scope: string;
  scope_level: StyleScopeLevel;
  journal_id: string | null;
  journal: string | null;
  section_type: string | null;
  language: 'zh' | 'en' | null;
  project_id: string | null;
  applies_when: string | null;
  exceptions: string | null;
  exempt_section_types: string[];
  severity: StyleSeverity;
  origin: StyleRuleOrigin;
  origin_label: string;
  user_quote: string | null;
  has_detector: boolean;
  detector: StyleDetectorSpec | null;
  suppression_level: 0 | 1 | 2;
  stats: {
    triggered: number;
    fixed: number;
    overridden: number;
    allowed_here: number;
    disallowed_here: number;
    firm_never: number;
  };
  priority: number;
  corpus_evidence: StyleCorpusEvidence;
  updated_at: string;
}

export interface StyleRuleListItem extends StyleRuleSummary {
  card_links: { tension: number; exemplifies: number; exception: number };
  adjudications: number;
}

export interface StyleConflictCase {
  case_kind: 'card' | 'corpus_passage';
  card_id: string | null;
  paper_id: string;
  paper_title: string;
  journal: string | null;
  section_type: string | null;
  section_label: string | null;
  pdf_page: number;
  printed_page: string | null;
  excerpt: string;
  abstract_skeleton: string | null;
  matched: string[];
  context_before: string;
  context_after: string;
  in_rule_scope: boolean;
}

export interface StyleConflictResponse {
  rule: StyleRuleSummary;
  cases: StyleConflictCase[];
  adjudicated: number;
  note: string;
}

export interface StyleAdjudication {
  id: string;
  rule_id: string;
  case_kind: string;
  card_id: string | null;
  paper_id: string | null;
  paper_title: string | null;
  pdf_page: number | null;
  printed_page: string | null;
  section_type: string | null;
  excerpt: string;
  context_before: string | null;
  context_after: string | null;
  verdict: StyleVerdict;
  user_reason: string;
  learned_condition: string | null;
  applies_to_section_type: string | null;
  client: string | null;
  created_at: string;
}

export interface StyleExemplar {
  id: string;
  rule_id: string | null;
  project_id: string | null;
  before_artifact_id: string | null;
  after_artifact_id: string | null;
  section_type: string | null;
  journal_id: string | null;
  before_text: string;
  after_text: string;
  before_skeleton: string | null;
  after_skeleton: string | null;
  diagnosis: string | null;
  author_of_after: 'user' | 'ai_approved' | 'ai';
  status: 'candidate' | 'gold' | 'rejected';
  created_at: string;
  updated_at: string;
}

export interface StyleRuleDetail {
  rule: StyleRuleSummary;
  rationale: string | null;
  review_note: string | null;
  adjudications: StyleAdjudication[];
  exemplars: StyleExemplar[];
}

export type StyleDetectorSpec =
  | { type: 'builtin'; id: string; params?: Record<string, unknown> }
  | { type: 'regex'; pattern: string; flags?: string; label?: string; min_in_window?: number; window_chars?: number };

export interface StyleRuleCreateInput {
  statement: string;
  rule_kind: StyleRuleKind;
  scope_level: StyleScopeLevel;
  journal_id?: string | null;
  section_type?: string | null;
  language?: 'zh' | 'en' | null;
  project_id?: string | null;
  rationale?: string | null;
  applies_when?: string | null;
  exceptions?: string | null;
  detector?: StyleDetectorSpec | null;
  severity?: StyleSeverity;
  origin?: Exclude<StyleRuleOrigin, 'system_builtin'>;
  user_quote?: string | null;
}

export interface StyleRulePatch {
  statement?: string;
  rule_kind?: StyleRuleKind;
  rationale?: string | null;
  applies_when?: string | null;
  exceptions?: string | null;
  scope_level?: StyleScopeLevel;
  journal_id?: string | null;
  section_type?: string | null;
  severity?: StyleSeverity;
  exempt_section_types?: string[];
  detector?: StyleDetectorSpec | null;
}

export interface StyleAdjudicationInput {
  case_kind: 'card' | 'corpus_passage' | 'draft_sentence';
  card_id?: string | null;
  paper_id?: string | null;
  pdf_page?: number | null;
  printed_page?: string | null;
  section_type?: string | null;
  excerpt: string;
  context_before?: string | null;
  context_after?: string | null;
  verdict: StyleVerdict;
  user_reason: string;
  learned_condition?: string | null;
  applies_to_section_type?: string | null;
}

interface StyleRuleBrief {
  id: string;
  statement: string;
  scope: string;
  status: StyleRuleStatus;
  suppression_level: number;
}

export interface StyleMemoryDigest {
  active_rules: StyleRuleBrief[];
  active_total: number;
  recent_changes: StyleRuleBrief[];
  pending_candidates: (StyleRuleBrief & { project_id: string | null; in_this_project: boolean })[];
  suppressed: StyleRuleBrief[];
  conflicts_awaiting_adjudication: { rule_id: string; unadjudicated_cards: number }[];
  instruction: string;
}

export interface StyleConsolidateResult {
  duplicates: { a: string; b: string; similarity: number; a_statement: string; b_statement: string }[];
  kind_conflicts: { avoid: string; prefer: string; note: string }[];
  stale_rules: { id: string; statement: string; created_at: string }[];
  narrowing_proposals: {
    id: string;
    statement: string;
    overridden: number;
    allowed_here: number;
    firm_never: number;
    exempt_section_types: string[];
    suggestion: string;
  }[];
  candidates_awaiting_scope: { id: string; statement: string; scope: string; project_id: string | null }[];
}

export interface StyleBaselinesResult {
  ok: boolean;
  papers_scanned: number;
  baselines: { journal_id: string; section_type: string; samples: number; papers: number }[];
}

/** 分节稿 content_json.style_check（保存时文风体检快照） */
export interface StyleCheckSnapshot {
  warnings?: string[];
  hints?: string[];
  triggered_rule_ids?: string[];
  warned_rule_ids?: string[];
  overridden_rule_ids?: string[];
  overridden?: { rule_id: string; reason: string | null; statement: string }[];
  baseline?: string | null;
  checked_at?: string;
}

export interface SectionRevisionResponse {
  ok: boolean;
  artifact: { id: string; version: number; status: string; warnings: string[]; created_at: string };
  gate_skipped: boolean;
  style_learning: { revision_pairs: number; before_artifact_id: string | null } | null;
}

export const styleApi = {
  listRules: (params: { status?: string; scope_level?: string; origin?: string; journal_id?: string; project_id?: string; q?: string; limit?: number } = {}) =>
    api.get<{ count: number; rules: StyleRuleListItem[] }>(`/style-rules${qs(params)}`),
  getRule: (id: string) => api.get<StyleRuleDetail>(`/style-rules/${encodeURIComponent(id)}`),
  createRule: (body: StyleRuleCreateInput) =>
    api.post<{ ok: boolean; rule: StyleRuleSummary; corpus_evidence: StyleCorpusEvidence; conflict_cases: StyleConflictCase[]; next_step: string }>(
      '/style-rules',
      body,
    ),
  reviewRule: (id: string, body: { action: StyleReviewAction; note?: string; patch?: StyleRulePatch }) =>
    api.post<{ ok: boolean; rule: StyleRuleSummary }>(`/style-rules/${encodeURIComponent(id)}/review`, body),
  conflicts: (id: string, params: { limit?: number; include_adjudicated?: boolean; journal_id?: string; section_type?: string } = {}) =>
    api.get<StyleConflictResponse>(
      `/style-rules/${encodeURIComponent(id)}/conflicts${qs({
        limit: params.limit,
        include_adjudicated: params.include_adjudicated ? 'true' : undefined,
        journal_id: params.journal_id,
        section_type: params.section_type,
      })}`,
    ),
  adjudicate: (id: string, body: StyleAdjudicationInput) =>
    api.post<{ ok: boolean; adjudication_id: string; rule: StyleRuleSummary; hints: string[] }>(
      `/style-rules/${encodeURIComponent(id)}/adjudications`,
      body,
    ),
  digest: (projectId?: string) => api.get<StyleMemoryDigest>(`/style-memory/digest${qs({ project_id: projectId })}`),
  consolidate: () => api.get<StyleConsolidateResult>('/style-memory/consolidate'),
  recomputeBaselines: (journalId?: string | null) => api.post<StyleBaselinesResult>('/style-memory/baselines', { journal_id: journalId ?? null }),
  listExemplars: (params: { rule_id?: string; project_id?: string; status?: string; limit?: number } = {}) =>
    api.get<{ items: StyleExemplar[] }>(`/style-exemplars${qs(params)}`),
  curateExemplar: (
    id: string,
    body: { status?: 'candidate' | 'gold' | 'rejected'; diagnosis?: string; before_skeleton?: string; after_skeleton?: string; rule_id?: string },
  ) => api.post<{ ok: boolean; exemplar: StyleExemplar | null }>(`/style-exemplars/${encodeURIComponent(id)}`, body),
  saveSectionRevision: (projectId: string, sectionKey: string, body: { content_md: string; base_artifact_id?: string | null; approve?: boolean; overwrite_approved?: boolean }) =>
    api.post<SectionRevisionResponse>(`/projects/${encodeURIComponent(projectId)}/sections/${encodeURIComponent(sectionKey)}/revision`, body),
};

