import type { Actor, Env } from '../env';
import { normalizeForExcerptMatch, verifyExcerptOnPages } from '../domain/excerpt';
import { clip, d1LikePattern, newId, nowIso, parseJson } from '../lib/util';
import { extractEvidenceCodesFromMarkdown } from '../domain/draft-checks';
import type { EvidencePayload, EvidenceUpdate, ExternalBibliographyInput } from '../schemas';
import {
  ATTACHMENT_KIND_LABELS,
  EVIDENCE_KIND_LABELS,
  EVIDENCE_STATUS_LABELS,
  INLINE_SAFE_ATTACHMENT_MIMES,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_SUMMARY_BYTES,
  PROJECT_STAGES,
  type AttachmentKind,
  type EvidenceKind,
  type EvidenceStatus,
  type ProjectStage,
} from '../shared/constants';
import { activityStmt } from './activity';
import { getJournal } from './journals';
import { getPaper, type PageRow, type PaperRow } from './papers';
import { checkGate, getEffectiveArtifact, getWritingProject, type WritingProjectRow } from './projects';
import {
  assertHttpCitationUrl,
  evaluateUrlAgainstWhitelist,
  extractUrlsFromText,
  hasAiSearchTrackingParam,
  listTrustedSourcesForEnforcement,
} from './sources';
import { DomainValidationError } from './theory';
import { formatAcademicCitations, formatExternalCitations, type ExternalBibliography } from './writing';

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

export interface ProjectAttachmentRow {
  id: string;
  project_id: string;
  filename: string;
  mime_type: string;
  file_size: number;
  sha256: string | null;
  r2_key: string | null;
  kind: AttachmentKind;
  kind_label: string;
  description: string | null;
  extracted_text: string;
  meta: Record<string, unknown>;
  created_by: 'user' | 'ai';
  client: string | null;
  created_at: string;
}

type RawAttachment = Omit<ProjectAttachmentRow, 'kind_label' | 'meta'> & { meta_json: string };

const toAttachment = (r: RawAttachment): ProjectAttachmentRow => {
  const { meta_json, ...rest } = r;
  return {
    ...rest,
    kind_label: ATTACHMENT_KIND_LABELS[r.kind] ?? r.kind,
    meta: parseJson<Record<string, unknown>>(meta_json, {}),
  };
};

export interface EvidenceItemRow {
  id: string;
  project_id: string;
  code: string;
  placeholder: string;
  kind: EvidenceKind;
  kind_label: string;
  section_key: string | null;
  slot_hint: string | null;
  paper_id: string | null;
  pdf_page: number | null;
  printed_page: string | null;
  matched_in: 'body' | 'footnote' | 'cross_page' | null;
  exact_quote_verified: boolean;
  claim_or_summary: string;
  excerpt: string | null;
  source_citation: string | null;
  formatted_citations: Record<string, string>;
  bibliography: ExternalBibliography;
  attachment_id: string | null;
  status: EvidenceStatus;
  status_label: string;
  warnings: string[];
  note: string | null;
  created_by: 'user' | 'ai';
  client: string | null;
  model: string | null;
  session_id: string | null;
  created_at: string;
  updated_at: string;
}

type RawEvidence = Omit<
  EvidenceItemRow,
  'placeholder' | 'kind_label' | 'status_label' | 'exact_quote_verified' | 'formatted_citations' | 'warnings' | 'bibliography'
> & {
  exact_quote_verified: number;
  formatted_citations: string;
  warnings: string;
  bib_json?: string | null;
};

const toEvidence = (r: RawEvidence): EvidenceItemRow => {
  const { bib_json, ...rest } = r;
  return {
    ...rest,
    placeholder: `[[${r.code}]]`,
    kind_label: EVIDENCE_KIND_LABELS[r.kind] ?? r.kind,
    status_label: EVIDENCE_STATUS_LABELS[r.status] ?? r.status,
    exact_quote_verified: Boolean(r.exact_quote_verified),
    formatted_citations: parseJson<Record<string, string>>(r.formatted_citations, {}),
    bibliography: parseJson<ExternalBibliography>(bib_json ?? '{}', {}),
    warnings: parseJson<string[]>(r.warnings, []),
  };
};

export interface OutlineSectionSlot {
  section_key: string;
  heading: string;
  section_type: string;
  purpose: string;
  moves: string[];
  word_budget: number;
  evidence_slots: string[];
  citation_slots: string[];
}

// ---------------------------------------------------------------------------
// 项目外部附件（D1 文本索引 + R2 原件存储）
// ---------------------------------------------------------------------------

const MAX_EXTRACTED_TEXT_CHARS = 200_000;
const TEXT_EXT_RE = /\.(csv|tsv|txt|md|markdown|json|jsonl|tex|bib|ris|xml|yaml|yml)$/i;

export function attachmentR2Key(projectId: string, attId: string, filename: string): string {
  const safe = filename.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '_').slice(0, 120) || 'attachment';
  return `projects/${projectId}/attachments/${attId}_${safe}`;
}

function parseDelimitedLine(line: string, delim: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delim && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

export function decodeAttachmentTextPrefix(
  bytes: Uint8Array,
  maxBytes = MAX_ATTACHMENT_SUMMARY_BYTES,
): { text: string; source_truncated: boolean } {
  const truncated = bytes.byteLength > maxBytes;
  const view = truncated ? bytes.subarray(0, maxBytes) : bytes;
  return {
    text: new TextDecoder('utf-8', { fatal: false }).decode(view),
    source_truncated: truncated,
  };
}

export function clipAttachmentTextPrefix(rawText: string, maxChars = MAX_ATTACHMENT_SUMMARY_BYTES): { text: string; source_truncated: boolean } {
  if (rawText.length <= maxChars) return { text: rawText, source_truncated: false };
  return { text: rawText.slice(0, maxChars), source_truncated: true };
}

function dropIncompleteTrailingLine(text: string, sourceTruncated: boolean): string {
  if (!sourceTruncated) return text;
  const idx = text.lastIndexOf('\n');
  return idx >= 0 ? text.slice(0, idx + 1) : text;
}

export function summarizeAttachmentText(
  filename: string,
  mimeType: string,
  rawText: string,
  opts: { source_truncated?: boolean } = {},
): { extracted_text: string; meta: Record<string, unknown> } {
  const sourceTruncated = Boolean(opts.source_truncated);
  const cleanFull = rawText.replace(/\r\n/g, '\n').replace(/\u0000/g, '');
  const clean = dropIncompleteTrailingLine(cleanFull, sourceTruncated);
  const isTsv = /\.tsv$/i.test(filename) || mimeType.includes('tab-separated');
  const isCsv = isTsv || /\.csv$/i.test(filename) || mimeType.includes('csv');

  if (isCsv) {
    const delim = isTsv ? '\t' : ',';
    const lines = clean.split('\n').filter((l) => l.trim().length > 0);
    const columns = lines[0] ? parseDelimitedLine(lines[0], delim) : [];
    const dataRows = lines.slice(1);
    const sampleRows = dataRows.slice(0, 10).map((ln) => parseDelimitedLine(ln, delim));
    return {
      extracted_text: clean.slice(0, MAX_EXTRACTED_TEXT_CHARS),
      meta: {
        format: isTsv ? 'tsv' : 'csv',
        column_count: columns.length,
        columns: columns.slice(0, 60),
        row_count: dataRows.length,
        sample_rows: sampleRows,
        truncated: sourceTruncated || clean.length > MAX_EXTRACTED_TEXT_CHARS,
        row_count_is_prefix: sourceTruncated,
      },
    };
  }

  const lineCount = clean ? clean.split('\n').length : 0;
  return {
    extracted_text: clean.slice(0, MAX_EXTRACTED_TEXT_CHARS),
    meta: {
      char_count: clean.length,
      line_count: lineCount,
      truncated: sourceTruncated || clean.length > MAX_EXTRACTED_TEXT_CHARS,
    },
  };
}

const INLINE_SAFE_MIME_SET = new Set<string>(INLINE_SAFE_ATTACHMENT_MIMES);
const EXT_TO_SAFE_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  text: 'text/plain',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

export function normalizeAttachmentMime(mime: string | null | undefined): string {
  return (mime ?? '').split(';')[0]!.trim().toLowerCase();
}

export function attachmentDownloadHeaders(mimeType: string, filename: string): Record<string, string> {
  const mime = normalizeAttachmentMime(mimeType);
  const ext = filename.includes('.') ? filename.slice(filename.lastIndexOf('.') + 1).toLowerCase() : '';
  let inlineMime: string | null = null;
  if (INLINE_SAFE_MIME_SET.has(mime) || mime === 'image/jpg') {
    inlineMime = mime === 'image/jpg' ? 'image/jpeg' : mime;
  } else if ((!mime || mime === 'application/octet-stream') && EXT_TO_SAFE_MIME[ext]) {
    inlineMime = EXT_TO_SAFE_MIME[ext]!;
  }

  const encoded = encodeURIComponent(filename);
  const headers: Record<string, string> = {
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cache-control': 'private, max-age=300',
  };
  if (inlineMime) {
    headers['content-type'] = inlineMime === 'text/plain' ? 'text/plain; charset=utf-8' : inlineMime;
    headers['content-disposition'] = `inline; filename*=UTF-8''${encoded}`;
  } else {
    headers['content-type'] = 'application/octet-stream';
    headers['content-disposition'] = `attachment; filename*=UTF-8''${encoded}`;
  }
  return headers;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface CreateAttachmentInput {
  filename: string;
  mime_type?: string | null;
  kind?: AttachmentKind;
  description?: string | null;
  bytes?: Uint8Array | null;
  extracted_text?: string | null;
}

export async function createProjectAttachment(
  env: Env,
  projectId: string,
  input: CreateAttachmentInput,
  actor: Actor,
): Promise<ProjectAttachmentRow> {
  const project = await getWritingProject(env.DB, projectId);
  if (!project) throw new DomainValidationError('not_found', `写作项目 ${projectId} 不存在。`);

  const filename = input.filename.trim();
  if (!filename) throw new DomainValidationError('invalid_attachment', '附件文件名不能为空。');
  const mime = (input.mime_type?.trim() || 'application/octet-stream').slice(0, 120);
  const kind: AttachmentKind = input.kind ?? (/\.(csv|tsv|xlsx?)$/i.test(filename) ? 'data' : 'other');

  const encoder = new TextEncoder();
  const bytes =
    input.bytes ??
    (input.extracted_text != null ? encoder.encode(input.extracted_text) : null);
  const fileSize = bytes?.byteLength ?? 0;
  if (fileSize > MAX_ATTACHMENT_BYTES) {
    throw new DomainValidationError('file_too_large', `附件超过上限（${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB）。`);
  }

  const sha = bytes && bytes.byteLength > 0 ? await sha256Hex(bytes) : null;
  const id = newId('att');
  let r2Key: string | null = null;
  try {
    if (bytes && bytes.byteLength > 0 && typeof env.PAPERS?.put === 'function') {
      r2Key = attachmentR2Key(project.id, id, filename);
      await env.PAPERS.put(r2Key, bytes, {
        httpMetadata: { contentType: mime },
        customMetadata: { project_id: project.id, filename: encodeURIComponent(filename).slice(0, 500) },
      });
    }

    let rawText = '';
    let sourceTruncated = false;
    if (input.extracted_text != null && input.extracted_text !== '') {
      const clipped = clipAttachmentTextPrefix(input.extracted_text);
      rawText = clipped.text;
      sourceTruncated = clipped.source_truncated;
    } else if (bytes && (mime.startsWith('text/') || mime.includes('json') || mime.includes('csv') || TEXT_EXT_RE.test(filename))) {
      const decoded = decodeAttachmentTextPrefix(bytes);
      rawText = decoded.text;
      sourceTruncated = decoded.source_truncated;
    }
    const { extracted_text, meta } = summarizeAttachmentText(filename, mime, rawText, { source_truncated: sourceTruncated });
    const now = nowIso();

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO project_attachments (id, project_id, filename, mime_type, file_size, sha256, r2_key, kind,
                                          description, extracted_text, meta_json, created_by, client, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        id,
        project.id,
        filename,
        mime,
        fileSize,
        sha,
        r2Key,
        kind,
        input.description?.trim() || null,
        extracted_text,
        JSON.stringify(meta),
        actor.actor,
        actor.client,
        now,
      ),
      env.DB.prepare('UPDATE writing_projects SET updated_at = ? WHERE id = ?').bind(now, project.id),
      activityStmt(env.DB, actor, {
        action: 'create',
        entity_type: 'project_attachment',
        entity_id: id,
        summary: `${project.title}｜上传附件 ${filename}（${ATTACHMENT_KIND_LABELS[kind]}）`,
      }),
    ]);
  } catch (err) {
    if (r2Key && typeof env.PAPERS?.delete === 'function') {
      await env.PAPERS.delete(r2Key).catch(() => undefined);
    }
    throw err;
  }

  return (await getProjectAttachmentRow(env.DB, project.id, id))!;
}

async function getProjectAttachmentRow(db: D1Database, projectId: string, attId: string): Promise<ProjectAttachmentRow | null> {
  const r = await db
    .prepare('SELECT * FROM project_attachments WHERE id = ? AND project_id = ?')
    .bind(attId, projectId)
    .first<RawAttachment>();
  return r ? toAttachment(r) : null;
}

export async function listProjectAttachments(db: D1Database, projectId: string) {
  const { results } = await db
    .prepare(
      `SELECT id, project_id, filename, mime_type, file_size, sha256, r2_key, kind, description,
              substr(extracted_text, 1, 600) AS extracted_text, meta_json, created_by, client, created_at
       FROM project_attachments WHERE project_id = ? ORDER BY created_at DESC`,
    )
    .bind(projectId)
    .all<RawAttachment>();
  return results.map((r) => {
    const a = toAttachment(r);
    return {
      id: a.id,
      filename: a.filename,
      mime_type: a.mime_type,
      file_size: a.file_size,
      kind: a.kind,
      kind_label: a.kind_label,
      description: a.description,
      has_r2_file: Boolean(a.r2_key),
      meta: a.meta,
      preview: a.extracted_text ? clip(a.extracted_text, 300) : null,
      created_by: a.created_by,
      client: a.client,
      created_at: a.created_at,
    };
  });
}

export async function readProjectAttachment(
  db: D1Database,
  projectId: string,
  attId: string,
  opts: { offset?: number; max_chars?: number } = {},
) {
  const a = await getProjectAttachmentRow(db, projectId, attId);
  if (!a) return null;
  const offset = Math.max(0, opts.offset ?? 0);
  const maxChars = Math.min(Math.max(opts.max_chars ?? 12_000, 200), 60_000);
  const slice = a.extracted_text.slice(offset, offset + maxChars);
  return {
    id: a.id,
    project_id: a.project_id,
    filename: a.filename,
    mime_type: a.mime_type,
    file_size: a.file_size,
    kind: a.kind,
    kind_label: a.kind_label,
    description: a.description,
    r2_key: a.r2_key,
    meta: a.meta,
    total_extracted_chars: a.extracted_text.length,
    offset,
    returned_chars: slice.length,
    has_more: offset + slice.length < a.extracted_text.length,
    text: slice,
    created_at: a.created_at,
  };
}

export async function deleteProjectAttachment(env: Env, projectId: string, attId: string, actor: Actor): Promise<boolean> {
  const a = await getProjectAttachmentRow(env.DB, projectId, attId);
  if (!a) return false;
  if (a.r2_key && typeof env.PAPERS?.delete === 'function') {
    await env.PAPERS.delete(a.r2_key).catch(() => undefined);
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM project_attachments WHERE id = ? AND project_id = ?').bind(attId, projectId),
    activityStmt(env.DB, actor, {
      action: 'delete',
      entity_type: 'project_attachment',
      entity_id: attId,
      summary: `删除项目附件 ${a.filename}`,
    }),
  ]);
  return true;
}

// ---------------------------------------------------------------------------
// 大纲槽位读取
// ---------------------------------------------------------------------------

export async function loadProjectOutlineSections(
  db: D1Database,
  projectId: string,
): Promise<{ artifact_id: string; status: string; target_journal: string | null; sections: OutlineSectionSlot[] } | null> {
  const outline = await getEffectiveArtifact(db, projectId, 'outline');
  if (!outline) return null;
  const rawSections = Array.isArray(outline.content_json.sections) ? outline.content_json.sections : [];
  const sections: OutlineSectionSlot[] = rawSections
    .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === 'object' && typeof (s as { section_key?: unknown }).section_key === 'string'))
    .map((s) => ({
      section_key: String(s.section_key),
      heading: String(s.heading ?? s.section_key),
      section_type: String(s.section_type ?? 'introduction'),
      purpose: String(s.purpose ?? ''),
      moves: Array.isArray(s.moves) ? s.moves.map(String) : [],
      word_budget: typeof s.word_budget === 'number' ? s.word_budget : 2000,
      evidence_slots: Array.isArray(s.evidence_slots) ? s.evidence_slots.map(String) : [],
      citation_slots: Array.isArray(s.citation_slots) ? s.citation_slots.map(String) : [],
    }));
  return {
    artifact_id: outline.id,
    status: outline.status,
    target_journal: typeof outline.content_json.target_journal === 'string' ? outline.content_json.target_journal : null,
    sections,
  };
}

// ---------------------------------------------------------------------------
// 证据台账：库内引文自动核验与页下注格式化
// ---------------------------------------------------------------------------

interface VerifiedLibraryFields {
  paper_id: string;
  pdf_page: number | null;
  printed_page: string | null;
  matched_in: 'body' | 'footnote' | 'cross_page' | null;
  exact_quote_verified: boolean;
  source_citation: string;
  formatted_citations: Record<string, string>;
  status: EvidenceStatus;
  warnings: string[];
}

async function primaryJournalLang(db: D1Database, project: WritingProjectRow): Promise<'zh' | 'en'> {
  const jid = project.target_journal_ids[0];
  if (!jid) return 'zh';
  const j = await getJournal(db, jid);
  return j?.language ?? 'zh';
}

async function buildPaperCitations(
  db: D1Database,
  paper: PaperRow,
  pdfPage: number | null,
  printedPage: string | null,
  targetLang: 'zh' | 'en',
): Promise<{ defaultCitation: string; formatted: Record<string, string> }> {
  const journal = paper.journal_id ? await getJournal(db, paper.journal_id) : null;
  const formatted = formatAcademicCitations({
    language: paper.language,
    title: paper.title,
    subtitle: paper.subtitle,
    authors: paper.authors,
    journal_name: paper.journal_name ?? journal?.name_zh ?? null,
    journal_name_en: journal?.name_en ?? null,
    pub_year: paper.pub_year,
    volume: paper.volume,
    issue: paper.issue,
    page_start: paper.page_start,
    page_end: paper.page_end,
    printed_page: printedPage,
    pdf_page: pdfPage ?? 1,
  });
  const rec: Record<string, string> = {
    cssci_footnote: formatted.cssci_footnote,
    ssci_footnote: formatted.ssci_footnote,
    inline_author_year: formatted.inline_author_year,
    cssci_bibliography: formatted.cssci_bibliography,
    ssci_bibliography: formatted.ssci_bibliography,
    cssci_short: formatted.cssci_short,
    ssci_short: formatted.ssci_short,
    ...(formatted.page_warning ? { page_warning: formatted.page_warning } : {}),
  };
  const defaultCitation = targetLang === 'en' ? formatted.ssci_footnote : formatted.cssci_footnote;
  return { defaultCitation, formatted: rec };
}

async function verifyAndFormatLibraryEvidence(
  db: D1Database,
  project: WritingProjectRow,
  kind: 'library_quote' | 'library_paraphrase',
  input: {
    paper_id?: string | null;
    pdf_page?: number | null;
    excerpt?: string | null;
    claim_or_summary: string;
  },
): Promise<VerifiedLibraryFields> {
  const paperId = input.paper_id?.trim() || '';
  if (!paperId) {
    throw new DomainValidationError('invalid_evidence', `「${EVIDENCE_KIND_LABELS[kind]}」必须提供库内 paper_id。`);
  }
  const paper = await getPaper(db, paperId);
  if (!paper) {
    throw new DomainValidationError('unknown_paper_ids', `论文 ${paperId} 在库内不存在，请先用 list_papers / verify_citation 核对真实 ID。`);
  }

  const { results: pages } = await db
    .prepare('SELECT pdf_page, printed_page, body_text, footnote_text, text_source, quality FROM paper_pages WHERE paper_id = ? ORDER BY pdf_page')
    .bind(paper.id)
    .all<PageRow>();

  const targetLang = await primaryJournalLang(db, project);
  const warnings: string[] = [];
  const excerpt = input.excerpt?.trim() || null;

  if (kind === 'library_quote') {
    if (!excerpt) {
      throw new DomainValidationError(
        'quote_not_verified',
        '库内逐字引语（library_quote）必须提供连续原文摘录 excerpt；若仅做观点概括，请改用 library_paraphrase。',
      );
    }
    if (!pages.length) {
      throw new DomainValidationError('quote_not_verified', `论文 ${paper.id} 尚无分页文本，无法逐字核验直接引语。`);
    }

    let matchedPage: number | null = null;
    let matchedIn: 'body' | 'footnote' | 'cross_page' | null = null;

    if (input.pdf_page != null) {
      const check = verifyExcerptOnPages(excerpt, input.pdf_page, pages, paper.page_count);
      if (check.ok) {
        matchedPage = check.matched_pdf_page;
        matchedIn = check.matched_in;
        if (check.adjusted_from && check.adjusted_from !== check.matched_pdf_page) {
          warnings.push(`传入 pdf_page=${check.adjusted_from} 与原文位置差 1 页，已自动校准至 PDF 第 ${check.matched_pdf_page} 页。`);
        }
      } else if (check.found_pdf_page) {
        matchedPage = check.found_pdf_page;
        matchedIn = check.found_in ?? 'body';
        warnings.push(`传入 pdf_page=${input.pdf_page} 未命中，已在同篇 PDF 第 ${matchedPage} 页找到逐字一致原句并自动校准。`);
      } else {
        throw new DomainValidationError('quote_not_verified', check.reason);
      }
    } else {
      // 未指定 pdf_page 时在全篇逐页查找逐字匹配
      const probe = verifyExcerptOnPages(excerpt, 1, pages, paper.page_count);
      if (probe.ok) {
        matchedPage = probe.matched_pdf_page;
        matchedIn = probe.matched_in;
      } else if (probe.found_pdf_page) {
        matchedPage = probe.found_pdf_page;
        matchedIn = probe.found_in ?? 'body';
      } else {
        throw new DomainValidationError(
          'quote_not_verified',
          probe.code === 'excerpt_too_short' || probe.code === 'ellipsis_elision'
            ? probe.reason
            : `excerpt 未能在论文《${paper.title}》任何一页逐字匹配。请先调用 verify_citation 或 read_paper_pages 复制真实连续原句，或改用 library_paraphrase。`,
        );
      }
    }

    const pgRow = pages.find((p) => p.pdf_page === matchedPage) ?? null;
    const printedPage = pgRow?.printed_page ?? null;
    if (pgRow && pgRow.quality !== 'ok') {
      warnings.push(`PDF 第 ${matchedPage} 页文本质量标记为 ${pgRow.quality}（${pgRow.text_source}），引用前建议对照原 PDF。`);
    }
    if (!printedPage) {
      warnings.push(`论文《${paper.title}》PDF 第 ${matchedPage} 页尚未记录原刊印刷页码，请核对 printed_page_offset。`);
    }
    const { defaultCitation, formatted } = await buildPaperCitations(db, paper, matchedPage, printedPage, targetLang);
    return {
      paper_id: paper.id,
      pdf_page: matchedPage,
      printed_page: printedPage,
      matched_in: matchedIn,
      exact_quote_verified: true,
      source_citation: defaultCitation,
      formatted_citations: formatted,
      status: 'verified',
      warnings,
    };
  }

  // library_paraphrase：库内观点转述
  let resolvedPdfPage: number | null = input.pdf_page ?? null;
  let matchedIn: 'body' | 'footnote' | 'cross_page' | null = null;
  let exactVerified = false;

  if (resolvedPdfPage != null) {
    if (resolvedPdfPage < 1 || resolvedPdfPage > Math.max(paper.page_count, 1)) {
      throw new DomainValidationError(
        'page_out_of_range',
        `pdf_page=${resolvedPdfPage} 超出论文《${paper.title}》页码范围（1..${paper.page_count}）。`,
      );
    }
    if (excerpt && pages.length) {
      const check = verifyExcerptOnPages(excerpt, resolvedPdfPage, pages, paper.page_count);
      if (check.ok) {
        resolvedPdfPage = check.matched_pdf_page;
        matchedIn = check.matched_in;
        exactVerified = true;
      } else if (check.found_pdf_page) {
        resolvedPdfPage = check.found_pdf_page;
        matchedIn = check.found_in ?? 'body';
        exactVerified = true;
        warnings.push(`转述附带的 excerpt 实际位于 PDF 第 ${resolvedPdfPage} 页，已自动校准页码。`);
      }
    }
  } else if (excerpt && pages.length && normalizeForExcerptMatch(excerpt).length >= 8) {
    const probe = verifyExcerptOnPages(excerpt, 1, pages, paper.page_count);
    if (probe.ok) {
      resolvedPdfPage = probe.matched_pdf_page;
      matchedIn = probe.matched_in;
      exactVerified = true;
    } else if (probe.found_pdf_page) {
      resolvedPdfPage = probe.found_pdf_page;
      matchedIn = probe.found_in ?? 'body';
      exactVerified = true;
    }
  }

  const pgRow = resolvedPdfPage != null ? (pages.find((p) => p.pdf_page === resolvedPdfPage) ?? null) : null;
  const printedPage = pgRow?.printed_page ?? null;
  if (resolvedPdfPage == null) {
    warnings.push('观点转述尚未锚定具体页码（当前页下注采用全篇起止页），若针对特定段落建议补充 pdf_page。');
  } else if (!printedPage) {
    warnings.push(`论文《${paper.title}》PDF 第 ${resolvedPdfPage} 页尚未记录原刊印刷页码。`);
  }
  const { defaultCitation, formatted } = await buildPaperCitations(db, paper, resolvedPdfPage, printedPage, targetLang);
  return {
    paper_id: paper.id,
    pdf_page: resolvedPdfPage,
    printed_page: printedPage,
    matched_in: matchedIn,
    exact_quote_verified: exactVerified,
    source_citation: defaultCitation,
    formatted_citations: formatted,
    status: 'verified',
    warnings,
  };
}

// ---------------------------------------------------------------------------
// 证据台账 CRUD
// ---------------------------------------------------------------------------

async function nextEvidenceSeq(db: D1Database, projectId: string): Promise<{ seq: number; code: string }> {
  const [projRow, codesRes] = await Promise.all([
    db.prepare('SELECT evidence_seq FROM writing_projects WHERE id = ?').bind(projectId).first<{ evidence_seq?: number }>(),
    db.prepare('SELECT code FROM evidence_items WHERE project_id = ?').bind(projectId).all<{ code: string }>(),
  ]);
  let max = projRow?.evidence_seq ?? 0;
  for (const r of codesRes.results) {
    const m = /^E(\d+)$/i.exec(r.code.trim());
    if (m) max = Math.max(max, Number(m[1]));
  }
  const seq = max + 1;
  return { seq, code: `E${seq}` };
}

export async function getEvidence(db: D1Database, projectId: string, idOrCode: string): Promise<EvidenceItemRow | null> {
  const key = idOrCode.trim();
  const byCode = /^E\d+$/i.test(key);
  const r = await db
    .prepare(`SELECT * FROM evidence_items WHERE project_id = ? AND ${byCode ? 'upper(code) = upper(?)' : 'id = ?'}`)
    .bind(projectId, key)
    .first<RawEvidence>();
  return r ? toEvidence(r) : null;
}

const stageIdx = (s: ProjectStage) => PROJECT_STAGES.indexOf(s);

function normalizeBibliography(input: ExternalBibliographyInput | ExternalBibliography | null | undefined): ExternalBibliography {
  if (!input) return {};
  const authors = Array.isArray(input.authors) ? input.authors.map((a) => String(a).trim()).filter(Boolean) : undefined;
  return {
    ...(authors?.length ? { authors } : {}),
    title: input.title?.trim() || null,
    container_title: input.container_title?.trim() || null,
    year: input.year ?? null,
    volume: input.volume?.trim() || null,
    issue: input.issue?.trim() || null,
    pages: input.pages?.trim() || null,
    publisher: input.publisher?.trim() || null,
    place: input.place?.trim() || null,
    doi: input.doi?.trim() || null,
    url: input.url?.trim() || null,
    language: input.language ?? null,
    item_type: input.item_type ?? null,
  };
}

function bibliographyFilled(bib: ExternalBibliography): boolean {
  return Boolean(bib.title || (bib.authors && bib.authors.length) || bib.container_title || bib.year);
}

async function findSectionDraftsCitingCode(
  db: D1Database,
  projectId: string,
  code: string,
): Promise<{ id: string; section_key: string | null; version: number; status: string }[]> {
  const { results } = await db
    .prepare(
      `SELECT id, section_key, version, status, content_md, content_json
       FROM project_artifacts
       WHERE project_id = ? AND kind = 'section_draft' AND status IN ('draft', 'approved')`,
    )
    .bind(projectId)
    .all<{ id: string; section_key: string | null; version: number; status: string; content_md: string; content_json: string }>();
  const want = code.toUpperCase();
  return results
    .filter((r) => {
      const mdCodes = extractEvidenceCodesFromMarkdown(r.content_md).map((c) => c.toUpperCase());
      if (mdCodes.includes(want)) return true;
      const json = parseJson<Record<string, unknown>>(r.content_json, {});
      const declared = Array.isArray(json.evidence_codes_used) ? json.evidence_codes_used.map((c) => String(c).toUpperCase()) : [];
      return declared.includes(want);
    })
    .map(({ id, section_key, version, status }) => ({ id, section_key, version, status }));
}

async function checkExternalEvidenceUrls(
  db: D1Database,
  sourceCitation: string | null | undefined,
  bibUrl: string | null | undefined,
  hasAttachment: boolean,
): Promise<string[]> {
  const urls = [...new Set([...extractUrlsFromText(sourceCitation), ...(bibUrl?.trim() ? [bibUrl.trim()] : [])])];
  if (urls.length === 0) return [];
  const whitelist = await listTrustedSourcesForEnforcement(db);
  const warnings: string[] = [];
  for (const url of urls) {
    assertHttpCitationUrl(/^https?:\/\//i.test(url) ? url : `https://${url}`);
    if (hasAiSearchTrackingParam(url)) {
      throw new DomainValidationError(
        'ai_tracking_url',
        `证据引注链接含有 AI 搜索追踪参数（${url}）。请去除追踪参数并直接核验原始权威页面后再入账。`,
      );
    }
    const ev = evaluateUrlAgainstWhitelist(url, whitelist);
    if (ev.effective_tier === 'blocked') {
      throw new DomainValidationError(
        'blocked_source',
        `证据引注链接命中禁引黑名单域名“${ev.matched_source!.domain_pattern}”（${ev.matched_source!.name}）：${ev.matched_source!.usage_rule ?? '严禁作为学术研究证据入账。'}`,
      );
    }
    if (ev.effective_tier === 'unlisted' && ev.host) {
      warnings.push(
        `外部域名“${ev.host}”尚未登记在三级权威信源白名单中，请核查其机构权威性或通过后台「信源与引源」补充登记。`,
      );
    } else if (ev.effective_tier === 'tier3_media') {
      warnings.push(
        `引用了三级媒体信源（${ev.matched_source?.name ?? ev.host}）：媒体报道宜仅用于锚定事件发生时点或官员表态原话，核心政策与统计论断建议回溯一级官方公报或二级期刊/智库一手源。`,
      );
    }
    if (ev.matched_source?.paywall_type === 'paywall' && !hasAttachment) {
      warnings.push(
        `来源“${ev.matched_source.name}”属于付费墙边界信源且当前未关联全文附件；请确认已核对原文页码，或提醒 Jasmine 上传全文 PDF 入库核验。`,
      );
    }
  }
  return warnings;
}

export async function assertAddEvidenceAllowed(
  db: D1Database,
  projectId: string,
  input: EvidencePayload,
  actor: Actor,
  opts: { pending_attachment?: boolean } = {},
): Promise<void> {
  const project = await getWritingProject(db, projectId);
  if (!project) throw new DomainValidationError('not_found', `写作项目 ${projectId} 不存在。`);

  const gate = await checkGate(db, project.id, 'section_draft');
  const skip = input.skip_gate_reason?.trim() || null;
  if (!gate.open && actor.actor !== 'user' && !skip) {
    throw new DomainValidationError(
      'gate_locked',
      `门禁未开：${gate.blocking_reason}后再建立证据台账。如 Jasmine 明确授权跳过，请以她的原话填写 skip_gate_reason 重新提交。`,
    );
  }

  const sectionKey = input.section_key?.trim() || null;
  const outline = await loadProjectOutlineSections(db, project.id);
  if (sectionKey && outline && outline.sections.length > 0 && !outline.sections.some((s) => s.section_key === sectionKey)) {
    throw new DomainValidationError(
      'unknown_section_key',
      `大纲中不存在 section_key="${sectionKey}"；可选值：${outline.sections.map((s) => s.section_key).join('、')}。`,
    );
  }

  if (input.attachment_id) {
    const attachment = await getProjectAttachmentRow(db, project.id, input.attachment_id.trim());
    if (!attachment) {
      throw new DomainValidationError('not_found', `附件 ${input.attachment_id} 不存在或不属于该项目。`);
    }
  }

  const isLibrary = input.kind === 'library_quote' || input.kind === 'library_paraphrase';
  if (isLibrary) {
    if (!(input.status === 'needs_user' && !input.paper_id)) {
      await verifyAndFormatLibraryEvidence(db, project, input.kind as 'library_quote' | 'library_paraphrase', {
        paper_id: input.paper_id,
        pdf_page: input.pdf_page,
        excerpt: input.excerpt,
        claim_or_summary: input.claim_or_summary,
      });
    }
    return;
  }

  if (input.status === 'needs_user') return;
  const sourceCitation = input.source_citation?.trim() || null;
  const normBib = normalizeBibliography(input.bibliography);
  if (!sourceCitation && !input.attachment_id && !opts.pending_attachment && !bibliographyFilled(normBib)) {
    throw new DomainValidationError(
      'invalid_evidence',
      `外部证据（${EVIDENCE_KIND_LABELS[input.kind]}）入账必须填写 source_citation（完整题录/数据来源/档案号/访谈编号）、结构化 bibliography 或关联 attachment_id；若系待补缺口，请传 status="needs_user"。`,
    );
  }
  await checkExternalEvidenceUrls(db, sourceCitation, normBib.url, Boolean(input.attachment_id || opts.pending_attachment));
}

export async function addEvidence(
  db: D1Database,
  projectId: string,
  input: EvidencePayload,
  actor: Actor,
  sessionId?: string | null,
): Promise<{ item: EvidenceItemRow; gate_skipped: boolean }> {
  const project = await getWritingProject(db, projectId);
  if (!project) throw new DomainValidationError('not_found', `写作项目 ${projectId} 不存在。`);

  // 严格门禁：AI 建立证据台账前须 S4 期刊化结构已认可（用户后台手动录入或 Jasmine 授权跳过除外）
  const gate = await checkGate(db, project.id, 'section_draft');
  const skip = input.skip_gate_reason?.trim() || null;
  if (!gate.open && actor.actor !== 'user' && !skip) {
    throw new DomainValidationError(
      'gate_locked',
      `门禁未开：${gate.blocking_reason}后再建立证据台账。如 Jasmine 明确授权跳过，请以她的原话填写 skip_gate_reason 重新提交。`,
    );
  }
  const gateSkipped = !gate.open && Boolean(skip);

  const sectionKey = input.section_key?.trim() || null;
  const outline = await loadProjectOutlineSections(db, project.id);
  if (sectionKey && outline && outline.sections.length > 0 && !outline.sections.some((s) => s.section_key === sectionKey)) {
    throw new DomainValidationError(
      'unknown_section_key',
      `大纲中不存在 section_key="${sectionKey}"；可选值：${outline.sections.map((s) => s.section_key).join('、')}。`,
    );
  }

  let attachment: ProjectAttachmentRow | null = null;
  if (input.attachment_id) {
    attachment = await getProjectAttachmentRow(db, project.id, input.attachment_id.trim());
    if (!attachment) {
      throw new DomainValidationError('not_found', `附件 ${input.attachment_id} 不存在或不属于该项目。`);
    }
  }

  const isLibrary = input.kind === 'library_quote' || input.kind === 'library_paraphrase';
  let paperId: string | null = null;
  let pdfPage: number | null = null;
  let printedPage: string | null = null;
  let matchedIn: 'body' | 'footnote' | 'cross_page' | null = null;
  let exactVerified = false;
  let sourceCitation: string | null = input.source_citation?.trim() || null;
  let formattedCitations: Record<string, string> = {};
  let status: EvidenceStatus;
  const warnings: string[] = [];

  if (isLibrary) {
    if (input.status === 'needs_user' && !input.paper_id) {
      // 允许登记“库内没有、需 Jasmine 决定是否上传新论文入库”的文献缺口
      status = 'needs_user';
    } else {
      const lib = await verifyAndFormatLibraryEvidence(db, project, input.kind as 'library_quote' | 'library_paraphrase', {
        paper_id: input.paper_id,
        pdf_page: input.pdf_page,
        excerpt: input.excerpt,
        claim_or_summary: input.claim_or_summary,
      });
      paperId = lib.paper_id;
      pdfPage = lib.pdf_page;
      printedPage = lib.printed_page;
      matchedIn = lib.matched_in;
      exactVerified = lib.exact_quote_verified;
      sourceCitation = lib.source_citation;
      formattedCitations = lib.formatted_citations;
      status = lib.status;
      warnings.push(...lib.warnings);
    }
  } else {
    if (input.status === 'needs_user') {
      status = 'needs_user';
    } else {
      if (!sourceCitation && attachment) {
        sourceCitation = `${attachment.filename}${attachment.description ? `（${attachment.description}）` : ''}`;
      }
      const bib = normalizeBibliography(input.bibliography);
      if (!sourceCitation && bibliographyFilled(bib)) {
        sourceCitation = formatExternalCitations(bib, input.claim_or_summary).cssci_footnote ?? input.claim_or_summary;
      }
      if (!sourceCitation) {
        throw new DomainValidationError(
          'invalid_evidence',
          `外部证据（${EVIDENCE_KIND_LABELS[input.kind]}）入账必须填写 source_citation（完整题录/数据来源/档案号/访谈编号）、结构化 bibliography 或关联 attachment_id；若系待补缺口，请传 status="needs_user"。`,
        );
      }
      warnings.push(...(await checkExternalEvidenceUrls(db, sourceCitation, bib.url, Boolean(attachment))));
      status = 'unverified_external';
      formattedCitations = formatExternalCitations(bib, sourceCitation);
    }
  }

  const bibliography = isLibrary ? {} : normalizeBibliography(input.bibliography);
  if (!isLibrary && status === 'unverified_external' && bibliographyFilled(bibliography) && !sourceCitation) {
    sourceCitation = formatExternalCitations(bibliography, input.claim_or_summary).cssci_footnote ?? input.claim_or_summary;
    formattedCitations = formatExternalCitations(bibliography, sourceCitation);
  }

  const id = newId('ev');
  const { seq, code } = await nextEvidenceSeq(db, project.id);
  const now = nowIso();
  const nextStage: ProjectStage = stageIdx('evidence') > stageIdx(project.current_stage) ? 'evidence' : project.current_stage;

  await db.batch([
    db
      .prepare(
        `INSERT INTO evidence_items (id, project_id, code, kind, section_key, slot_hint, paper_id, pdf_page, printed_page,
                                     matched_in, exact_quote_verified, claim_or_summary, excerpt, source_citation,
                                     formatted_citations, bib_json, attachment_id, status, warnings, note,
                                     created_by, client, model, session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        project.id,
        code,
        input.kind,
        sectionKey,
        input.slot_hint?.trim() || null,
        paperId,
        pdfPage,
        printedPage,
        matchedIn,
        exactVerified ? 1 : 0,
        input.claim_or_summary.trim(),
        input.excerpt?.trim() || null,
        sourceCitation,
        JSON.stringify(formattedCitations),
        JSON.stringify(bibliography),
        attachment?.id ?? null,
        status,
        JSON.stringify(warnings),
        input.note?.trim() || null,
        actor.actor,
        actor.client,
        actor.model ?? null,
        sessionId ?? null,
        now,
        now,
      ),
    db
      .prepare('UPDATE writing_projects SET current_stage = ?, evidence_seq = ?, updated_at = ? WHERE id = ?')
      .bind(nextStage, seq, now, project.id),
    activityStmt(db, actor, {
      action: gateSkipped ? 'gate_skip' : 'create',
      entity_type: 'evidence_item',
      entity_id: id,
      summary: `${project.title}｜[[${code}]] ${EVIDENCE_KIND_LABELS[input.kind]}（${EVIDENCE_STATUS_LABELS[status]}）${gateSkipped ? `｜跳过门禁：${skip}` : ''}`,
    }),
  ]);

  return { item: (await getEvidence(db, project.id, id))!, gate_skipped: gateSkipped };
}

export async function updateEvidence(
  db: D1Database,
  projectId: string,
  idOrCode: string,
  patch: EvidenceUpdate,
  actor: Actor,
  sessionId?: string | null,
): Promise<EvidenceItemRow> {
  const project = await getWritingProject(db, projectId);
  if (!project) throw new DomainValidationError('not_found', `写作项目 ${projectId} 不存在。`);
  const cur = await getEvidence(db, project.id, idOrCode);
  if (!cur) throw new DomainValidationError('not_found', `证据 ${idOrCode} 在该项目中不存在。`);

  const mergedKind: EvidenceKind = patch.kind ?? cur.kind;
  const sectionKey = patch.section_key !== undefined ? (patch.section_key?.trim() || null) : cur.section_key;
  const outline = await loadProjectOutlineSections(db, project.id);
  if (sectionKey && outline && outline.sections.length > 0 && !outline.sections.some((s) => s.section_key === sectionKey)) {
    throw new DomainValidationError(
      'unknown_section_key',
      `大纲中不存在 section_key="${sectionKey}"；可选值：${outline.sections.map((s) => s.section_key).join('、')}。`,
    );
  }

  const attachmentId = patch.attachment_id !== undefined ? (patch.attachment_id?.trim() || null) : cur.attachment_id;
  let attachment: ProjectAttachmentRow | null = null;
  if (attachmentId) {
    attachment = await getProjectAttachmentRow(db, project.id, attachmentId);
    if (!attachment) throw new DomainValidationError('not_found', `附件 ${attachmentId} 不存在或不属于该项目。`);
  }

  const claim = patch.claim_or_summary?.trim() || cur.claim_or_summary;
  const excerpt = patch.excerpt !== undefined ? (patch.excerpt?.trim() || null) : cur.excerpt;
  const slotHint = patch.slot_hint !== undefined ? (patch.slot_hint?.trim() || null) : cur.slot_hint;
  const note = patch.note !== undefined ? (patch.note?.trim() || null) : cur.note;
  const paperInput = patch.paper_id !== undefined ? patch.paper_id : cur.paper_id;
  const pdfPageInput = patch.pdf_page !== undefined ? patch.pdf_page : cur.pdf_page;

  const isLibrary = mergedKind === 'library_quote' || mergedKind === 'library_paraphrase';
  let paperId: string | null = isLibrary ? cur.paper_id : null;
  let pdfPage: number | null = isLibrary ? cur.pdf_page : null;
  let printedPage: string | null = isLibrary ? cur.printed_page : null;
  let matchedIn: 'body' | 'footnote' | 'cross_page' | null = isLibrary ? cur.matched_in : null;
  let exactVerified = isLibrary ? cur.exact_quote_verified : false;
  let sourceCitation: string | null =
    patch.source_citation !== undefined ? (patch.source_citation?.trim() || null) : cur.source_citation;
  let formattedCitations: Record<string, string> = cur.formatted_citations;
  let bibliography: ExternalBibliography =
    patch.bibliography !== undefined ? normalizeBibliography(patch.bibliography) : cur.bibliography;
  let status: EvidenceStatus;
  const warnings: string[] = [];

  const fillingLibraryGap =
    patch.paper_id !== undefined || patch.excerpt !== undefined || patch.pdf_page !== undefined || patch.kind !== undefined;
  const fillingExternalGap =
    patch.source_citation !== undefined || patch.attachment_id !== undefined || patch.bibliography !== undefined;
  const keepNeedsUser =
    cur.status === 'needs_user' &&
    patch.status !== 'verified' &&
    patch.status !== 'unverified_external' &&
    !(isLibrary ? fillingLibraryGap : fillingExternalGap);

  if (isLibrary) {
    if (patch.status === 'needs_user' || (keepNeedsUser && !paperInput)) {
      status = 'needs_user';
      paperId = paperInput;
      pdfPage = pdfPageInput;
      if (patch.status === 'needs_user') {
        sourceCitation = patch.source_citation !== undefined ? sourceCitation : cur.source_citation;
        formattedCitations = patch.status === 'needs_user' && !paperInput ? cur.formatted_citations : formattedCitations;
      }
    } else if (keepNeedsUser) {
      status = 'needs_user';
    } else {
      const lib = await verifyAndFormatLibraryEvidence(db, project, mergedKind, {
        paper_id: paperInput,
        pdf_page: pdfPageInput,
        excerpt,
        claim_or_summary: claim,
      });
      paperId = lib.paper_id;
      pdfPage = lib.pdf_page;
      printedPage = lib.printed_page;
      matchedIn = lib.matched_in;
      exactVerified = lib.exact_quote_verified;
      sourceCitation = lib.source_citation;
      formattedCitations = lib.formatted_citations;
      status = lib.status;
      warnings.push(...lib.warnings);
    }
  } else if (patch.status === 'needs_user' || keepNeedsUser) {
    status = 'needs_user';
    if (keepNeedsUser) {
      formattedCitations = cur.formatted_citations;
    }
  } else {
    if (!sourceCitation && attachment) {
      sourceCitation = `${attachment.filename}${attachment.description ? `（${attachment.description}）` : ''}`;
    }
    if (!sourceCitation && bibliographyFilled(bibliography)) {
      sourceCitation = formatExternalCitations(bibliography, claim).cssci_footnote ?? claim;
    }
    if (!sourceCitation) {
      throw new DomainValidationError(
        'invalid_evidence',
        `将证据 [[${cur.code}]] 转为实证外部来源时必须提供 source_citation、结构化 bibliography 或关联 attachment_id。`,
      );
    }
    warnings.push(...(await checkExternalEvidenceUrls(db, sourceCitation, bibliography.url, Boolean(attachment))));
    status = 'unverified_external';
    formattedCitations = formatExternalCitations(bibliography, sourceCitation);
  }

  const now = nowIso();
  await db.batch([
    db
      .prepare(
        `UPDATE evidence_items
         SET kind = ?, section_key = ?, slot_hint = ?, paper_id = ?, pdf_page = ?, printed_page = ?,
             matched_in = ?, exact_quote_verified = ?, claim_or_summary = ?, excerpt = ?, source_citation = ?,
             formatted_citations = ?, bib_json = ?, attachment_id = ?, status = ?, warnings = ?, note = ?,
             client = ?, model = coalesce(?, model), session_id = coalesce(?, session_id), updated_at = ?
         WHERE id = ? AND project_id = ?`,
      )
      .bind(
        mergedKind,
        sectionKey,
        slotHint,
        paperId,
        pdfPage,
        printedPage,
        matchedIn,
        exactVerified ? 1 : 0,
        claim,
        excerpt,
        sourceCitation,
        JSON.stringify(formattedCitations),
        JSON.stringify(bibliography),
        attachment?.id ?? null,
        status,
        JSON.stringify(warnings),
        note,
        actor.client,
        actor.model ?? null,
        sessionId ?? null,
        now,
        cur.id,
        project.id,
      ),
    db.prepare('UPDATE writing_projects SET updated_at = ? WHERE id = ?').bind(now, project.id),
    activityStmt(db, actor, {
      action: 'update',
      entity_type: 'evidence_item',
      entity_id: cur.id,
      summary: `${project.title}｜更新 [[${cur.code}]] → ${EVIDENCE_STATUS_LABELS[status]}`,
    }),
  ]);

  return (await getEvidence(db, project.id, cur.id))!;
}

export async function deleteEvidence(db: D1Database, projectId: string, idOrCode: string, actor: Actor): Promise<boolean> {
  const cur = await getEvidence(db, projectId, idOrCode);
  if (!cur) return false;
  const citing = await findSectionDraftsCitingCode(db, projectId, cur.code);
  if (citing.length > 0) {
    const where = citing
      .slice(0, 8)
      .map((d) => `${d.section_key ?? 'section'} v${d.version}（${d.status}）`)
      .join('、');
    throw new DomainValidationError(
      'evidence_in_use',
      `证据 [[${cur.code}]] 仍被分节草稿引用：${where}。请先从草稿或已认可稿中移除该编号后再删除。`,
    );
  }
  await db.batch([
    db.prepare('DELETE FROM evidence_items WHERE id = ? AND project_id = ?').bind(cur.id, projectId),
    activityStmt(db, actor, {
      action: 'delete',
      entity_type: 'evidence_item',
      entity_id: cur.id,
      summary: `删除证据 [[${cur.code}]]`,
    }),
  ]);
  return true;
}

export interface ListEvidenceFilters {
  section_key?: string;
  include_global?: boolean;
  kind?: EvidenceKind;
  status?: EvidenceStatus;
  q?: string;
}

export async function listEvidence(db: D1Database, projectId: string, filters: ListEvidenceFilters = {}) {
  const where: string[] = ['e.project_id = ?'];
  const params: unknown[] = [projectId];

  if (filters.section_key) {
    if (filters.include_global) {
      where.push('(e.section_key = ? OR e.section_key IS NULL)');
    } else {
      where.push('e.section_key = ?');
    }
    params.push(filters.section_key);
  }
  if (filters.kind) {
    where.push('e.kind = ?');
    params.push(filters.kind);
  }
  if (filters.status) {
    where.push('e.status = ?');
    params.push(filters.status);
  }
  const q = filters.q?.trim() || '';
  if (q) {
    if ([...q].length >= 3) {
      where.push('e.rowid IN (SELECT rowid FROM evidence_items_fts WHERE evidence_items_fts MATCH ?)');
      params.push(`"${q.replace(/"/g, '""')}"`);
    } else {
      const like = d1LikePattern(q);
      where.push(
        "(e.code LIKE ? OR e.claim_or_summary LIKE ? OR coalesce(e.excerpt, '') LIKE ? OR coalesce(e.source_citation, '') LIKE ? OR coalesce(e.slot_hint, '') LIKE ?)",
      );
      params.push(like, like, like, like, like);
    }
  }

  const { results: filteredRaw } = await db
    .prepare(`SELECT e.* FROM evidence_items e WHERE ${where.join(' AND ')} ORDER BY CAST(substr(e.code, 2) AS INTEGER) ASC`)
    .bind(...params)
    .all<RawEvidence>();
  const items = filteredRaw.map(toEvidence);

  // 全项目汇总与大纲槽位覆盖统计
  const { results: allRaw } = await db
    .prepare('SELECT * FROM evidence_items WHERE project_id = ? ORDER BY CAST(substr(code, 2) AS INTEGER) ASC')
    .bind(projectId)
    .all<RawEvidence>();
  const all = allRaw.map(toEvidence);

  const byKind: Record<string, number> = {};
  const bySection: Record<string, number> = {};
  let verified = 0;
  let external = 0;
  let needsUser = 0;
  for (const it of all) {
    byKind[it.kind] = (byKind[it.kind] ?? 0) + 1;
    const sk = it.section_key ?? '_global';
    bySection[sk] = (bySection[sk] ?? 0) + 1;
    if (it.status === 'verified') verified++;
    else if (it.status === 'unverified_external') external++;
    else if (it.status === 'needs_user') needsUser++;
  }

  const outline = await loadProjectOutlineSections(db, projectId);
  const slotCoverage = (outline?.sections ?? []).map((sec) => {
    const linked = all.filter((e) => e.section_key === sec.section_key);
    const usable = linked.filter((e) => e.status !== 'needs_user');
    const pending = linked.filter((e) => e.status === 'needs_user');
    const expectedSlots = sec.evidence_slots.length + sec.citation_slots.length;
    return {
      section_key: sec.section_key,
      heading: sec.heading,
      expected_evidence_slots: sec.evidence_slots,
      expected_citation_slots: sec.citation_slots,
      usable_codes: usable.map((e) => e.code),
      needs_user_codes: pending.map((e) => e.code),
      verified_count: usable.filter((e) => e.status === 'verified').length,
      external_count: usable.filter((e) => e.status === 'unverified_external').length,
      needs_user_count: pending.length,
      has_unfilled_slots: usable.length === 0 && expectedSlots > 0,
    };
  });

  const needsUserItems = all
    .filter((e) => e.status === 'needs_user')
    .map((e) => ({
      code: e.code,
      placeholder: e.placeholder,
      section_key: e.section_key,
      slot_hint: e.slot_hint,
      kind: e.kind,
      kind_label: e.kind_label,
      need: e.claim_or_summary,
      note: e.note,
    }));

  const uncoveredSections = slotCoverage
    .filter((s) => s.has_unfilled_slots && s.needs_user_count === 0)
    .map((s) => ({
      section_key: s.section_key,
      heading: s.heading,
      expected_evidence_slots: s.expected_evidence_slots,
      expected_citation_slots: s.expected_citation_slots,
    }));

  return {
    items,
    counts: {
      total: all.length,
      verified,
      unverified_external: external,
      needs_user: needsUser,
      by_kind: byKind,
      by_section: bySection,
    },
    slot_coverage: slotCoverage,
    gaps: {
      needs_user_items: needsUserItems,
      uncovered_sections: uncoveredSections,
    },
  };
}
