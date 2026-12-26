import type { z } from 'zod';
import type { Actor } from '../env';
import { newId, nowIso, parseJson } from '../lib/util';
import type { JournalProfilePayload, journalPayloadSchema } from '../schemas';
import { JOURNAL_TIERS, type JournalTier, type ReviewStatus } from '../shared/constants';
import { activityStmt } from './activity';
import {
  analyzeEmpiricalCitations,
  listCitationPatterns,
  type CitationPatternRow,
  type EmpiricalCitationProfile,
} from './sources';
import { DomainValidationError } from './theory';

export interface JournalRow {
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
  created_at: string;
  updated_at: string;
  paper_count?: number;
  card_count?: number;
  current_profile_version?: number | null;
  current_profile_status?: ReviewStatus | null;
}

export async function listJournals(db: D1Database, opts: { tier?: string; group?: string } = {}): Promise<JournalRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.tier) {
    where.push('j.tier = ?');
    params.push(opts.tier);
  }
  if (opts.group) {
    where.push('j.journal_group = ?');
    params.push(opts.group);
  }
  const { results } = await db
    .prepare(
      `SELECT j.*,
         (SELECT count(*) FROM papers p WHERE p.journal_id = j.id) AS paper_count,
         (SELECT count(*) FROM style_cards sc WHERE sc.journal_id = j.id AND sc.review_status != 'rejected') AS card_count,
         (SELECT jp.version FROM journal_profiles jp WHERE jp.journal_id = j.id AND jp.is_current = 1 ORDER BY jp.version DESC LIMIT 1) AS current_profile_version,
         (SELECT jp.review_status FROM journal_profiles jp WHERE jp.journal_id = j.id AND jp.is_current = 1 ORDER BY jp.version DESC LIMIT 1) AS current_profile_status
       FROM journals j ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY j.language DESC, CASE j.tier WHEN 'CSSCI' THEN 0 WHEN 'CSSCI_EXT' THEN 1 WHEN 'SSCI' THEN 2 ELSE 3 END, j.id`,
    )
    .bind(...params)
    .all<JournalRow>();
  return results;
}

export async function getJournal(db: D1Database, id: string): Promise<JournalRow | null> {
  return db
    .prepare(
      `SELECT j.*,
         (SELECT count(*) FROM papers p WHERE p.journal_id = j.id) AS paper_count,
         (SELECT count(*) FROM style_cards sc WHERE sc.journal_id = j.id AND sc.review_status != 'rejected') AS card_count,
         (SELECT jp.version FROM journal_profiles jp WHERE jp.journal_id = j.id AND jp.is_current = 1 ORDER BY jp.version DESC LIMIT 1) AS current_profile_version,
         (SELECT jp.review_status FROM journal_profiles jp WHERE jp.journal_id = j.id AND jp.is_current = 1 ORDER BY jp.version DESC LIMIT 1) AS current_profile_status
       FROM journals j WHERE j.id = ?`,
    )
    .bind(id)
    .first<JournalRow>();
}

const PLACEHOLDER_JOURNAL_NAMES = new Set([
  '未知',
  '不详',
  '待定',
  '无',
  '没有',
  '暂无',
  '不明',
  'unknown',
  'n/a',
  'na',
  'n.a.',
  'n.a',
  'none',
  'null',
  'undefined',
  'nil',
  '-',
  '—',
  '–',
  '?',
  '？',
  'tbd',
  'todo',
]);

const JOURNAL_BRACKET_RE = /[《》〈〉「」『』【】<>［］\[\]]/g;

/** 规范化刊名：NFKC 全半角、去书名号/括号、压缩空白。保留原文大小写以便入库展示。 */
export function normalizeJournalName(name: string): string {
  return name
    .normalize('NFKC')
    .replace(JOURNAL_BRACKET_RE, '')
    .replace(/[“”"'‘’]/g, '')
    .replace(/[。．.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isPlaceholderJournalName(name: string | null | undefined): boolean {
  if (name == null) return true;
  const n = normalizeJournalName(name);
  if (!n || n.length < 2 || n.length > 200) return true;
  return PLACEHOLDER_JOURNAL_NAMES.has(n.toLowerCase());
}

export function inferJournalLanguage(name: string, hint?: 'zh' | 'en' | null): 'zh' | 'en' {
  if (hint === 'zh' || hint === 'en') return hint;
  return /[\u3400-\u9fff]/.test(name) ? 'zh' : 'en';
}

function journalMatchKeys(j: Pick<JournalRow, 'name_zh' | 'name_en'>): string[] {
  const keys = [normalizeJournalName(j.name_zh).toLowerCase()];
  if (j.name_en) keys.push(normalizeJournalName(j.name_en).toLowerCase());
  return keys.filter(Boolean);
}

async function listJournalIdentities(db: D1Database): Promise<JournalRow[]> {
  const { results } = await db.prepare('SELECT * FROM journals').all<JournalRow>();
  return results ?? [];
}

function matchJournalInList(journals: JournalRow[], name: string): JournalRow | null {
  const key = normalizeJournalName(name).toLowerCase();
  if (!key) return null;
  return journals.find((j) => journalMatchKeys(j).includes(key)) ?? null;
}

function isUniqueConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /UNIQUE constraint failed/i.test(msg);
}

function coerceJournalTier(tier: string | null | undefined): JournalTier {
  return JOURNAL_TIERS.includes(tier as JournalTier) ? (tier as JournalTier) : 'OTHER';
}

/** 按中文名或英文名查找期刊（忽略大小写、书名号、全半角与多余空白）。 */
export async function findJournalByName(db: D1Database, name: string): Promise<JournalRow | null> {
  if (isPlaceholderJournalName(name)) return null;
  return matchJournalInList(await listJournalIdentities(db), name);
}

export const WEP_JOURNAL_ID = 'jn_zh_001';
const WEP_JOURNAL_NAME_ZH = '世界经济与政治';
const WEP_JOURNAL_NAME_EN = 'world economics and politics';

/** 《世界经济与政治》识别：兼容 ID、中文名、英文名、书名号与多余空白。 */
export function isWepJournal(
  j: { id?: string | null; name_zh?: string | null; name_en?: string | null; journal?: string | null } | null | undefined,
): boolean {
  if (!j) return false;
  if (j.id === WEP_JOURNAL_ID) return true;
  const names = [j.name_zh, j.name_en, j.journal].filter((x): x is string => Boolean(x && x.trim()));
  return names.some((name) => {
    const key = normalizeJournalName(name).toLowerCase();
    return key === WEP_JOURNAL_NAME_ZH || key === WEP_JOURNAL_NAME_EN;
  });
}

export interface FindOrCreateJournalInput {
  name: string;
  name_en?: string | null;
  language?: 'zh' | 'en' | null;
  tier?: string | null;
}

export interface FindOrCreateJournalResult {
  journal: JournalRow;
  created: boolean;
}

/**
 * 匹配已有期刊；若不存在且刊名有效，则自动登记新期刊。
 * 占位名（未知 / unknown / N/A 等）返回 null，不入库。
 * 并发插入依赖 name_zh 唯一约束，冲突后回读已有记录，保证幂等。
 */
export async function findOrCreateJournal(
  db: D1Database,
  input: FindOrCreateJournalInput,
  actor: Actor,
): Promise<FindOrCreateJournalResult | null> {
  if (isPlaceholderJournalName(input.name)) return null;
  const displayName = normalizeJournalName(input.name);
  const existing = await findJournalByName(db, displayName);
  if (existing) return { journal: existing, created: false };

  const nameEnRaw = input.name_en ? normalizeJournalName(input.name_en) : '';
  const language = inferJournalLanguage(displayName, input.language ?? null);
  const nameEn =
    nameEnRaw && !isPlaceholderJournalName(nameEnRaw)
      ? nameEnRaw
      : language === 'en'
        ? displayName
        : null;

  if (nameEn) {
    const byEn = await findJournalByName(db, nameEn);
    if (byEn) return { journal: byEn, created: false };
  }

  try {
    const id = await createJournal(
      db,
      {
        name_zh: displayName,
        name_en: nameEn,
        language,
        tier: coerceJournalTier(input.tier),
      },
      actor,
    );
    const journal = await getJournal(db, id);
    if (!journal) throw new Error(`期刊写入后未能读取：${id}`);
    return { journal, created: true };
  } catch (err) {
    if (!isUniqueConstraintError(err)) throw err;
    const raced = (await findJournalByName(db, displayName)) ?? (nameEn ? await findJournalByName(db, nameEn) : null);
    if (raced) return { journal: raced, created: false };
    throw err;
  }
}

export interface ResolveJournalInput {
  journal_id?: string | null;
  name?: string | null;
  name_en?: string | null;
  language?: 'zh' | 'en' | null;
  tier?: string | null;
}

export interface ResolveJournalResult {
  journal: JournalRow | null;
  created: boolean;
}

/** 优先采用有效且与刊名一致的 journal_id，否则按刊名匹配或自动登记。供 DeepSeek 题录/分拣与论文写入共用。 */
export async function resolveJournal(
  db: D1Database,
  input: ResolveJournalInput,
  actor: Actor,
): Promise<ResolveJournalResult> {
  const cleanName = input.name && !isPlaceholderJournalName(input.name) ? normalizeJournalName(input.name) : '';
  const cleanNameEn = input.name_en && !isPlaceholderJournalName(input.name_en) ? normalizeJournalName(input.name_en) : '';
  if (input.journal_id) {
    const byId = await getJournal(db, input.journal_id);
    if (byId) {
      const keys = journalMatchKeys(byId);
      const hintLower = cleanName.toLowerCase();
      const hintEnLower = cleanNameEn.toLowerCase();
      const consistent =
        (!hintLower && !hintEnLower) ||
        (hintLower ? keys.some((k) => hintLower === k || hintLower.includes(k)) : false) ||
        (hintEnLower ? keys.some((k) => hintEnLower === k || hintEnLower.includes(k)) : false);
      if (consistent) return { journal: byId, created: false };
    }
  }
  const name = cleanName || cleanNameEn || input.name?.trim() || input.name_en?.trim() || '';
  if (!name) return { journal: null, created: false };
  const result = await findOrCreateJournal(
    db,
    { name, name_en: input.name_en, language: input.language, tier: input.tier },
    actor,
  );
  return result ?? { journal: null, created: false };
}

type JournalPayload = z.infer<typeof journalPayloadSchema>;

export async function createJournal(db: D1Database, p: JournalPayload, actor: Actor): Promise<string> {
  const id = newId('jn');
  const now = nowIso();
  await db.batch([
    db
      .prepare(
        `INSERT INTO journals (id, name_zh, name_en, language, tier, tier_list_version, journal_group, sponsor,
                               citation_style, submission_notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        p.name_zh,
        p.name_en ?? null,
        p.language,
        p.tier,
        p.tier_list_version ?? null,
        p.journal_group ?? null,
        p.sponsor ?? null,
        p.citation_style ?? null,
        p.submission_notes ?? null,
        now,
        now,
      ),
    activityStmt(db, actor, { action: 'create', entity_type: 'journal', entity_id: id, summary: p.name_zh }),
  ]);
  return id;
}

const JOURNAL_FIELDS = [
  'name_zh',
  'name_en',
  'language',
  'tier',
  'tier_list_version',
  'journal_group',
  'sponsor',
  'citation_style',
  'submission_notes',
] as const;

export async function updateJournal(db: D1Database, id: string, patch: Partial<JournalPayload>, actor: Actor): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  for (const f of JOURNAL_FIELDS) {
    if (patch[f] !== undefined) {
      sets.push(`${f} = ?`);
      params.push(patch[f]);
    }
  }
  if (!sets.length) return;
  sets.push('updated_at = ?');
  params.push(nowIso());
  await db.batch([
    db.prepare(`UPDATE journals SET ${sets.join(', ')} WHERE id = ?`).bind(...params, id),
    activityStmt(db, actor, { action: 'update', entity_type: 'journal', entity_id: id, diff: patch }),
  ]);
}

// ---------------------------------------------------------------------------
// P3：多版本期刊风格档案（journal_profiles）与实时语料统计
// ---------------------------------------------------------------------------

export interface JournalProfileRow {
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
  review_status: ReviewStatus;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
}

type RawJournalProfile = Omit<JournalProfileRow, 'based_on_paper_ids' | 'is_current'> & {
  based_on_paper_ids: string;
  is_current: number;
};

const toJournalProfile = (r: RawJournalProfile): JournalProfileRow => ({
  ...r,
  is_current: Boolean(r.is_current),
  based_on_paper_ids: parseJson<string[]>(r.based_on_paper_ids, []),
});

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

export async function getJournalCorpusStats(db: D1Database, journalId: string): Promise<JournalCorpusStats> {
  const [countsRes, secRes, moveRes, tagRes, papersRes] = await db.batch([
    db
      .prepare(
        `SELECT
           (SELECT count(*) FROM papers WHERE journal_id = ?1) AS paper_count,
           (SELECT count(*) FROM papers WHERE journal_id = ?1 AND status = 'reviewed') AS reviewed_paper_count,
           (SELECT count(*) FROM papers WHERE journal_id = ?1 AND status IN ('theory_done', 'style_done', 'reviewed')) AS deep_read_paper_count,
           (SELECT round(avg(page_count), 1) FROM papers WHERE journal_id = ?1 AND page_count > 0) AS avg_page_count,
           (SELECT count(*) FROM theory_models tm JOIN papers p ON p.id = tm.paper_id WHERE p.journal_id = ?1 AND tm.review_status != 'rejected') AS theory_model_count,
           (SELECT count(*) FROM style_cards WHERE journal_id = ?1 AND review_status != 'rejected') AS style_card_count,
           (SELECT count(*) FROM style_cards WHERE journal_id = ?1 AND review_status = 'approved') AS approved_card_count`,
      )
      .bind(journalId),
    db
      .prepare(
        `SELECT section_type, count(*) AS count
         FROM style_cards WHERE journal_id = ? AND review_status != 'rejected'
         GROUP BY section_type ORDER BY count DESC`,
      )
      .bind(journalId),
    db
      .prepare(
        `SELECT coalesce(t.name, '未分类动作') AS move_name, count(*) AS count
         FROM style_cards sc LEFT JOIN taxonomy_terms t ON t.id = sc.move_term_id
         WHERE sc.journal_id = ? AND sc.review_status != 'rejected'
         GROUP BY move_name ORDER BY count DESC LIMIT 12`,
      )
      .bind(journalId),
    db
      .prepare(
        `SELECT t.facet, t.name, count(*) AS count
         FROM paper_tags pt
         JOIN papers p ON p.id = pt.paper_id
         JOIN taxonomy_terms t ON t.id = pt.term_id
         WHERE p.journal_id = ? AND pt.review_status != 'rejected' AND t.facet IN ('paradigm', 'methodology')
         GROUP BY t.id ORDER BY count DESC`,
      )
      .bind(journalId),
    db
      .prepare(
        `SELECT id, title, pub_year, issue, page_count, status
         FROM papers WHERE journal_id = ? ORDER BY coalesce(pub_year, 0) DESC, created_at DESC LIMIT 50`,
      )
      .bind(journalId),
  ]);

  const c = (countsRes?.results?.[0] ?? {}) as {
    paper_count?: number;
    reviewed_paper_count?: number;
    deep_read_paper_count?: number;
    avg_page_count?: number | null;
    theory_model_count?: number;
    style_card_count?: number;
    approved_card_count?: number;
  };
  const totalCards = c.style_card_count ?? 0;
  const movesRaw = (moveRes?.results ?? []) as { move_name: string; count: number }[];
  const tagsRaw = (tagRes?.results ?? []) as { facet: string; name: string; count: number }[];

  return {
    paper_count: c.paper_count ?? 0,
    reviewed_paper_count: c.reviewed_paper_count ?? 0,
    deep_read_paper_count: c.deep_read_paper_count ?? 0,
    avg_page_count: c.avg_page_count ?? null,
    theory_model_count: c.theory_model_count ?? 0,
    style_card_count: totalCards,
    approved_card_count: c.approved_card_count ?? 0,
    section_distribution: (secRes?.results ?? []) as { section_type: string; count: number }[],
    top_rhetorical_moves: movesRaw.map((m) => ({
      move_name: m.move_name,
      count: m.count,
      share_pct: totalCards > 0 ? Math.round((m.count / totalCards) * 1000) / 10 : 0,
    })),
    top_paradigms: tagsRaw.filter((t) => t.facet === 'paradigm').map(({ name, count }) => ({ name, count })),
    top_methodologies: tagsRaw.filter((t) => t.facet === 'methodology').map(({ name, count }) => ({ name, count })),
    papers: (papersRes?.results ?? []) as JournalCorpusStats['papers'],
  };
}

export async function getJournalProfileById(db: D1Database, id: string): Promise<JournalProfileRow | null> {
  const r = await db.prepare('SELECT * FROM journal_profiles WHERE id = ?').bind(id).first<RawJournalProfile>();
  return r ? toJournalProfile(r) : null;
}

export async function listJournalProfiles(db: D1Database, journalId: string): Promise<JournalProfileRow[]> {
  const { results } = await db
    .prepare('SELECT * FROM journal_profiles WHERE journal_id = ? ORDER BY version DESC')
    .bind(journalId)
    .all<RawJournalProfile>();
  return results.map(toJournalProfile);
}

export async function getJournalProfileBundle(
  db: D1Database,
  journalId: string,
  opts: { version?: number; include_stats?: boolean } = {},
): Promise<{
  journal: JournalRow;
  current_profile: JournalProfileRow | null;
  pending_draft: JournalProfileRow | null;
  requested_profile: JournalProfileRow | null;
  versions: JournalProfileRow[];
  citation_patterns: CitationPatternRow[];
  corpus_stats?: JournalCorpusStats;
  empirical_citations?: EmpiricalCitationProfile;
} | null> {
  const journal = await getJournal(db, journalId);
  if (!journal) return null;
  const [versions, citationPatterns] = await Promise.all([
    listJournalProfiles(db, journalId),
    listCitationPatterns(db, { journal_id: journalId }),
  ]);
  const current = versions.find((v) => v.is_current) ?? versions.find((v) => v.review_status === 'approved') ?? versions[0] ?? null;
  const pendingDraft = versions.find((v) => v.review_status === 'draft' && v.id !== current?.id) ?? null;
  const requested = opts.version !== undefined ? (versions.find((v) => v.version === opts.version) ?? null) : current;
  const [stats, empiricalCitations] =
    opts.include_stats !== false
      ? await Promise.all([getJournalCorpusStats(db, journalId), analyzeEmpiricalCitations(db, { journal_id: journalId })])
      : [undefined, undefined];
  return {
    journal,
    current_profile: current,
    pending_draft: pendingDraft,
    requested_profile: requested,
    versions,
    citation_patterns: citationPatterns,
    ...(stats ? { corpus_stats: stats } : {}),
    ...(empiricalCitations ? { empirical_citations: empiricalCitations } : {}),
  };
}

/**
 * 新增期刊风格档案版本：
 * - 用户直接写入时：review_status = 'approved' 并直接切换为 is_current = 1；
 * - AI 写入时：review_status = 'draft'；若该刊已有 approved 的当前版本，则保持已认可版本为 is_current = 1，
 *   新草稿作为待审新版本（避免 AI 草稿静默覆盖用户已定稿的期刊档案）；若尚无 approved 版本，则新草稿设为 is_current = 1。
 */
export async function createJournalProfileVersion(
  db: D1Database,
  journalId: string,
  input: JournalProfilePayload,
  actor: Actor,
): Promise<JournalProfileRow> {
  const journal = await getJournal(db, journalId);
  if (!journal) throw new DomainValidationError('journal_not_found', `未找到期刊 ${journalId}。`);

  const paperIds = [...new Set((input.based_on_paper_ids ?? []).map((s) => s.trim()).filter(Boolean))];
  if (paperIds.length > 0) {
    const placeholders = paperIds.map(() => '?').join(',');
    const { results: found } = await db
      .prepare(`SELECT id FROM papers WHERE id IN (${placeholders})`)
      .bind(...paperIds)
      .all<{ id: string }>();
    const foundSet = new Set((found ?? []).map((r) => r.id));
    const missing = paperIds.filter((pid) => !foundSet.has(pid));
    if (missing.length > 0) {
      throw new DomainValidationError('paper_not_found', `based_on_paper_ids 中存在未知论文 ID：${missing.join('、')}。`);
    }
  } else {
    // 未传时自动采集该刊当前库内所有论文 ID 作为依据快照
    const { results: jPapers } = await db
      .prepare('SELECT id FROM papers WHERE journal_id = ? ORDER BY created_at ASC')
      .bind(journalId)
      .all<{ id: string }>();
    for (const r of jPapers ?? []) paperIds.push(r.id);
  }

  const meta = await db
    .prepare(
      `SELECT
         coalesce(max(version), 0) AS max_ver,
         sum(CASE WHEN is_current = 1 AND review_status = 'approved' THEN 1 ELSE 0 END) AS has_approved_current
       FROM journal_profiles WHERE journal_id = ?`,
    )
    .bind(journalId)
    .first<{ max_ver: number; has_approved_current: number | null }>();

  const nextVersion = (meta?.max_ver ?? 0) + 1;
  const review: ReviewStatus = actor.actor === 'user' ? 'approved' : 'draft';
  const makeCurrent = actor.actor === 'user' || !(meta?.has_approved_current && meta.has_approved_current > 0);
  const id = newId('jp');
  const now = nowIso();

  const stmts: D1PreparedStatement[] = [];
  if (makeCurrent) {
    stmts.push(db.prepare('UPDATE journal_profiles SET is_current = 0 WHERE journal_id = ? AND is_current = 1').bind(journalId));
  }
  stmts.push(
    db
      .prepare(
        `INSERT INTO journal_profiles (
           id, journal_id, version, is_current, based_on_paper_ids,
           structure_patterns, preferred_moves, stylistic_traits, taboos, citation_format, summary,
           created_by, client, model, review_status, created_at, updated_at, reviewed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        journalId,
        nextVersion,
        makeCurrent ? 1 : 0,
        JSON.stringify(paperIds),
        input.structure_patterns ?? null,
        input.preferred_moves ?? null,
        input.stylistic_traits ?? null,
        input.taboos ?? null,
        input.citation_format ?? null,
        input.summary,
        actor.actor,
        actor.client,
        actor.model ?? null,
        review,
        now,
        now,
        review === 'approved' ? now : null,
      ),
    activityStmt(db, actor, {
      action: 'create_profile',
      entity_type: 'journal_profile',
      entity_id: id,
      summary: `${journal.name_zh} v${nextVersion}（${review}）`,
      diff: { version: nextVersion, based_on_count: paperIds.length },
    }),
  );

  await db.batch(stmts);
  return (await getJournalProfileById(db, id))!;
}

export async function updateJournalProfileById(
  db: D1Database,
  id: string,
  patch: Partial<JournalProfilePayload>,
  actor: Actor,
): Promise<JournalProfileRow | null> {
  const existing = await getJournalProfileById(db, id);
  if (!existing) return null;
  const now = nowIso();
  const merged = {
    based_on_paper_ids: patch.based_on_paper_ids ?? existing.based_on_paper_ids,
    summary: patch.summary ?? existing.summary ?? '',
    structure_patterns: patch.structure_patterns !== undefined ? patch.structure_patterns : existing.structure_patterns,
    preferred_moves: patch.preferred_moves !== undefined ? patch.preferred_moves : existing.preferred_moves,
    stylistic_traits: patch.stylistic_traits !== undefined ? patch.stylistic_traits : existing.stylistic_traits,
    taboos: patch.taboos !== undefined ? patch.taboos : existing.taboos,
    citation_format: patch.citation_format !== undefined ? patch.citation_format : existing.citation_format,
  };
  await db.batch([
    db
      .prepare(
        `UPDATE journal_profiles
         SET based_on_paper_ids = ?, structure_patterns = ?, preferred_moves = ?, stylistic_traits = ?,
             taboos = ?, citation_format = ?, summary = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        JSON.stringify(merged.based_on_paper_ids),
        merged.structure_patterns ?? null,
        merged.preferred_moves ?? null,
        merged.stylistic_traits ?? null,
        merged.taboos ?? null,
        merged.citation_format ?? null,
        merged.summary,
        now,
        id,
      ),
    activityStmt(db, actor, {
      action: 'update',
      entity_type: 'journal_profile',
      entity_id: id,
      summary: `v${existing.version}`,
      diff: patch,
    }),
  ]);
  return getJournalProfileById(db, id);
}

/** 审核或切换期刊档案当前生效版本。当状态设为 approved 时自动切换为该刊当前生效版本（is_current = 1）。 */
export async function reviewJournalProfile(
  db: D1Database,
  id: string,
  status: ReviewStatus,
  actor: Actor,
  opts: { set_current?: boolean } = {},
): Promise<JournalProfileRow | null> {
  const existing = await getJournalProfileById(db, id);
  if (!existing) return null;
  const now = nowIso();
  const makeCurrent = opts.set_current ?? status === 'approved';
  const stmts: D1PreparedStatement[] = [];
  if (makeCurrent) {
    stmts.push(
      db.prepare('UPDATE journal_profiles SET is_current = 0 WHERE journal_id = ? AND is_current = 1').bind(existing.journal_id),
    );
  }
  stmts.push(
    db
      .prepare(
        `UPDATE journal_profiles
         SET review_status = ?, reviewed_at = ?, updated_at = ?, is_current = CASE WHEN ? = 1 THEN 1 ELSE is_current END
         WHERE id = ?`,
      )
      .bind(status, now, now, makeCurrent ? 1 : 0, id),
    activityStmt(db, actor, {
      action: status === 'approved' ? 'approve' : status === 'rejected' ? 'reject' : 'update',
      entity_type: 'journal_profile',
      entity_id: id,
      summary: `v${existing.version}${makeCurrent ? '（设为当前版本）' : ''}`,
    }),
  );
  await db.batch(stmts);
  return getJournalProfileById(db, id);
}
