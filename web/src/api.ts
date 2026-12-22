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
  const isRaw = body instanceof Blob || body instanceof ArrayBuffer;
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
