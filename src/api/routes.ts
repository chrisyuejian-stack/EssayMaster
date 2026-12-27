import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import type { Actor, Env } from '../env';
import {
  attemptLogin,
  clearSessionCookieHeader,
  createToken,
  issueSession,
  listTokens,
  revokeToken,
  SESSION_COOKIE,
  sessionCookieHeader,
  verifySession,
} from '../auth/auth';
import { listOAuthGrants, revokeOAuthGrantById } from '../auth/oauth';
import { listActivity } from '../db/activity';
import {
  createJournal,
  createJournalProfileVersion,
  getJournal,
  getJournalProfileBundle,
  listJournals,
  resolveJournal,
  reviewJournalProfile,
  updateJournal,
  updateJournalProfileById,
} from '../db/journals';
import {
  advanceStatus,
  createPaper,
  deletePaper,
  findPaperBySha,
  getPaper,
  listPapers,
  pageQualitySummary,
  r2KeyFor,
  readPages,
  replacePages,
  setR2Key,
  updatePaper,
} from '../db/papers';
import { addNote, deleteNote, getAnalysis, listNotes, listSessions, reviewAnalysis } from '../db/reading';
import { corpusOverview, searchFulltext } from '../db/search';
import { rebuildSemanticVectors } from '../db/semantic-index';
import {
  approveDraftStyleCardsForPaper,
  deleteStyleCard,
  getStyleCard,
  listStyleCards,
  listStyleCardsForPaper,
  reverifyStyleCardsForPaper,
  reviewStyleCard,
  saveStyleCardsBatch,
} from '../db/style';
import { addPaperTags, createTerm, getTerm, listPaperTags, listTerms, removePaperTag, reviewPaperTag, updateTerm } from '../db/taxonomy';
import {
  deleteTheoryModel,
  DomainValidationError,
  getTheoryModel,
  listTheoryModels,
  listTheoryModelsForPaper,
  reviewTheoryModel,
  saveTheoryModel,
} from '../db/theory';
import { compareJournals } from '../db/writing';
import {
  attachmentTextPayloadSchema,
  bibliographicPatchSchema,
  citationPatternPatchSchema,
  citationPatternPayloadSchema,
  createPaperSchema,
  evidencePayloadSchema,
  evidenceUpdateSchema,
  journalPayloadSchema,
  journalProfilePayloadSchema,
  notePayloadSchema,
  pagesUploadSchema,
  projectExternalSourceItemSchema,
  projectFrontMatterSchema,
  styleCardPayloadSchema,
  termPayloadSchema,
  theoryModelPayloadSchema,
  trustedSourcePatchSchema,
  trustedSourcePayloadSchema,
} from '../schemas';
import {
  DeepSeekError,
  extractMetaRequestSchema,
  extractMetaWithDeepSeek,
  fixPaperMetaWithDeepSeek,
  getDeepSeekStatus,
  triagePaperWithDeepSeek,
} from '../ai/deepseek';
import {
  addEvidence,
  attachmentDownloadHeaders,
  createProjectAttachment,
  deleteEvidence,
  deleteProjectAttachment,
  listEvidence,
  listProjectAttachments,
  readProjectAttachment,
  updateEvidence,
} from '../db/evidence';
import { assembleManuscript, getManuscriptExportDownload, lintManuscript } from '../db/manuscript';
import {
  getArtifact,
  getProjectState,
  getWritingProject,
  listWritingProjects,
  reviewProjectArtifact,
  saveUserSectionRevision,
  updateWritingProject,
} from '../db/projects';
import { fetchDiscourseUnitsForWriting, mineDiscourseUnitsFromCorpus } from '../db/discourse-units';
import { diagnoseRelayManuscript } from '../db/relay-diagnosis';
import { getSectionBrief } from '../db/section-brief';
import {
  computeJournalStyleMetrics,
  consolidateStyleMemory,
  curateStyleExemplar,
  getStyleConflictCases,
  getStyleRule,
  listStyleAdjudications,
  listStyleExemplars,
  listStyleRules,
  proposeStyleRule,
  recordStyleAdjudication,
  reviewStyleRule,
  STYLE_REVIEW_ACTIONS,
  STYLE_RULE_KINDS,
  STYLE_RULE_ORIGINS,
  STYLE_RULE_STATUSES,
  STYLE_SCOPE_LEVELS,
  STYLE_VERDICTS,
  styleMemoryDigest,
  summarizeRule,
} from '../db/style-memory';
import { BUILTIN_DETECTOR_IDS } from '../domain/style-detectors';
import {
  analyzeEmpiricalCitations,
  createTrustedSource,
  deleteCitationPattern,
  deleteProjectExternalSource,
  deleteTrustedSource,
  listCitationPatterns,
  listTrustedSources,
  saveCitationPatternsBatch,
  saveProjectExternalScanBatch,
  summarizeProjectExternalScan,
  updateCitationPattern,
  updateTrustedSource,
} from '../db/sources';
import {
  ATTACHMENT_KINDS,
  CITATION_EXPORT_STYLES,
  type CitationExportStyle,
  EVIDENCE_KINDS,
  EVIDENCE_STATUSES,
  MAX_ATTACHMENT_BYTES,
  MAX_PDF_BYTES,
  PAPER_STATUSES,
  PROJECT_STATUSES,
  REVIEW_STATUSES,
  SECTION_TYPES,
  type AttachmentKind,
  type EvidenceKind,
  type EvidenceStatus,
} from '../shared/constants';

type AppEnv = { Bindings: Env };
const USER: Actor = { actor: 'user', client: 'web' };

export const api = new Hono<AppEnv>().basePath('/api');

function readCookie(c: Context<AppEnv>, name: string): string | undefined {
  const raw = c.req.header('cookie') ?? '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

const isSecure = (c: Context<AppEnv>) => new URL(c.req.url).protocol === 'https:';
const bad = (c: Context<AppEnv>, error: string, status: 400 | 401 | 404 | 409 | 413 | 429 | 500 = 400, extra?: object) =>
  c.json({ error, ...extra }, status);

async function parseBody<T extends z.ZodTypeAny>(c: Context<AppEnv>, schema: T): Promise<z.infer<T> | Response> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return bad(c, 'invalid_json');
  }
  const r = schema.safeParse(raw);
  if (!r.success) return bad(c, 'validation_failed', 400, { issues: r.error.issues });
  return r.data;
}

// ---------------------------------------------------------------------------
// 登录（无需会话）
// ---------------------------------------------------------------------------

api.post('/auth/login', async (c) => {
  const body = await parseBody(c, z.object({ username: z.string().max(200), password: z.string().max(500) }));
  if (body instanceof Response) return body;
  const ip = c.req.header('cf-connecting-ip') ?? 'local';
  const r = await attemptLogin(c.env, ip, body.username, body.password);
  if (!r.ok) {
    if (r.reason === 'rate_limited') return bad(c, '尝试次数过多，请 15 分钟后再试', 429);
    if (r.reason === 'not_configured') return bad(c, '服务器尚未配置登录凭据', 500);
    return bad(c, '用户名或密码错误', 401);
  }
  c.header('Set-Cookie', sessionCookieHeader(await issueSession(c.env), isSecure(c)));
  return c.json({ ok: true });
});

api.post('/auth/logout', (c) => {
  c.header('Set-Cookie', clearSessionCookieHeader(isSecure(c)));
  return c.json({ ok: true });
});

// 其余接口均需登录会话
api.use('*', async (c, next) => {
  if (c.req.path === '/api/auth/login' || c.req.path === '/api/auth/logout') return next();
  if (!(await verifySession(c.env, readCookie(c, SESSION_COOKIE)))) return bad(c, 'unauthorized', 401);
  return next();
});

api.get('/auth/me', (c) => c.json({ ok: true, username: c.env.ADMIN_USERNAME }));

// ---------------------------------------------------------------------------
// 总览 / 检索 / 日志
// ---------------------------------------------------------------------------

api.get('/overview', async (c) => c.json(await corpusOverview(c.env.DB)));

api.get('/search', async (c) => {
  const q = c.req.query('q') ?? '';
  return c.json(
    await searchFulltext(c.env.DB, q, {
      paper_id: c.req.query('paper_id') || undefined,
      journal_id: c.req.query('journal_id') || undefined,
      limit: Number(c.req.query('limit') ?? 30),
    }),
  );
});

api.get('/activity', async (c) =>
  c.json(
    await listActivity(c.env.DB, {
      limit: Number(c.req.query('limit') ?? 50),
      offset: Number(c.req.query('offset') ?? 0),
      entity_type: c.req.query('entity_type') || undefined,
      entity_id: c.req.query('entity_id') || undefined,
      client: c.req.query('client') || undefined,
    }),
  ),
);

api.get('/sessions', async (c) => c.json(await listSessions(c.env.DB, 50)));

// ---------------------------------------------------------------------------
// 论文
// ---------------------------------------------------------------------------

api.get('/papers', async (c) => {
  const q = c.req.query();
  return c.json(
    await listPapers(c.env.DB, {
      journal_id: q.journal_id || undefined,
      status: q.status || undefined,
      term_id: q.term_id || undefined,
      q: q.q || undefined,
      year_from: q.year_from ? Number(q.year_from) : undefined,
      year_to: q.year_to ? Number(q.year_to) : undefined,
      limit: q.limit ? Number(q.limit) : 50,
      offset: q.offset ? Number(q.offset) : 0,
    }),
  );
});

api.get('/papers/check/:sha', async (c) => c.json({ existing: await findPaperBySha(c.env.DB, c.req.param('sha')) }));

const paperJournalHintSchema = z.object({
  journal_name: z.string().trim().max(200).nullable().optional(),
  journal_name_en: z.string().trim().max(200).nullable().optional(),
  journal_tier: z.enum(['CSSCI', 'CSSCI_EXT', 'SSCI', 'OTHER']).nullable().optional(),
});

api.post('/papers', async (c) => {
  const body = await parseBody(c, createPaperSchema.extend(paperJournalHintSchema.shape));
  if (body instanceof Response) return body;
  const dup = await findPaperBySha(c.env.DB, body.sha256);
  if (dup) return bad(c, 'duplicate', 409, { existing: dup });
  if (body.file_size > MAX_PDF_BYTES) return bad(c, 'file_too_large', 413);
  const { journal_name, journal_name_en, journal_tier, ...paperInput } = body;
  let journalCreated = false;
  if (!paperInput.journal_id && (journal_name || journal_name_en)) {
    const resolved = await resolveJournal(
      c.env.DB,
      {
        name: journal_name,
        name_en: journal_name_en,
        language: paperInput.language ?? null,
        tier: journal_tier,
      },
      USER,
    );
    paperInput.journal_id = resolved.journal?.id ?? null;
    journalCreated = resolved.created;
  }
  const id = await createPaper(c.env.DB, paperInput, USER);
  return c.json({
    id,
    journal_id: paperInput.journal_id ?? null,
    journal_created: journalCreated,
  });
});

api.put('/papers/:id/file', async (c) => {
  const id = c.req.param('id');
  const paper = await getPaper(c.env.DB, id);
  if (!paper) return bad(c, 'not_found', 404);
  const len = Number(c.req.header('content-length') ?? 0);
  if (len > MAX_PDF_BYTES) return bad(c, 'file_too_large', 413);
  const body = c.req.raw.body;
  if (!body) return bad(c, 'empty_body');
  const key = r2KeyFor(id);
  const obj = await c.env.PAPERS.put(key, body, {
    httpMetadata: { contentType: 'application/pdf' },
    customMetadata: { sha256: paper.file_sha256, title: encodeURIComponent(paper.title).slice(0, 1000) },
  });
  await setR2Key(c.env.DB, id, key, obj?.size ?? len);
  return c.json({ ok: true, key, size: obj?.size ?? len });
});

api.put('/papers/:id/pages', async (c) => {
  const id = c.req.param('id');
  const paper = await getPaper(c.env.DB, id);
  if (!paper) return bad(c, 'not_found', 404);
  const body = await parseBody(c, pagesUploadSchema);
  if (body instanceof Response) return body;
  const effectiveOffset = body.printed_page_offset !== undefined ? body.printed_page_offset : paper.printed_page_offset;
  if (body.printed_page_offset !== undefined && body.printed_page_offset !== paper.printed_page_offset) {
    await updatePaper(c.env.DB, id, { printed_page_offset: body.printed_page_offset }, USER);
  }
  const replaced = await replacePages(c.env.DB, id, body.pages, effectiveOffset, USER, {
    overwrite_manual: body.overwrite_manual === true,
  });
  const cards = await reverifyStyleCardsForPaper(c.env.DB, id, replaced.pages);
  await advanceStatus(c.env.DB, id, 'text_ready', USER);
  return c.json({
    ok: true,
    pages: body.pages.length,
    preserved_manual: replaced.preserved_manual,
    style_cards_reverified: cards.reverified,
    style_cards_stale: cards.stale,
  });
});

api.get('/papers/:id', async (c) => {
  const id = c.req.param('id');
  const paper = await getPaper(c.env.DB, id);
  if (!paper) return bad(c, 'not_found', 404);
  const [analysis, theory_models, style_cards, tags, notes, quality] = await Promise.all([
    getAnalysis(c.env.DB, id),
    listTheoryModelsForPaper(c.env.DB, id),
    listStyleCardsForPaper(c.env.DB, id),
    listPaperTags(c.env.DB, id),
    listNotes(c.env.DB, { target_type: 'paper', target_id: id }),
    pageQualitySummary(c.env.DB, id),
  ]);
  return c.json({ paper, analysis, theory_models, style_cards, tags, notes, page_quality: quality });
});

api.patch('/papers/:id', async (c) => {
  const id = c.req.param('id');
  if (!(await getPaper(c.env.DB, id))) return bad(c, 'not_found', 404);
  const body = await parseBody(
    c,
    bibliographicPatchSchema.extend({ status: z.enum(PAPER_STATUSES).optional() }).extend(paperJournalHintSchema.shape),
  );
  if (body instanceof Response) return body;
  const { status, journal_name, journal_name_en, journal_tier, ...patch } = body;
  let journalCreated = false;
  if (!patch.journal_id && (journal_name || journal_name_en)) {
    const resolved = await resolveJournal(
      c.env.DB,
      {
        name: journal_name,
        name_en: journal_name_en,
        language: patch.language ?? null,
        tier: journal_tier,
      },
      USER,
    );
    if (resolved.journal) {
      patch.journal_id = resolved.journal.id;
      journalCreated = resolved.created;
    }
  }
  await updatePaper(c.env.DB, id, patch, USER);
  if (status) await advanceStatus(c.env.DB, id, status, USER, { force: true });
  const paper = await getPaper(c.env.DB, id);
  return c.json({
    ok: true,
    journal_id: paper?.journal_id ?? patch.journal_id ?? null,
    journal_name: paper?.journal_name ?? null,
    journal_created: journalCreated,
  });
});

api.delete('/papers/:id', async (c) => {
  const ok = await deletePaper(c.env, c.req.param('id'), USER);
  return ok ? c.json({ ok: true }) : bad(c, 'not_found', 404);
});

api.get('/papers/:id/pages', async (c) => {
  const from = Number(c.req.query('from') ?? 1);
  const to = Number(c.req.query('to') ?? from + 4);
  return c.json(await readPages(c.env.DB, c.req.param('id'), from, Math.min(to, from + 49)));
});

api.get('/papers/:id/pdf', async (c) => {
  const paper = await getPaper(c.env.DB, c.req.param('id'));
  if (!paper?.r2_key) return bad(c, 'not_found', 404);
  const obj = await c.env.PAPERS.get(paper.r2_key);
  if (!obj) return bad(c, 'not_found', 404);
  return new Response(obj.body, {
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(paper.title)}.pdf`,
      'cache-control': 'private, max-age=300',
    },
  });
});

api.post('/papers/:id/review', async (c) => {
  const body = await parseBody(c, z.object({ status: z.enum(REVIEW_STATUSES) }));
  if (body instanceof Response) return body;
  await reviewAnalysis(c.env.DB, c.req.param('id'), body.status, USER);
  return c.json({ ok: true });
});

api.post('/papers/:id/tags', async (c) => {
  const body = await parseBody(c, z.object({ term_ids: z.array(z.string()).min(1).max(30) }));
  if (body instanceof Response) return body;
  await addPaperTags(c.env.DB, c.req.param('id'), body.term_ids, USER);
  return c.json({ ok: true });
});

api.post('/papers/:id/tags/:termId/review', async (c) => {
  const body = await parseBody(c, z.object({ status: z.enum(REVIEW_STATUSES) }));
  if (body instanceof Response) return body;
  await reviewPaperTag(c.env.DB, c.req.param('id'), c.req.param('termId'), body.status, USER);
  return c.json({ ok: true });
});

api.delete('/papers/:id/tags/:termId', async (c) => {
  await removePaperTag(c.env.DB, c.req.param('id'), c.req.param('termId'), USER);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// 理论模型（P2）
// ---------------------------------------------------------------------------

api.get('/theory-models', async (c) => {
  const q = c.req.query();
  return c.json(
    await listTheoryModels(c.env.DB, {
      paper_id: q.paper_id || undefined,
      journal_id: q.journal_id || undefined,
      paradigm_term_id: q.paradigm_term_id || undefined,
      review_status: q.review_status || undefined,
      q: q.q || undefined,
      limit: q.limit ? Number(q.limit) : 50,
      offset: q.offset ? Number(q.offset) : 0,
    }),
  );
});

api.get('/papers/:id/theory-models', async (c) => c.json(await listTheoryModelsForPaper(c.env.DB, c.req.param('id'))));

api.post('/papers/:id/theory-models', async (c) => {
  const paper = await getPaper(c.env.DB, c.req.param('id'));
  if (!paper) return bad(c, 'not_found', 404);
  const body = await parseBody(c, theoryModelPayloadSchema);
  if (body instanceof Response) return body;
  const saved = await saveTheoryModel(c.env.DB, paper, body, USER);
  await advanceStatus(c.env.DB, paper.id, 'theory_done', USER);
  return c.json(saved);
});

api.patch('/theory-models/:id', async (c) => {
  const existing = await getTheoryModel(c.env.DB, c.req.param('id'));
  if (!existing) return bad(c, 'not_found', 404);
  const paper = await getPaper(c.env.DB, existing.paper_id);
  if (!paper) return bad(c, 'not_found', 404);
  const body = await parseBody(c, theoryModelPayloadSchema);
  if (body instanceof Response) return body;
  const saved = await saveTheoryModel(c.env.DB, paper, body, USER, { id: existing.id, overwrite_approved: true });
  return c.json(saved);
});

api.post('/theory-models/:id/review', async (c) => {
  const body = await parseBody(c, z.object({ status: z.enum(REVIEW_STATUSES) }));
  if (body instanceof Response) return body;
  const updated = await reviewTheoryModel(c.env.DB, c.req.param('id'), body.status, USER);
  return updated ? c.json({ ok: true, model: updated }) : bad(c, 'not_found', 404);
});

api.delete('/theory-models/:id', async (c) => {
  const deleted = await deleteTheoryModel(c.env.DB, c.req.param('id'), USER, { overwrite_approved: true });
  return deleted ? c.json({ ok: true }) : bad(c, 'not_found', 404);
});

// ---------------------------------------------------------------------------
// 文法与修辞卡片（P2）
// ---------------------------------------------------------------------------

api.get('/style-cards', async (c) => {
  const q = c.req.query();
  return c.json(
    await listStyleCards(c.env.DB, {
      paper_id: q.paper_id || undefined,
      journal_id: q.journal_id || undefined,
      section_type: q.section_type || undefined,
      move_term_id: q.move_term_id || undefined,
      review_status: q.review_status || undefined,
      language: q.language || undefined,
      q: q.q || undefined,
      limit: q.limit ? Number(q.limit) : 50,
      offset: q.offset ? Number(q.offset) : 0,
    }),
  );
});

api.get('/papers/:id/style-cards', async (c) => c.json(await listStyleCardsForPaper(c.env.DB, c.req.param('id'))));

api.post('/papers/:id/style-cards', async (c) => {
  const paper = await getPaper(c.env.DB, c.req.param('id'));
  if (!paper) return bad(c, 'not_found', 404);
  const body = await parseBody(
    c,
    z.union([z.object({ cards: z.array(styleCardPayloadSchema).min(1).max(30) }), styleCardPayloadSchema]),
  );
  if (body instanceof Response) return body;
  const cards = 'cards' in body ? body.cards : [body];
  const res = await saveStyleCardsBatch(c.env.DB, paper, cards, USER, { overwrite_approved: true, require_move: false });
  if (res.saved_count === 0) {
    return bad(c, res.results[0]?.error ?? '文法卡片校验未通过', 400, { results: res.results });
  }
  await advanceStatus(c.env.DB, paper.id, 'style_done', USER);
  return c.json(res);
});

api.patch('/style-cards/:id', async (c) => {
  const existing = await getStyleCard(c.env.DB, c.req.param('id'));
  if (!existing) return bad(c, 'not_found', 404);
  const paper = await getPaper(c.env.DB, existing.paper_id);
  if (!paper) return bad(c, 'not_found', 404);
  const body = await parseBody(c, styleCardPayloadSchema);
  if (body instanceof Response) return body;
  const res = await saveStyleCardsBatch(
    c.env.DB,
    paper,
    [{ ...body, id: existing.id }],
    USER,
    { overwrite_approved: true, require_move: false },
  );
  if (res.saved_count === 0) {
    return bad(c, res.results[0]?.error ?? '文法卡片校验未通过', 400, { results: res.results });
  }
  return c.json({ ok: true, result: res.results[0], card: await getStyleCard(c.env.DB, existing.id) });
});

api.post('/style-cards/:id/review', async (c) => {
  const body = await parseBody(c, z.object({ status: z.enum(REVIEW_STATUSES) }));
  if (body instanceof Response) return body;
  const updated = await reviewStyleCard(c.env.DB, c.req.param('id'), body.status, USER);
  return updated ? c.json({ ok: true, card: updated }) : bad(c, 'not_found', 404);
});

api.post('/papers/:id/style-cards/approve-all', async (c) => {
  if (!(await getPaper(c.env.DB, c.req.param('id')))) return bad(c, 'not_found', 404);
  const { approved, skipped } = await approveDraftStyleCardsForPaper(c.env.DB, c.req.param('id'), USER);
  return c.json({ ok: true, approved, skipped });
});

api.delete('/style-cards/:id', async (c) => {
  const deleted = await deleteStyleCard(c.env.DB, c.req.param('id'), USER, { overwrite_approved: true });
  return deleted ? c.json({ ok: true }) : bad(c, 'not_found', 404);
});

// ---------------------------------------------------------------------------
// 笔记
// ---------------------------------------------------------------------------

api.get('/notes', async (c) =>
  c.json(
    await listNotes(c.env.DB, {
      target_type: c.req.query('target_type') || undefined,
      target_id: c.req.query('target_id') || undefined,
      limit: Number(c.req.query('limit') ?? 100),
    }),
  ),
);

api.post('/notes', async (c) => {
  const body = await parseBody(c, notePayloadSchema);
  if (body instanceof Response) return body;
  const id = await addNote(c.env.DB, { ...body, author: 'user' }, USER);
  return c.json({ id });
});

api.delete('/notes/:id', async (c) => {
  await deleteNote(c.env.DB, c.req.param('id'), USER);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// 期刊
// ---------------------------------------------------------------------------

api.get('/journals', async (c) => c.json(await listJournals(c.env.DB)));

api.get('/journals/:id', async (c) => {
  const j = await getJournal(c.env.DB, c.req.param('id'));
  return j ? c.json(j) : bad(c, 'not_found', 404);
});

api.post('/journals', async (c) => {
  const body = await parseBody(c, journalPayloadSchema);
  if (body instanceof Response) return body;
  return c.json({ id: await createJournal(c.env.DB, body, USER) });
});

api.patch('/journals/:id', async (c) => {
  const body = await parseBody(c, journalPayloadSchema.partial());
  if (body instanceof Response) return body;
  await updateJournal(c.env.DB, c.req.param('id'), body, USER);
  return c.json({ ok: true });
});

api.get('/journals/:id/profile', async (c) => {
  const ver = c.req.query('version');
  const bundle = await getJournalProfileBundle(c.env.DB, c.req.param('id'), {
    version: ver ? Number(ver) : undefined,
    include_stats: true,
  });
  return bundle ? c.json(bundle) : bad(c, 'not_found', 404);
});

api.post('/journals/:id/profiles', async (c) => {
  const body = await parseBody(c, journalProfilePayloadSchema);
  if (body instanceof Response) return body;
  const created = await createJournalProfileVersion(c.env.DB, c.req.param('id'), body, USER);
  return c.json({ ok: true, profile: created });
});

api.patch('/journal-profiles/:id', async (c) => {
  const body = await parseBody(c, journalProfilePayloadSchema.partial());
  if (body instanceof Response) return body;
  const updated = await updateJournalProfileById(c.env.DB, c.req.param('id'), body, USER);
  return updated ? c.json({ ok: true, profile: updated }) : bad(c, 'not_found', 404);
});

api.post('/journal-profiles/:id/review', async (c) => {
  const body = await parseBody(c, z.object({ status: z.enum(REVIEW_STATUSES), set_current: z.boolean().optional() }));
  if (body instanceof Response) return body;
  const updated = await reviewJournalProfile(c.env.DB, c.req.param('id'), body.status, USER, {
    set_current: body.set_current,
  });
  return updated ? c.json({ ok: true, profile: updated }) : bad(c, 'not_found', 404);
});

api.post('/journals/compare', async (c) => {
  const body = await parseBody(
    c,
    z.object({
      journals: z.array(z.string().trim().min(1).max(200)).min(2).max(5),
      section_type: z.enum(SECTION_TYPES).optional(),
      rhetorical_move: z.string().trim().max(100).optional(),
    }),
  );
  if (body instanceof Response) return body;
  return c.json(await compareJournals(c.env.DB, body));
});

// ---------------------------------------------------------------------------
// 词表
// ---------------------------------------------------------------------------

api.get('/taxonomy', async (c) =>
  c.json(
    await listTerms(c.env.DB, {
      facet: c.req.query('facet') || undefined,
      statuses: ['active', 'proposed', 'deprecated'],
    }),
  ),
);

api.post('/taxonomy', async (c) => {
  const body = await parseBody(c, termPayloadSchema);
  if (body instanceof Response) return body;
  try {
    return c.json({ id: await createTerm(c.env.DB, body, 'active', USER) });
  } catch (e) {
    return bad(c, 'duplicate_term', 409, { detail: String(e) });
  }
});

api.patch('/taxonomy/:id', async (c) => {
  const body = await parseBody(
    c,
    termPayloadSchema.omit({ facet: true }).partial().extend({ status: z.enum(['active', 'proposed', 'deprecated']).optional() }),
  );
  if (body instanceof Response) return body;
  if (!(await getTerm(c.env.DB, c.req.param('id')))) return bad(c, 'not_found', 404);
  await updateTerm(c.env.DB, c.req.param('id'), body, USER);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// P4 写作项目（论文产线）
// ---------------------------------------------------------------------------

api.get('/projects', async (c) => {
  const status = c.req.query('status');
  const parsed = z.enum(PROJECT_STATUSES).optional().safeParse(status || undefined);
  if (!parsed.success) return bad(c, 'invalid_status');
  return c.json(await listWritingProjects(c.env.DB, { status: parsed.data }));
});

api.get('/projects/:id', async (c) => {
  const st = await getProjectState(c.env.DB, c.req.param('id'));
  return st ? c.json(st) : bad(c, 'not_found', 404);
});

api.patch('/projects/:id', async (c) => {
  const body = await parseBody(
    c,
    z
      .object({ title: z.string().trim().min(1).max(120).optional(), status: z.enum(PROJECT_STATUSES).optional() })
      .merge(projectFrontMatterSchema),
  );
  if (body instanceof Response) return body;
  return c.json({ ok: true, project: await updateWritingProject(c.env.DB, c.req.param('id'), body, USER) });
});

api.get('/projects/:id/artifacts/:artifactId', async (c) => {
  const art = await getArtifact(c.env.DB, c.req.param('artifactId'));
  return art && art.project_id === c.req.param('id') ? c.json(art) : bad(c, 'not_found', 404);
});

api.post('/projects/:id/artifacts/:artifactId/review', async (c) => {
  const body = await parseBody(
    c,
    z.object({
      decision: z.enum(['approve', 'reject']),
      note: z.string().trim().max(4000).optional(),
      overwrite_approved: z.boolean().optional(),
    }),
  );
  if (body instanceof Response) return body;
  const art = await getArtifact(c.env.DB, c.req.param('artifactId'));
  if (!art || art.project_id !== c.req.param('id')) return bad(c, 'not_found', 404);
  const res = await reviewProjectArtifact(c.env.DB, art.id, body, USER);
  return c.json({ ok: true, artifact: res.artifact, project_stage: res.project_stage });
});

api.get('/projects/:id/evidence', async (c) => {
  if (!(await getWritingProject(c.env.DB, c.req.param('id')))) return bad(c, 'not_found', 404);
  const kind = c.req.query('kind');
  const status = c.req.query('status');
  if (kind && !(EVIDENCE_KINDS as readonly string[]).includes(kind)) return bad(c, 'invalid_kind');
  if (status && !(EVIDENCE_STATUSES as readonly string[]).includes(status)) return bad(c, 'invalid_status');
  return c.json(
    await listEvidence(c.env.DB, c.req.param('id'), {
      section_key: c.req.query('section_key') || undefined,
      include_global: c.req.query('include_global') !== 'false',
      kind: (kind as EvidenceKind | undefined) || undefined,
      status: (status as EvidenceStatus | undefined) || undefined,
      q: c.req.query('q') || undefined,
    }),
  );
});

api.post('/projects/:id/evidence', async (c) => {
  const body = await parseBody(c, evidencePayloadSchema);
  if (body instanceof Response) return body;
  const res = await addEvidence(c.env.DB, c.req.param('id'), body, USER);
  return c.json({ ok: true, ...res });
});

api.patch('/projects/:id/evidence/:evidenceId', async (c) => {
  const body = await parseBody(c, evidenceUpdateSchema);
  if (body instanceof Response) return body;
  const updated = await updateEvidence(c.env.DB, c.req.param('id'), c.req.param('evidenceId'), body, USER);
  return c.json({ ok: true, item: updated });
});

api.delete('/projects/:id/evidence/:evidenceId', async (c) => {
  const deleted = await deleteEvidence(c.env.DB, c.req.param('id'), c.req.param('evidenceId'), USER);
  return deleted ? c.json({ ok: true }) : bad(c, 'not_found', 404);
});

api.get('/projects/:id/attachments', async (c) => {
  if (!(await getWritingProject(c.env.DB, c.req.param('id')))) return bad(c, 'not_found', 404);
  return c.json({ attachments: await listProjectAttachments(c.env.DB, c.req.param('id')) });
});

api.post('/projects/:id/attachments', async (c) => {
  const projectId = c.req.param('id');
  const ct = c.req.header('content-type') ?? '';
  if (ct.includes('multipart/form-data')) {
    const form = await c.req.formData();
    const file = form.get('file');
    if (!(file instanceof File)) return bad(c, 'missing_file');
    if (file.size > MAX_ATTACHMENT_BYTES) return bad(c, 'file_too_large', 413);
    const kindRaw = String(form.get('kind') ?? '').trim();
    const kind: AttachmentKind | undefined = (ATTACHMENT_KINDS as readonly string[]).includes(kindRaw)
      ? (kindRaw as AttachmentKind)
      : undefined;
    const desc = form.get('description');
    const extracted = form.get('extracted_text');
    const buf = new Uint8Array(await file.arrayBuffer());
    const created = await createProjectAttachment(
      c.env,
      projectId,
      {
        filename: file.name,
        mime_type: file.type || 'application/octet-stream',
        kind,
        description: typeof desc === 'string' ? desc : null,
        bytes: buf,
        extracted_text: typeof extracted === 'string' && extracted.trim() ? extracted : null,
      },
      USER,
    );
    return c.json({ ok: true, attachment: created });
  }

  const body = await parseBody(c, attachmentTextPayloadSchema);
  if (body instanceof Response) return body;
  const created = await createProjectAttachment(
    c.env,
    projectId,
    {
      filename: body.filename,
      mime_type: body.mime_type ?? 'text/plain; charset=utf-8',
      kind: body.kind,
      description: body.description ?? null,
      extracted_text: body.content_text,
    },
    USER,
  );
  return c.json({ ok: true, attachment: created });
});

api.get('/projects/:id/attachments/:attId', async (c) => {
  const offset = Number(c.req.query('offset') ?? 0);
  const maxChars = Number(c.req.query('max_chars') ?? 20000);
  const detail = await readProjectAttachment(c.env.DB, c.req.param('id'), c.req.param('attId'), {
    offset: Number.isFinite(offset) ? offset : 0,
    max_chars: Number.isFinite(maxChars) ? maxChars : 20000,
  });
  return detail ? c.json(detail) : bad(c, 'not_found', 404);
});

api.get('/projects/:id/attachments/:attId/file', async (c) => {
  const detail = await readProjectAttachment(c.env.DB, c.req.param('id'), c.req.param('attId'), { max_chars: 200 });
  if (!detail?.r2_key) return bad(c, 'not_found', 404);
  const obj = await c.env.PAPERS.get(detail.r2_key);
  if (!obj) return bad(c, 'not_found', 404);
  return new Response(obj.body, {
    headers: attachmentDownloadHeaders(detail.mime_type, detail.filename),
  });
});

api.delete('/projects/:id/attachments/:attId', async (c) => {
  const deleted = await deleteProjectAttachment(c.env, c.req.param('id'), c.req.param('attId'), USER);
  return deleted ? c.json({ ok: true }) : bad(c, 'not_found', 404);
});

api.get('/projects/:id/sections/:sectionKey/brief', async (c) => {
  return c.json(await getSectionBrief(c.env.DB, c.req.param('id'), c.req.param('sectionKey')));
});

// Jasmine 在后台亲手修改分节稿：生成由她署名的新版本，自动差分为改写正反例
api.post('/projects/:id/sections/:sectionKey/revision', async (c) => {
  const sectionKey = c.req.param('sectionKey');
  if (!/^[a-z0-9_-]{1,40}$/.test(sectionKey)) return bad(c, 'invalid_section_key');
  const body = await parseBody(
    c,
    z.object({
      content_md: z.string().min(20).max(120000),
      base_artifact_id: z.string().trim().max(64).nullable().optional(),
      approve: z.boolean().optional(),
      overwrite_approved: z.boolean().optional(),
    }),
  );
  if (body instanceof Response) return body;
  if (!(await getWritingProject(c.env.DB, c.req.param('id')))) return bad(c, 'not_found', 404);
  const res = await saveUserSectionRevision(
    c.env.DB,
    {
      project_id: c.req.param('id'),
      section_key: sectionKey,
      content_md: body.content_md,
      base_artifact_id: body.base_artifact_id ?? null,
      approve: body.approve === true,
      overwrite_approved: body.overwrite_approved === true,
      confirmation_source: 'admin_session',
    },
    USER,
  );
  return c.json({
    ok: true,
    artifact: {
      id: res.artifact.id,
      version: res.artifact.version,
      status: res.artifact.status,
      warnings: res.artifact.warnings,
      created_at: res.artifact.created_at,
    },
    gate_skipped: res.gate_skipped,
    style_learning: res.style_learning,
  });
});

api.get('/projects/:id/lint', async (c) => {
  const styleRaw = c.req.query('citation_style');
  if (styleRaw && !(CITATION_EXPORT_STYLES as readonly string[]).includes(styleRaw)) {
    return bad(c, 'invalid_citation_style');
  }
  const approvedOnly = c.req.query('approved_sections_only') === 'true';
  return c.json(
    await lintManuscript(c.env.DB, c.req.param('id'), {
      citation_style: (styleRaw as CitationExportStyle | undefined) ?? 'auto',
      approved_sections_only: approvedOnly,
    }),
  );
});

api.post('/projects/:id/relay-diagnose', async (c) => {
  const body = await parseBody(
    c,
    z.object({
      raw_markdown: z.string().trim().min(40).max(200000).optional(),
      journal: z.string().trim().max(200).optional(),
    }),
  );
  if (body instanceof Response) return body;
  return c.json(
    await diagnoseRelayManuscript(c.env.DB, {
      project_id: c.req.param('id'),
      raw_markdown: body.raw_markdown ?? null,
      journal: body.journal ?? null,
    }),
  );
});

api.post('/projects/:id/export', async (c) => {
  const body = await parseBody(
    c,
    z.object({
      citation_style: z.enum(CITATION_EXPORT_STYLES).optional(),
      include_en_abstract: z.boolean().optional(),
      allow_draft_sections: z.boolean().optional(),
      skip_gate_reason: z.string().trim().max(2000).nullable().optional(),
    }),
  );
  if (body instanceof Response) return body;
  const res = await assembleManuscript(c.env, c.req.param('id'), body, USER);
  return c.json({
    ok: true,
    artifact: {
      id: res.artifact.id,
      version: res.artifact.version,
      status: res.artifact.status,
      warnings: res.artifact.warnings,
      created_at: res.artifact.created_at,
    },
    gate_skipped: res.gate_skipped,
    summary: res.summary,
  });
});

api.get('/projects/:id/exports/:artifactId/file', async (c) => {
  const fmtRaw = (c.req.query('format') ?? 'docx').toLowerCase();
  if (fmtRaw !== 'docx' && fmtRaw !== 'md') return bad(c, 'invalid_format');
  const dl = await getManuscriptExportDownload(c.env, c.req.param('id'), c.req.param('artifactId'), fmtRaw);
  if (!dl) return bad(c, 'not_found', 404);
  return new Response(dl.body as BodyInit, { headers: dl.headers });
});

api.get('/projects/:id/external-sources', async (c) => {
  if (!(await getWritingProject(c.env.DB, c.req.param('id')))) return bad(c, 'not_found', 404);
  return c.json(await summarizeProjectExternalScan(c.env.DB, c.req.param('id')));
});

api.post('/projects/:id/external-sources', async (c) => {
  if (!(await getWritingProject(c.env.DB, c.req.param('id')))) return bad(c, 'not_found', 404);
  const body = await parseBody(
    c,
    z.union([
      z.object({ items: z.array(projectExternalSourceItemSchema).min(1).max(50) }),
      projectExternalSourceItemSchema,
    ]),
  );
  if (body instanceof Response) return body;
  const maybeBatch = body as { items?: z.infer<typeof projectExternalSourceItemSchema>[] };
  const items = Array.isArray(maybeBatch.items)
    ? maybeBatch.items
    : [body as z.infer<typeof projectExternalSourceItemSchema>];
  const res = await saveProjectExternalScanBatch(c.env.DB, c.req.param('id'), items, USER);
  return c.json({ ok: true, ...res });
});

api.delete('/projects/:id/external-sources/:itemId', async (c) => {
  if (!(await getWritingProject(c.env.DB, c.req.param('id')))) return bad(c, 'not_found', 404);
  const deleted = await deleteProjectExternalSource(c.env.DB, c.req.param('id'), c.req.param('itemId'), USER);
  return deleted ? c.json({ ok: true }) : bad(c, 'not_found', 404);
});

// ---------------------------------------------------------------------------
// P4-D 三级权威信源白名单与引源偏好图谱
// ---------------------------------------------------------------------------

api.get('/sources/trusted', async (c) => {
  const q = c.req.query();
  const items = await listTrustedSources(c.env.DB, {
    tier: q.tier || undefined,
    category: q.category || undefined,
    paywall_type: q.paywall_type || undefined,
    enabled_only: q.enabled_only === 'true',
    q: q.q || undefined,
  });
  return c.json({
    items,
    counts: {
      total: items.length,
      tier1_official: items.filter((i) => i.tier === 'tier1_official').length,
      tier2_scholarly_thinktank: items.filter((i) => i.tier === 'tier2_scholarly_thinktank').length,
      tier3_media: items.filter((i) => i.tier === 'tier3_media').length,
      blocked: items.filter((i) => i.tier === 'blocked').length,
      paywall: items.filter((i) => i.tier !== 'blocked' && i.paywall_type === 'paywall').length,
    },
  });
});

api.post('/sources/trusted', async (c) => {
  const body = await parseBody(c, trustedSourcePayloadSchema);
  if (body instanceof Response) return body;
  const source = await createTrustedSource(c.env.DB, body, USER);
  return c.json({ ok: true, source });
});

api.patch('/sources/trusted/:id', async (c) => {
  const body = await parseBody(c, trustedSourcePatchSchema);
  if (body instanceof Response) return body;
  const source = await updateTrustedSource(c.env.DB, c.req.param('id'), body, USER);
  return source ? c.json({ ok: true, source }) : bad(c, 'not_found', 404);
});

api.delete('/sources/trusted/:id', async (c) => {
  const deleted = await deleteTrustedSource(c.env.DB, c.req.param('id'), USER);
  return deleted ? c.json({ ok: true }) : bad(c, 'not_found', 404);
});

api.get('/sources/citation-patterns', async (c) => {
  const q = c.req.query();
  const items = await listCitationPatterns(c.env.DB, {
    journal_id: q.journal_id || undefined,
    paper_id: q.paper_id || undefined,
    origin_type: q.origin_type || undefined,
    cited_channel_type: q.cited_channel_type || undefined,
    review_status: q.review_status || undefined,
    limit: q.limit ? Number(q.limit) : 150,
  });
  return c.json({ items });
});

api.post('/sources/citation-patterns', async (c) => {
  const body = await parseBody(
    c,
    z.union([
      z.object({ patterns: z.array(citationPatternPayloadSchema).min(1).max(30) }),
      citationPatternPayloadSchema,
    ]),
  );
  if (body instanceof Response) return body;
  const maybeBatch = body as { patterns?: z.infer<typeof citationPatternPayloadSchema>[] };
  const patterns = Array.isArray(maybeBatch.patterns)
    ? maybeBatch.patterns
    : [body as z.infer<typeof citationPatternPayloadSchema>];
  const items = await saveCitationPatternsBatch(c.env.DB, patterns, USER);
  return c.json({ ok: true, items });
});

api.patch('/sources/citation-patterns/:id', async (c) => {
  const body = await parseBody(c, citationPatternPatchSchema);
  if (body instanceof Response) return body;
  const pattern = await updateCitationPattern(c.env.DB, c.req.param('id'), body, USER);
  return pattern ? c.json({ ok: true, pattern }) : bad(c, 'not_found', 404);
});

api.delete('/sources/citation-patterns/:id', async (c) => {
  const deleted = await deleteCitationPattern(c.env.DB, c.req.param('id'), USER);
  return deleted ? c.json({ ok: true }) : bad(c, 'not_found', 404);
});

api.get('/journals/:id/citation-stats', async (c) => {
  const journal = await getJournal(c.env.DB, c.req.param('id'));
  if (!journal) return bad(c, 'not_found', 404);
  const [empirical, patterns] = await Promise.all([
    analyzeEmpiricalCitations(c.env.DB, { journal_id: journal.id }),
    listCitationPatterns(c.env.DB, { journal_id: journal.id, limit: 100 }),
  ]);
  return c.json({ journal, empirical, patterns });
});

// ---------------------------------------------------------------------------
// P5 作者行文记忆 × 库内文法协同
// ---------------------------------------------------------------------------

const styleDetectorSchema = z.union([
  z.object({ type: z.literal('builtin'), id: z.enum(BUILTIN_DETECTOR_IDS), params: z.record(z.string(), z.unknown()).optional() }),
  z.object({
    type: z.literal('regex'),
    pattern: z.string().min(1).max(200),
    flags: z.string().max(4).regex(/^[imsu]*$/).optional(),
    label: z.string().max(60).optional(),
    min_in_window: z.number().int().min(1).max(20).optional(),
    window_chars: z.number().int().min(40).max(2000).optional(),
  }),
]);

const styleRuleCreateSchema = z.object({
  statement: z.string().trim().min(6).max(400),
  rule_kind: z.enum(STYLE_RULE_KINDS),
  scope_level: z.enum(STYLE_SCOPE_LEVELS),
  journal_id: z.string().trim().max(64).nullable().optional(),
  section_type: z.enum(SECTION_TYPES).nullable().optional(),
  language: z.enum(['zh', 'en']).nullable().optional(),
  project_id: z.string().trim().max(64).nullable().optional(),
  rationale: z.string().trim().max(2000).nullable().optional(),
  applies_when: z.string().trim().max(1000).nullable().optional(),
  exceptions: z.string().trim().max(1000).nullable().optional(),
  detector: styleDetectorSchema.nullable().optional(),
  severity: z.enum(['hint', 'warn']).optional(),
  origin: z.enum(['user_correction', 'user_edit', 'user_endorsement', 'journal_profile', 'corpus_mined']).default('user_correction'),
  user_quote: z.string().trim().max(4000).nullable().optional(),
  activate: z.boolean().optional(),
});

const styleRulePatchSchema = z.object({
  statement: z.string().trim().min(6).max(400).optional(),
  rule_kind: z.enum(STYLE_RULE_KINDS).optional(),
  rationale: z.string().trim().max(2000).nullable().optional(),
  applies_when: z.string().trim().max(1000).nullable().optional(),
  exceptions: z.string().trim().max(1000).nullable().optional(),
  scope_level: z.enum(STYLE_SCOPE_LEVELS).optional(),
  journal_id: z.string().trim().max(64).nullable().optional(),
  section_type: z.enum(SECTION_TYPES).nullable().optional(),
  language: z.enum(['zh', 'en']).nullable().optional(),
  severity: z.enum(['hint', 'warn']).optional(),
  exempt_section_types: z.array(z.enum(SECTION_TYPES)).max(9).optional(),
  detector: styleDetectorSchema.nullable().optional(),
});

api.get('/style-rules', async (c) => {
  const q = c.req.query();
  const parsed = z
    .object({
      status: z.enum(['live', 'all', ...STYLE_RULE_STATUSES]).optional(),
      scope_level: z.enum(STYLE_SCOPE_LEVELS).optional(),
      origin: z.enum(STYLE_RULE_ORIGINS).optional(),
    })
    .safeParse({ status: q.status || undefined, scope_level: q.scope_level || undefined, origin: q.origin || undefined });
  if (!parsed.success) return bad(c, 'validation_failed', 400, { issues: parsed.error.issues });
  return c.json(
    await listStyleRules(c.env.DB, {
      ...parsed.data,
      journal_id: q.journal_id || undefined,
      project_id: q.project_id || undefined,
      q: q.q || undefined,
      limit: q.limit ? Number(q.limit) : 200,
    }),
  );
});

api.post('/style-rules', async (c) => {
  const body = await parseBody(c, styleRuleCreateSchema);
  if (body instanceof Response) return body;
  const res = await proposeStyleRule(c.env.DB, USER, body);
  return c.json({ ok: true, ...res });
});

api.get('/style-rules/:id', async (c) => {
  const rule = await getStyleRule(c.env.DB, c.req.param('id'));
  if (!rule) return bad(c, 'not_found', 404);
  const [adjudications, exemplars] = await Promise.all([
    listStyleAdjudications(c.env.DB, rule.id),
    listStyleExemplars(c.env.DB, { rule_id: rule.id, limit: 50 }),
  ]);
  return c.json({ rule: summarizeRule(rule), rationale: rule.rationale, review_note: rule.review_note, adjudications, exemplars });
});

api.post('/style-rules/:id/review', async (c) => {
  const body = await parseBody(
    c,
    z.object({
      action: z.enum(STYLE_REVIEW_ACTIONS),
      note: z.string().trim().max(2000).optional(),
      patch: styleRulePatchSchema.optional(),
    }),
  );
  if (body instanceof Response) return body;
  const res = await reviewStyleRule(c.env.DB, USER, {
    rule_id: c.req.param('id'),
    action: body.action,
    user_confirmation: body.note || null,
    patch: body.patch,
  });
  return c.json({ ok: true, ...res });
});

api.get('/style-rules/:id/conflicts', async (c) => {
  const q = c.req.query();
  const sec = z.enum(SECTION_TYPES).optional().safeParse(q.section_type || undefined);
  if (!sec.success) return bad(c, 'invalid_section_type');
  const limit = Number(q.limit ?? 6);
  return c.json(
    await getStyleConflictCases(c.env.DB, c.req.param('id'), {
      limit: Number.isFinite(limit) ? limit : 6,
      include_adjudicated: q.include_adjudicated === 'true',
      journal_id: q.journal_id || null,
      section_type: sec.data ?? null,
    }),
  );
});

api.post('/style-rules/:id/adjudications', async (c) => {
  const body = await parseBody(
    c,
    z.object({
      case_kind: z.enum(['card', 'corpus_passage', 'draft_sentence']),
      card_id: z.string().trim().max(64).nullable().optional(),
      paper_id: z.string().trim().max(64).nullable().optional(),
      artifact_id: z.string().trim().max(64).nullable().optional(),
      pdf_page: z.number().int().min(1).nullable().optional(),
      printed_page: z.string().trim().max(20).nullable().optional(),
      section_type: z.enum(SECTION_TYPES).nullable().optional(),
      excerpt: z.string().trim().min(2).max(1200),
      context_before: z.string().max(600).nullable().optional(),
      context_after: z.string().max(600).nullable().optional(),
      verdict: z.enum(STYLE_VERDICTS),
      user_reason: z.string().trim().min(2).max(2000),
      learned_condition: z.string().trim().max(500).nullable().optional(),
      applies_to_section_type: z.enum(SECTION_TYPES).nullable().optional(),
    }),
  );
  if (body instanceof Response) return body;
  const res = await recordStyleAdjudication(c.env.DB, USER, { ...body, rule_id: c.req.param('id') });
  return c.json({ ok: true, ...res });
});

api.get('/style-memory/digest', async (c) =>
  c.json(await styleMemoryDigest(c.env.DB, { project_id: c.req.query('project_id') || null })),
);

api.get('/style-memory/consolidate', async (c) => c.json(await consolidateStyleMemory(c.env.DB)));

api.post('/style-memory/baselines', async (c) => {
  const body = await parseBody(c, z.object({ journal_id: z.string().trim().max(64).nullable().optional() }));
  if (body instanceof Response) return body;
  const journalId = body.journal_id ?? null;
  const [metrics, discourse] = await Promise.all([
    computeJournalStyleMetrics(c.env.DB, { journal_id: journalId }),
    mineDiscourseUnitsFromCorpus(c.env.DB, { journal_id: journalId }),
  ]);
  const semantic = await rebuildSemanticVectors(c.env.DB, { journal_id: journalId });
  return c.json({ ok: true, ...metrics, discourse_units: discourse, semantic_vectors: semantic });
});

api.post('/style-memory/semantic-vectors', async (c) => {
  const body = await parseBody(
    c,
    z.object({
      journal_id: z.string().trim().max(64).nullable().optional(),
      paper_id: z.string().trim().max(64).nullable().optional(),
      entity_types: z.array(z.enum(['theory_model', 'discourse_unit', 'style_card'])).min(1).max(3).optional(),
    }),
  );
  if (body instanceof Response) return body;
  return c.json({ ok: true, ...(await rebuildSemanticVectors(c.env.DB, body)) });
});

api.post('/style-memory/discourse-units', async (c) => {
  const body = await parseBody(
    c,
    z.object({
      journal_id: z.string().trim().max(64).nullable().optional(),
      paper_id: z.string().trim().max(64).nullable().optional(),
      max_per_paper: z.number().int().min(2).max(20).optional(),
    }),
  );
  if (body instanceof Response) return body;
  return c.json({ ok: true, ...(await mineDiscourseUnitsFromCorpus(c.env.DB, body)) });
});

api.get('/style-memory/discourse-units', async (c) => {
  const q = c.req.query();
  const sectionType = q.section_type ? z.enum(SECTION_TYPES).safeParse(q.section_type) : null;
  if (sectionType && !sectionType.success) return bad(c, 'invalid_section_type');
  return c.json(
    await fetchDiscourseUnitsForWriting(c.env.DB, {
      journal: q.journal || null,
      journal_id: q.journal_id || null,
      section_type: sectionType?.data ?? null,
      rhetorical_move: q.rhetorical_move || null,
      query_text: q.q || null,
      language: q.language === 'en' ? 'en' : 'zh',
      limit: q.limit ? Number(q.limit) : 4,
      project_id: q.project_id || null,
    }),
  );
});

api.get('/style-exemplars', async (c) => {
  const q = c.req.query();
  const status = z.enum(['candidate', 'gold', 'rejected']).optional().safeParse(q.status || undefined);
  if (!status.success) return bad(c, 'invalid_status');
  return c.json({
    items: await listStyleExemplars(c.env.DB, {
      rule_id: q.rule_id || undefined,
      project_id: q.project_id || undefined,
      status: status.data,
      limit: q.limit ? Number(q.limit) : 50,
    }),
  });
});

api.post('/style-exemplars/:id', async (c) => {
  const body = await parseBody(
    c,
    z.object({
      status: z.enum(['candidate', 'gold', 'rejected']).optional(),
      diagnosis: z.string().trim().max(400).optional(),
      before_skeleton: z.string().trim().max(600).optional(),
      after_skeleton: z.string().trim().max(600).optional(),
      rule_id: z.string().trim().max(64).optional(),
    }),
  );
  if (body instanceof Response) return body;
  const res = await curateStyleExemplar(c.env.DB, USER, { ...body, exemplar_id: c.req.param('id') });
  return c.json({ ok: true, ...res });
});

// ---------------------------------------------------------------------------
// 访问令牌
// ---------------------------------------------------------------------------

api.get('/tokens', async (c) => c.json(await listTokens(c.env.DB)));

api.post('/tokens', async (c) => {
  const body = await parseBody(c, z.object({ name: z.string().trim().min(1).max(40) }));
  if (body instanceof Response) return body;
  return c.json(await createToken(c.env.DB, body.name));
});

api.delete('/tokens/:id', async (c) => {
  await revokeToken(c.env.DB, c.req.param('id'));
  return c.json({ ok: true });
});

api.get('/oauth/grants', async (c) => c.json(await listOAuthGrants(c.env.DB)));

api.delete('/oauth/grants/:id', async (c) => {
  await revokeOAuthGrantById(c.env.DB, c.req.param('id'));
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// DeepSeek 旗舰模型辅助（题录识别、存量修复、全文深度分拣）
// ---------------------------------------------------------------------------

api.get('/ai/status', (c) => c.json(getDeepSeekStatus(c.env)));

api.post('/ai/extract-meta', async (c) => {
  const body = await parseBody(c, extractMetaRequestSchema);
  if (body instanceof Response) return body;
  return c.json(await extractMetaWithDeepSeek(c.env, body));
});

const aiFixMetaBodySchema = z
  .object({
    detected_offset: extractMetaRequestSchema.shape.detected_offset,
    sample_pages: extractMetaRequestSchema.shape.sample_pages.optional(),
  })
  .optional();

api.post('/papers/:id/ai-fix-meta', async (c) => {
  let raw: unknown = undefined;
  const ct = c.req.header('content-type') ?? '';
  if (ct.includes('application/json')) {
    raw = await c.req.json().catch(() => undefined);
  }
  const parsed = aiFixMetaBodySchema.safeParse(raw);
  if (!parsed.success) return bad(c, 'validation_failed', 400, { issues: parsed.error.issues });
  return c.json(await fixPaperMetaWithDeepSeek(c.env, c.req.param('id'), parsed.data));
});

const aiTriageBodySchema = z
  .object({
    overwrite_approved: z.boolean().optional(),
    also_fix_meta: z.boolean().optional(),
  })
  .optional();

api.post('/papers/:id/ai-triage', async (c) => {
  let raw: unknown = undefined;
  const ct = c.req.header('content-type') ?? '';
  if (ct.includes('application/json')) {
    raw = await c.req.json().catch(() => undefined);
  }
  const parsed = aiTriageBodySchema.safeParse(raw);
  if (!parsed.success) return bad(c, 'validation_failed', 400, { issues: parsed.error.issues });
  return c.json(await triagePaperWithDeepSeek(c.env, c.req.param('id'), parsed.data));
});

api.onError((err, c) => {
  if (err instanceof DomainValidationError) {
    const status = err.code === 'not_found' ? 404 : err.code === 'already_approved' ? 409 : 400;
    return c.json({ error: err.message, code: err.code }, status);
  }
  if (err instanceof DeepSeekError) {
    return c.json(
      { error: err.message, code: err.code },
      err.status as 400 | 404 | 409 | 500 | 502 | 503,
    );
  }
  console.error('api error', err);
  return c.json({ error: 'internal_error', detail: String(err) }, 500);
});
