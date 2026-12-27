import type { Actor } from '../env';
import { clip, d1LikePattern, newId, nowIso, parseJson } from '../lib/util';
import type {
  CitationPatternPatch,
  CitationPatternPayload,
  ProjectExternalSourceInput,
  TrustedSourcePatch,
  TrustedSourcePayload,
} from '../schemas';
import {
  CITATION_ORIGIN_TYPE_LABELS,
  CITED_CHANNEL_TYPE_LABELS,
  EXTERNAL_ACCESS_STATUS_LABELS,
  PAYWALL_TYPE_LABELS,
  TRUSTED_SOURCE_CATEGORY_LABELS,
  TRUSTED_SOURCE_TIER_LABELS,
  type CitationOriginType,
  type CitedChannelType,
  type ExternalAccessStatus,
  type PaywallType,
  type ReviewStatus,
  type TrustedSourceCategory,
  type TrustedSourceTier,
} from '../shared/constants';
import { activityStmt } from './activity';
import { DomainValidationError } from './theory';

// ---------------------------------------------------------------------------
// 1. 域名规范化、AI 搜索追踪链接识别与三级权威信源白名单
// ---------------------------------------------------------------------------

export interface TrustedSourceRow {
  id: string;
  name: string;
  domain_pattern: string;
  tier: TrustedSourceTier;
  tier_label: string;
  source_category: TrustedSourceCategory;
  category_label: string;
  region: string | null;
  paywall_type: PaywallType;
  paywall_label: string;
  usage_rule: string | null;
  citation_example: string | null;
  enabled: boolean;
  created_by: string;
  client: string | null;
  created_at: string;
  updated_at: string;
}

type RawTrustedSource = Omit<TrustedSourceRow, 'tier_label' | 'category_label' | 'paywall_label' | 'enabled'> & {
  enabled: number;
};

const toTrustedSource = (r: RawTrustedSource): TrustedSourceRow => ({
  ...r,
  tier_label: TRUSTED_SOURCE_TIER_LABELS[r.tier] ?? r.tier,
  category_label: TRUSTED_SOURCE_CATEGORY_LABELS[r.source_category] ?? r.source_category,
  paywall_label: PAYWALL_TYPE_LABELS[r.paywall_type] ?? r.paywall_type,
  enabled: Boolean(r.enabled),
});

/** 规范化域名匹配规则（剥离协议、www.、路径与端口，统一小写）。 */
export function normalizeDomainPattern(raw: string): string {
  let s = raw.trim().toLowerCase();
  if (!s) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) {
    try {
      s = new URL(s).hostname.toLowerCase();
    } catch {
      s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    }
  }
  s = s.split('/')[0]!.split('?')[0]!.split('#')[0]!.split(':')[0]!;
  s = s.replace(/^\*\./, '').replace(/^www\./, '').replace(/\.+$/, '');
  return s.trim();
}

export function extractHostFromUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || !rawUrl.trim()) return null;
  const trimmed = rawUrl.trim();
  try {
    const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
    if (hasScheme && !/^https?:\/\//i.test(trimmed)) return null;
    const u = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname.toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
  } catch {
    const m = trimmed.match(/(?:https?:\/\/)?([a-z0-9.-]+\.[a-z]{2,})\.?((?:[/:?#]|$).*)/i);
    return m?.[1] ? m[1].toLowerCase().replace(/^www\./, '').replace(/\.+$/, '') : null;
  }
}

const HTTP_URL_RE = /https?:\/\/[^\s<>"'）\]}>"”'，。；]+/gi;
const BARE_HOST_RE = /(?:^|[\s（《「『"'，。；、:：])((?:[a-z0-9-]+\.)+[a-z]{2,}\.?)([/:?#][^\s<>"'）\]}>"”'，。；]*)?/gi;
const KNOWN_BARE_TLD_RE =
  /^(?:com|org|net|gov|edu|mil|int|io|co|ai|uk|cn|de|fr|jp|ru|eu|au|ca|ch|nl|se|no|fi|dk|it|es|kr|in|br|sg|hk|tw|us|me|tv|cc|info|biz|news|space|aero|xyz|top|site|online|tech|club|press|media|report|law|global|world|museum|coop|pro|app|dev|page|cloud)$/i;
const CITATION_ABBREV_RE = /^(?:op\.cit|loc\.cit|et\.al|ib\.id|cf\.ibid)$/i;

function isLikelyBareDomain(host: string, pathSuffix: string): boolean {
  const cleanHost = host.replace(/\.+$/, '');
  if (!cleanHost || CITATION_ABBREV_RE.test(cleanHost)) return false;
  const labels = cleanHost.split('.');
  const tld = labels[labels.length - 1] ?? '';
  if (!KNOWN_BARE_TLD_RE.test(tld)) return false;
  const hasExplicitPath = pathSuffix.startsWith('/') || pathSuffix.startsWith('?');
  if (!hasExplicitPath && tld !== tld.toLowerCase()) return false;
  return true;
}

/** 从文本或题录串中提取 HTTP(S) URL，并回收无协议裸域名（如 spacexstock.com/foo），同时过滤 Op.cit./Art.II 等学术缩写误匹配。 */
export function extractUrlsFromText(text: string | null | undefined): string[] {
  if (!text) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const cleaned = raw.replace(/[.,;:]+$/, '');
    const key = cleaned.toLowerCase();
    if (!cleaned || seen.has(key)) return;
    seen.add(key);
    found.push(cleaned);
  };
  for (const m of text.matchAll(HTTP_URL_RE)) push(m[0]!);
  for (const m of text.matchAll(BARE_HOST_RE)) {
    const host = m[1]!;
    const suffix = m[2] ?? '';
    if (/^https?:\/\//i.test(host)) continue;
    if (!isLikelyBareDomain(host, suffix)) continue;
    const already = found.some((u) => extractHostFromUrl(u) === host.toLowerCase().replace(/\.+$/, '').replace(/^www\./, ''));
    if (already) continue;
    const token = `${host.replace(/\.+$/, '')}${suffix}`;
    push(`https://${token}`);
  }
  return found;
}

const AI_TRACKING_VALUE_RE = /^(?:chatgpt(?:\.com)?|openai|perplexity|claude|kimi|gemini|copilot|yuanbao|doubao)$/i;
const AI_TRACKING_KEY_RE = /^(?:utm_source|utm_medium|utm_campaign|utm_content|utm_term|ref|source|referrer)$/i;

function decodeRepeated(raw: string): string {
  let cur = raw;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(cur.replace(/\+/g, '%20'));
      if (next === cur) break;
      cur = next;
    } catch {
      break;
    }
  }
  return cur;
}

function trackingHitInSearch(search: string): boolean {
  const q = search.startsWith('?') || search.startsWith('#') ? search.slice(1) : search;
  const params = new URLSearchParams(q.startsWith('?') ? q.slice(1) : q);
  for (const [k, v] of params.entries()) {
    if (AI_TRACKING_KEY_RE.test(k) && AI_TRACKING_VALUE_RE.test(v.trim())) return true;
  }
  return /(?:^|[?&#])(?:utm_source|utm_medium|utm_campaign|utm_content|utm_term|ref|source|referrer)=(?:chatgpt(?:\.com)?|openai|perplexity|claude|kimi|gemini|copilot|yuanbao|doubao)\b/i.test(
    search,
  );
}

export function hasAiSearchTrackingParam(urlOrText: string | null | undefined): boolean {
  if (!urlOrText) return false;
  const decoded = decodeRepeated(urlOrText);
  if (trackingHitInSearch(decoded)) return true;
  try {
    const u = new URL(/^https?:\/\//i.test(decoded) ? decoded : `https://${decoded}`);
    if (trackingHitInSearch(u.search) || trackingHitInSearch(u.hash)) return true;
  } catch {
    // fall through to decoded string scan
  }
  return /(?:^|[?&#])(?:utm_source|utm_medium|utm_campaign|utm_content|utm_term|ref|source|referrer)=(?:chatgpt(?:\.com)?|openai|perplexity|claude|kimi|gemini|copilot|yuanbao|doubao)\b/i.test(
    decoded,
  );
}

export function assertHttpCitationUrl(raw: string): void {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new DomainValidationError('invalid_url', `链接格式不合法：“${raw}”。仅接受 http/https URL。`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DomainValidationError('invalid_url', `禁止使用非 http(s) 链接：“${raw}”。`);
  }
}

/** 按最长后缀优先匹配受控信源（例如 baike.baidu.com 优先于 baidu.com；docs.fcc.gov 命中 fcc.gov）。禁引规则即使停用仍生效。 */
export function matchTrustedSourceForHost(
  host: string | null,
  sources: TrustedSourceRow[],
): TrustedSourceRow | null {
  if (!host) return null;
  const h = host.toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
  const ranked = [...sources].sort((a, b) => b.domain_pattern.length - a.domain_pattern.length);
  for (const s of ranked) {
    if (s.tier !== 'blocked' && !s.enabled) continue;
    const pat = s.domain_pattern.toLowerCase().replace(/\.+$/, '');
    if (h === pat || h.endsWith(`.${pat}`)) return s;
  }
  return null;
}

export interface UrlEvaluation {
  url: string;
  host: string | null;
  has_ai_tracking: boolean;
  matched_source: TrustedSourceRow | null;
  effective_tier: TrustedSourceTier | 'unlisted';
}

export function evaluateUrlAgainstWhitelist(url: string, sources: TrustedSourceRow[]): UrlEvaluation {
  const host = extractHostFromUrl(url);
  const matched = matchTrustedSourceForHost(host, sources);
  return {
    url,
    host,
    has_ai_tracking: hasAiSearchTrackingParam(url),
    matched_source: matched,
    effective_tier: matched ? matched.tier : 'unlisted',
  };
}

/** 执法路径加载全部规则：停用的 blocked 条目仍参与禁引匹配。 */
export async function listTrustedSourcesForEnforcement(db: D1Database): Promise<TrustedSourceRow[]> {
  return listTrustedSources(db, { enabled_only: false });
}

export async function listTrustedSources(
  db: D1Database,
  opts: { tier?: string; category?: string; paywall_type?: string; enabled_only?: boolean; q?: string } = {},
): Promise<TrustedSourceRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.tier) (where.push('tier = ?'), params.push(opts.tier));
  if (opts.category) (where.push('source_category = ?'), params.push(opts.category));
  if (opts.paywall_type) (where.push('paywall_type = ?'), params.push(opts.paywall_type));
  if (opts.enabled_only) where.push('enabled = 1');
  if (opts.q?.trim()) {
    const like = d1LikePattern(opts.q);
    where.push('(name LIKE ? OR domain_pattern LIKE ? OR coalesce(region, \'\') LIKE ? OR coalesce(usage_rule, \'\') LIKE ?)');
    params.push(like, like, like, like);
  }
  const { results } = await db
    .prepare(
      `SELECT * FROM trusted_sources ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY CASE tier
         WHEN 'tier1_official' THEN 0
         WHEN 'tier2_scholarly_thinktank' THEN 1
         WHEN 'tier3_media' THEN 2
         WHEN 'blocked' THEN 3
         ELSE 4 END, domain_pattern ASC`,
    )
    .bind(...params)
    .all<RawTrustedSource>();
  return (results ?? []).map(toTrustedSource);
}

export async function getTrustedSource(db: D1Database, id: string): Promise<TrustedSourceRow | null> {
  const r = await db.prepare('SELECT * FROM trusted_sources WHERE id = ?').bind(id).first<RawTrustedSource>();
  return r ? toTrustedSource(r) : null;
}

export async function createTrustedSource(
  db: D1Database,
  input: TrustedSourcePayload,
  actor: Actor,
): Promise<TrustedSourceRow> {
  const domain = normalizeDomainPattern(input.domain_pattern);
  if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
    throw new DomainValidationError('invalid_domain', `域名格式不合法：“${input.domain_pattern}”（示例：csis.org、fcc.gov）。`);
  }
  const dup = await db.prepare('SELECT id FROM trusted_sources WHERE domain_pattern = ?').bind(domain).first<{ id: string }>();
  if (dup) {
    throw new DomainValidationError('duplicate_domain', `域名“${domain}”已在信源白名单/黑名单中登记（${dup.id}），请直接编辑该条目。`);
  }
  if (actor.actor === 'ai' && input.tier !== 'blocked') {
    const parentHit = matchTrustedSourceForHost(domain, await listTrustedSourcesForEnforcement(db));
    if (parentHit?.tier === 'blocked') {
      throw new DomainValidationError(
        'blocked_parent_domain',
        `子域名“${domain}”归属于既有禁引黑名单域名“${parentHit.domain_pattern}”（${parentHit.name}），AI 不得通过注册子域名绕过黑名单；如需例外，请由 Jasmine 在后台操作。`,
      );
    }
  }
  const id = newId('ts');
  const now = nowIso();
  await db.batch([
    db
      .prepare(
        `INSERT INTO trusted_sources (
           id, name, domain_pattern, tier, source_category, region, paywall_type,
           usage_rule, citation_example, enabled, created_by, client, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        input.name.trim(),
        domain,
        input.tier,
        input.source_category,
        input.region ?? null,
        input.paywall_type ?? 'free',
        input.usage_rule ?? null,
        input.citation_example ?? null,
        input.enabled === false ? 0 : 1,
        actor.actor,
        actor.client,
        now,
        now,
      ),
    activityStmt(db, actor, {
      action: 'create',
      entity_type: 'trusted_source',
      entity_id: id,
      summary: `${input.name.trim()} (${domain} · ${input.tier})`,
    }),
  ]);
  return (await getTrustedSource(db, id))!;
}

export async function updateTrustedSource(
  db: D1Database,
  id: string,
  patch: TrustedSourcePatch,
  actor: Actor,
): Promise<TrustedSourceRow | null> {
  const existing = await getTrustedSource(db, id);
  if (!existing) return null;
  if (actor.actor === 'ai') {
    throw new DomainValidationError(
      'ai_cannot_update_trusted_source',
      `既有信源规则“${existing.domain_pattern}”仅允许 Jasmine 在后台更新或调级；AI 只能新增尚未登记的域名，不得覆盖、降级或停用已有白名单/黑名单。`,
    );
  }
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.name !== undefined) (sets.push('name = ?'), params.push(patch.name.trim()));
  if (patch.domain_pattern !== undefined) {
    const domain = normalizeDomainPattern(patch.domain_pattern);
    if (!domain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) {
      throw new DomainValidationError('invalid_domain', `域名格式不合法：“${patch.domain_pattern}”。`);
    }
    const dup = await db
      .prepare('SELECT id FROM trusted_sources WHERE domain_pattern = ? AND id != ?')
      .bind(domain, id)
      .first<{ id: string }>();
    if (dup) throw new DomainValidationError('duplicate_domain', `域名“${domain}”已被条目 ${dup.id} 占用。`);
    sets.push('domain_pattern = ?');
    params.push(domain);
  }
  if (patch.tier !== undefined) (sets.push('tier = ?'), params.push(patch.tier));
  if (patch.source_category !== undefined) (sets.push('source_category = ?'), params.push(patch.source_category));
  if (patch.region !== undefined) (sets.push('region = ?'), params.push(patch.region));
  if (patch.paywall_type !== undefined) (sets.push('paywall_type = ?'), params.push(patch.paywall_type));
  if (patch.usage_rule !== undefined) (sets.push('usage_rule = ?'), params.push(patch.usage_rule));
  if (patch.citation_example !== undefined) (sets.push('citation_example = ?'), params.push(patch.citation_example));
  if (patch.enabled !== undefined) (sets.push('enabled = ?'), params.push(patch.enabled ? 1 : 0));
  if (!sets.length) return existing;
  sets.push('updated_at = ?');
  params.push(nowIso());
  await db.batch([
    db.prepare(`UPDATE trusted_sources SET ${sets.join(', ')} WHERE id = ?`).bind(...params, id),
    activityStmt(db, actor, { action: 'update', entity_type: 'trusted_source', entity_id: id, diff: patch }),
  ]);
  return getTrustedSource(db, id);
}

export async function deleteTrustedSource(db: D1Database, id: string, actor: Actor): Promise<boolean> {
  const existing = await getTrustedSource(db, id);
  if (!existing) return false;
  await db.batch([
    db.prepare('DELETE FROM trusted_sources WHERE id = ?').bind(id),
    activityStmt(db, actor, {
      action: 'delete',
      entity_type: 'trusted_source',
      entity_id: id,
      summary: `${existing.name} (${existing.domain_pattern})`,
    }),
  ]);
  return true;
}

// ---------------------------------------------------------------------------
// 2. 写作项目立项近 3–5 年外部权威扫描与付费墙边界台账
// ---------------------------------------------------------------------------

export interface UpstreamCitationItem {
  title: string;
  outlet_or_org?: string | null;
  channel_type?: CitedChannelType | null;
  url?: string | null;
  how_used?: string | null;
}

export interface ProjectExternalSourceRow {
  id: string;
  project_id: string;
  title: string;
  url: string | null;
  domain: string | null;
  trusted_source_id: string | null;
  trusted_source_name?: string | null;
  tier: TrustedSourceTier | 'unlisted';
  tier_label: string;
  source_category: string;
  authors_or_org: string | null;
  pub_year: number | null;
  pub_date: string | null;
  access_status: ExternalAccessStatus;
  access_status_label: string;
  paywall_notice: string | null;
  summary: string;
  key_claims_or_data: string | null;
  upstream_citations: UpstreamCitationItem[];
  attachment_id: string | null;
  promoted_evidence_code: string | null;
  created_by: string;
  client: string | null;
  model: string | null;
  session_id: string | null;
  created_at: string;
  updated_at: string;
}

type RawProjectExternalSource = Omit<
  ProjectExternalSourceRow,
  'tier_label' | 'access_status_label' | 'upstream_citations'
> & {
  upstream_citations_json: string;
};

const toProjectExternalSource = (r: RawProjectExternalSource): ProjectExternalSourceRow => {
  const { upstream_citations_json, ...rest } = r;
  const tierLabel =
    r.tier === 'unlisted'
      ? '未登记外部域名（待审核权威性）'
      : (TRUSTED_SOURCE_TIER_LABELS[r.tier] ?? r.tier);
  return {
    ...rest,
    tier_label: tierLabel,
    access_status_label: EXTERNAL_ACCESS_STATUS_LABELS[r.access_status] ?? r.access_status,
    upstream_citations: parseJson<UpstreamCitationItem[]>(upstream_citations_json, []),
  };
};

export async function listProjectExternalSources(
  db: D1Database,
  projectId: string,
): Promise<ProjectExternalSourceRow[]> {
  const { results } = await db
    .prepare(
      `SELECT pes.*, ts.name AS trusted_source_name
       FROM project_external_sources pes
       LEFT JOIN trusted_sources ts ON ts.id = pes.trusted_source_id
       WHERE pes.project_id = ?
       ORDER BY CASE pes.access_status WHEN 'fetched_fulltext' THEN 0 ELSE 1 END,
                CASE pes.tier WHEN 'tier1_official' THEN 0 WHEN 'tier2_scholarly_thinktank' THEN 1 WHEN 'tier3_media' THEN 2 ELSE 3 END,
                coalesce(pes.pub_year, 0) DESC, pes.created_at DESC`,
    )
    .bind(projectId)
    .all<RawProjectExternalSource>();
  return (results ?? []).map(toProjectExternalSource);
}

export async function summarizeProjectExternalScan(db: D1Database, projectId: string) {
  const items = await listProjectExternalSources(db, projectId);
  const fetched = items.filter((i) => i.access_status === 'fetched_fulltext');
  const paywalled = items.filter((i) => i.access_status !== 'fetched_fulltext');
  const byTier: Record<string, number> = {};
  for (const it of items) byTier[it.tier] = (byTier[it.tier] ?? 0) + 1;
  return {
    completed: items.length > 0,
    total: items.length,
    fetched_fulltext_count: fetched.length,
    paywall_needed_count: paywalled.length,
    by_tier: byTier,
    paywall_items: paywalled.map((p) => ({
      id: p.id,
      title: p.title,
      authors_or_org: p.authors_or_org,
      pub_year: p.pub_year,
      domain: p.domain,
      url: p.url,
      access_status: p.access_status,
      paywall_notice: p.paywall_notice,
    })),
    items,
  };
}

export async function saveProjectExternalScanBatch(
  db: D1Database,
  projectId: string,
  items: ProjectExternalSourceInput[],
  actor: Actor,
  opts: { session_id?: string | null; auto_learn_citations?: boolean } = {},
): Promise<{
  saved_count: number;
  paywall_count: number;
  learned_patterns_count: number;
  warnings: string[];
  items: ProjectExternalSourceRow[];
}> {
  const whitelist = await listTrustedSourcesForEnforcement(db);
  const existing = await listProjectExternalSources(db, projectId);
  const existingUrls = new Set(existing.map((e) => (e.url ? e.url.trim().toLowerCase() : '')).filter(Boolean));
  const existingTitles = new Set(existing.map((e) => e.title.trim().toLowerCase()));

  const now = nowIso();
  const stmts: D1PreparedStatement[] = [];
  const warnings: string[] = [];
  let savedCount = 0;
  let paywallCount = 0;
  let learnedPatternsCount = 0;

  for (const item of items) {
    const cleanUrl = item.url?.trim() || null;
    if (cleanUrl) assertHttpCitationUrl(cleanUrl);
    if (cleanUrl && hasAiSearchTrackingParam(cleanUrl)) {
      throw new DomainValidationError(
        'ai_tracking_url',
        `外部信源“${item.title}”的 URL 含有 AI 搜索追踪参数（${cleanUrl}）。请去除追踪参数并直接核验原始权威页面后再入账。`,
      );
    }
    const host = extractHostFromUrl(cleanUrl);
    const matched = matchTrustedSourceForHost(host, whitelist);
    if (matched?.tier === 'blocked') {
      throw new DomainValidationError(
        'blocked_source',
        `外部信源“${item.title}”命中禁引黑名单域名“${matched.domain_pattern}”（${matched.name}）。${matched.usage_rule ?? '严禁作为学术研究信源入账。'}`,
      );
    }

    if (cleanUrl && existingUrls.has(cleanUrl.toLowerCase())) continue;
    if (!cleanUrl && existingTitles.has(item.title.trim().toLowerCase())) continue;
    if (cleanUrl) existingUrls.add(cleanUrl.toLowerCase());
    existingTitles.add(item.title.trim().toLowerCase());

    const effectiveTier: TrustedSourceTier | 'unlisted' = matched ? matched.tier : (item.tier_hint ?? 'unlisted');
    if (!matched && host) {
      warnings.push(`域名“${host}”（《${clip(item.title, 40)}》）尚未登记在三级权威信源白名单中，已标记为 unlisted 供核查。`);
    }

    const accessStatus: ExternalAccessStatus =
      item.access_status ??
      (matched?.paywall_type === 'paywall' ? 'abstract_only_paywall' : 'fetched_fulltext');

    let paywallNotice = item.paywall_notice?.trim() || null;
    if (accessStatus !== 'fetched_fulltext' && !paywallNotice) {
      const srcLabel = matched?.name ?? host ?? '该来源';
      paywallNotice = `受限于 ${srcLabel} 付费墙边界（当前仅获取题录/摘要），若需核对正文页码并作为核心引证，请向用户索取全文 PDF 上传入库。`;
    }
    if (accessStatus !== 'fetched_fulltext') paywallCount++;

    const id = newId('pes');
    const category = item.source_category ?? matched?.source_category ?? 'think_tank';
    const upstream = item.upstream_citations ?? [];

    stmts.push(
      db
        .prepare(
          `INSERT INTO project_external_sources (
             id, project_id, title, url, domain, trusted_source_id, tier, source_category,
             authors_or_org, pub_year, pub_date, access_status, paywall_notice, summary,
             key_claims_or_data, upstream_citations_json, attachment_id, promoted_evidence_code,
             created_by, client, model, session_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          projectId,
          item.title.trim(),
          cleanUrl,
          host,
          matched?.id ?? null,
          effectiveTier,
          category,
          item.authors_or_org ?? matched?.name ?? null,
          item.pub_year ?? null,
          item.pub_date ?? null,
          accessStatus,
          paywallNotice,
          item.summary.trim(),
          item.key_claims_or_data ?? null,
          JSON.stringify(upstream),
          item.attachment_id ?? null,
          actor.actor,
          actor.client,
          actor.model ?? null,
          opts.session_id ?? null,
          now,
          now,
        ),
    );
    savedCount++;

    // 自动从外部权威报告/文章的上游引用中沉淀引源偏好
    if (opts.auto_learn_citations !== false && upstream.length > 0) {
      const learnedKeys = new Set<string>();
      const grouped = new Map<CitedChannelType, UpstreamCitationItem[]>();
      for (const u of upstream) {
        const ch: CitedChannelType = u.channel_type ?? 'government_policy';
        const arr = grouped.get(ch) ?? [];
        arr.push(u);
        grouped.set(ch, arr);
      }
      for (const [ch, list] of grouped.entries()) {
        const originName = `${item.authors_or_org ? `${item.authors_or_org}：` : ''}${clip(item.title, 60)}`;
        const learnKey = `${ch}::${originName}`;
        if (learnedKeys.has(learnKey)) continue;
        const dup = await db
          .prepare(
            `SELECT id FROM citation_source_patterns
             WHERE origin_type = 'external_report' AND cited_channel_type = ? AND external_origin_name = ?
             LIMIT 1`,
          )
          .bind(ch, originName)
          .first<{ id: string }>();
        if (dup) continue;
        learnedKeys.add(learnKey);
        const outlets = [...new Set(list.map((x) => x.outlet_or_org || extractHostFromUrl(x.url) || x.title).filter(Boolean))].slice(0, 8);
        const howUsed = list.map((x) => x.how_used).filter(Boolean).join('；') || `外部权威来源《${clip(item.title, 40)}》引用的核心上游一手源。`;
        const sample = list[0]?.url ? `${list[0].title} (${list[0].url})` : list[0]?.title ?? null;
        const cpId = newId('cp');
        stmts.push(
          db
            .prepare(
              `INSERT INTO citation_source_patterns (
                 id, origin_type, journal_id, paper_id, external_origin_name, cited_channel_type,
                 preferred_outlets, citation_role, how_cited_convention, sample_footnote,
                 frequency_pct, taboo_or_pitfall, created_by, client, model, review_status,
                 created_at, updated_at, reviewed_at
               ) VALUES (?, 'external_report', NULL, NULL, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, 'draft', ?, ?, NULL)`,
            )
            .bind(
              cpId,
              originName,
              ch,
              JSON.stringify(outlets),
              howUsed,
              `顺藤摸瓜溯源：${matched?.name ?? item.authors_or_org ?? '该权威报告'}在论证时直接援引上述原始渠道而非二手转述。`,
              sample,
              actor.actor,
              actor.client,
              actor.model ?? null,
              now,
              now,
            ),
        );
        learnedPatternsCount++;
      }
    }
  }

  if (stmts.length > 0) {
    stmts.push(
      activityStmt(db, actor, {
        action: 'external_scan',
        entity_type: 'writing_project',
        entity_id: projectId,
        summary: `登记外部权威检索 ${savedCount} 条（含付费墙边界提醒 ${paywallCount} 条，沉淀上游引源模式 ${learnedPatternsCount} 条）`,
      }),
    );
    const CHUNK = 30;
    for (let i = 0; i < stmts.length; i += CHUNK) {
      await db.batch(stmts.slice(i, i + CHUNK));
    }
  }

  return {
    saved_count: savedCount,
    paywall_count: paywallCount,
    learned_patterns_count: learnedPatternsCount,
    warnings,
    items: await listProjectExternalSources(db, projectId),
  };
}

export async function deleteProjectExternalSource(
  db: D1Database,
  projectId: string,
  id: string,
  actor: Actor,
): Promise<boolean> {
  const cur = await db
    .prepare('SELECT id, project_id, title FROM project_external_sources WHERE id = ? AND project_id = ?')
    .bind(id, projectId)
    .first<{ id: string; project_id: string; title: string }>();
  if (!cur) return false;
  await db.batch([
    db.prepare('DELETE FROM project_external_sources WHERE id = ? AND project_id = ?').bind(id, projectId),
    activityStmt(db, actor, {
      action: 'delete',
      entity_type: 'writing_project',
      entity_id: cur.project_id,
      summary: `移除外部检索项：${clip(cur.title, 60)}`,
    }),
  ]);
  return true;
}

// ---------------------------------------------------------------------------
// 3. 库内外注释引源构成实测挖掘与引源偏好沉淀库（citation_source_patterns）
// ---------------------------------------------------------------------------

export interface CitationPatternRow {
  id: string;
  origin_type: CitationOriginType;
  origin_type_label: string;
  journal_id: string | null;
  journal_name: string | null;
  paper_id: string | null;
  paper_title: string | null;
  external_origin_name: string | null;
  cited_channel_type: CitedChannelType;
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
  review_status: ReviewStatus;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
}

type RawCitationPattern = Omit<
  CitationPatternRow,
  'origin_type_label' | 'cited_channel_label' | 'preferred_outlets'
> & {
  preferred_outlets: string;
};

const toCitationPattern = (r: RawCitationPattern): CitationPatternRow => ({
  ...r,
  origin_type_label: CITATION_ORIGIN_TYPE_LABELS[r.origin_type] ?? r.origin_type,
  cited_channel_label: CITED_CHANNEL_TYPE_LABELS[r.cited_channel_type] ?? r.cited_channel_type,
  preferred_outlets: parseJson<string[]>(r.preferred_outlets, []),
});

const SELECT_CITATION_PATTERN = `
  SELECT cp.*, j.name_zh AS journal_name, p.title AS paper_title
  FROM citation_source_patterns cp
  LEFT JOIN journals j ON j.id = cp.journal_id
  LEFT JOIN papers p ON p.id = cp.paper_id
`;

export async function listCitationPatterns(
  db: D1Database,
  opts: {
    journal_id?: string;
    paper_id?: string;
    origin_type?: string;
    cited_channel_type?: string;
    review_status?: string;
    limit?: number;
  } = {},
): Promise<CitationPatternRow[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.journal_id) (where.push('cp.journal_id = ?'), params.push(opts.journal_id));
  if (opts.paper_id) (where.push('cp.paper_id = ?'), params.push(opts.paper_id));
  if (opts.origin_type) (where.push('cp.origin_type = ?'), params.push(opts.origin_type));
  if (opts.cited_channel_type) (where.push('cp.cited_channel_type = ?'), params.push(opts.cited_channel_type));
  if (opts.review_status) (where.push('cp.review_status = ?'), params.push(opts.review_status));
  const { results } = await db
    .prepare(
      `${SELECT_CITATION_PATTERN} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY CASE cp.origin_type WHEN 'journal_synthesis' THEN 0 WHEN 'library_paper' THEN 1 ELSE 2 END,
                coalesce(cp.frequency_pct, 0) DESC, cp.updated_at DESC
       LIMIT ?`,
    )
    .bind(...params, Math.min(opts.limit ?? 100, 300))
    .all<RawCitationPattern>();
  return (results ?? []).map(toCitationPattern);
}

export async function getCitationPattern(db: D1Database, id: string): Promise<CitationPatternRow | null> {
  const r = await db.prepare(`${SELECT_CITATION_PATTERN} WHERE cp.id = ?`).bind(id).first<RawCitationPattern>();
  return r ? toCitationPattern(r) : null;
}

export async function saveCitationPatternsBatch(
  db: D1Database,
  patterns: CitationPatternPayload[],
  actor: Actor,
): Promise<CitationPatternRow[]> {
  const now = nowIso();
  const review: ReviewStatus = actor.actor === 'user' ? 'approved' : 'draft';
  const ids: string[] = [];
  const stmts: D1PreparedStatement[] = [];
  for (const p of patterns) {
    const id = newId('cp');
    ids.push(id);
    stmts.push(
      db
        .prepare(
          `INSERT INTO citation_source_patterns (
             id, origin_type, journal_id, paper_id, external_origin_name, cited_channel_type,
             preferred_outlets, citation_role, how_cited_convention, sample_footnote,
             frequency_pct, taboo_or_pitfall, created_by, client, model, review_status,
             created_at, updated_at, reviewed_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          id,
          p.origin_type,
          p.journal_id ?? null,
          p.paper_id ?? null,
          p.external_origin_name ?? null,
          p.cited_channel_type,
          JSON.stringify(p.preferred_outlets ?? []),
          p.citation_role.trim(),
          p.how_cited_convention.trim(),
          p.sample_footnote ?? null,
          p.frequency_pct ?? null,
          p.taboo_or_pitfall ?? null,
          actor.actor,
          actor.client,
          actor.model ?? null,
          review,
          now,
          now,
          review === 'approved' ? now : null,
        ),
    );
  }
  if (stmts.length > 0) {
    stmts.push(
      activityStmt(db, actor, {
        action: 'save_citation_patterns',
        entity_type: 'citation_pattern',
        entity_id: ids[0] ?? null,
        summary: `沉淀 ${ids.length} 条引源偏好与引用方式规则`,
      }),
    );
    await db.batch(stmts);
  }
  const saved: CitationPatternRow[] = [];
  for (const id of ids) {
    const row = await getCitationPattern(db, id);
    if (row) saved.push(row);
  }
  return saved;
}

export async function updateCitationPattern(
  db: D1Database,
  id: string,
  patch: CitationPatternPatch,
  actor: Actor,
): Promise<CitationPatternRow | null> {
  const existing = await getCitationPattern(db, id);
  if (!existing) return null;
  const sets: string[] = [];
  const params: unknown[] = [];
  if (patch.cited_channel_type !== undefined) (sets.push('cited_channel_type = ?'), params.push(patch.cited_channel_type));
  if (patch.external_origin_name !== undefined) (sets.push('external_origin_name = ?'), params.push(patch.external_origin_name));
  if (patch.preferred_outlets !== undefined) (sets.push('preferred_outlets = ?'), params.push(JSON.stringify(patch.preferred_outlets)));
  if (patch.citation_role !== undefined) (sets.push('citation_role = ?'), params.push(patch.citation_role.trim()));
  if (patch.how_cited_convention !== undefined) (sets.push('how_cited_convention = ?'), params.push(patch.how_cited_convention.trim()));
  if (patch.sample_footnote !== undefined) (sets.push('sample_footnote = ?'), params.push(patch.sample_footnote));
  if (patch.frequency_pct !== undefined) (sets.push('frequency_pct = ?'), params.push(patch.frequency_pct));
  if (patch.taboo_or_pitfall !== undefined) (sets.push('taboo_or_pitfall = ?'), params.push(patch.taboo_or_pitfall));
  if (patch.review_status !== undefined) {
    sets.push('review_status = ?', 'reviewed_at = ?');
    params.push(patch.review_status, patch.review_status === 'approved' ? nowIso() : null);
  }
  if (!sets.length) return existing;
  sets.push('updated_at = ?');
  params.push(nowIso());
  await db.batch([
    db.prepare(`UPDATE citation_source_patterns SET ${sets.join(', ')} WHERE id = ?`).bind(...params, id),
    activityStmt(db, actor, { action: 'update', entity_type: 'citation_pattern', entity_id: id, diff: patch }),
  ]);
  return getCitationPattern(db, id);
}

export async function deleteCitationPattern(db: D1Database, id: string, actor: Actor): Promise<boolean> {
  const existing = await getCitationPattern(db, id);
  if (!existing) return false;
  await db.batch([
    db.prepare('DELETE FROM citation_source_patterns WHERE id = ?').bind(id),
    activityStmt(db, actor, { action: 'delete', entity_type: 'citation_pattern', entity_id: id }),
  ]);
  return true;
}

// ---------------------------------------------------------------------------
// 4. 基于库内真实页下注（footnote_text）的引源渠道确定性挖掘引擎
// ---------------------------------------------------------------------------

export interface EmpiricalFootnoteChannelStat {
  channel: CitedChannelType;
  label: string;
  count: number;
  share_pct: number;
  top_outlets: { name: string; count: number }[];
  sample_footnotes: string[];
}

export interface EmpiricalCitationProfile {
  paper_count: number;
  total_footnotes: number;
  repeat_shorthand_count: number;
  url_footnote_count: number;
  access_date_style: string | null;
  channel_breakdown: EmpiricalFootnoteChannelStat[];
  top_domains: { domain: string; tier: string; count: number }[];
  top_zh_journals: { name: string; count: number }[];
  top_en_outlets: { name: string; count: number }[];
  flagged_unreliable_urls: string[];
}

const FOOTNOTE_SPLIT_RE = /(?:^|\n)\s*(?:[①-⑳]|\[(\d{1,3})\]|［(\d{1,3})］|〔(\d{1,3})〕|(?:^|\n)\s*(\d{1,3})[.、\s])\s*/g;

const EN_OUTLET_PATTERNS: readonly [RegExp, string][] = [
  [/\bInternational\s+Security\b/i, 'International Security'],
  [/\bInternational\s+Organization\b/i, 'International Organization'],
  [/\bWorld\s+Politics\b/i, 'World Politics'],
  [/\bInternational\s+Studies\s+Quarterly\b/i, 'International Studies Quarterly'],
  [/\bForeign\s+Affairs\b/i, 'Foreign Affairs'],
  [/\bSecurity\s+Studies\b/i, 'Security Studies'],
  [/\bSpace\s+Policy\b/i, 'Space Policy'],
  [/\bAstropolitics\b/i, 'Astropolitics'],
  [/\bActa\s+Astronautica\b/i, 'Acta Astronautica'],
  [/\bEuropean\s+Journal\s+of\s+International\s+Relations\b/i, 'European Journal of International Relations'],
  [/\bReview\s+of\s+International\s+Political\s+Economy\b/i, 'Review of International Political Economy'],
  [/\bChinese\s+Journal\s+of\s+International\s+Politics\b/i, 'The Chinese Journal of International Politics'],
  [/\bWashington\s+Quarterly\b/i, 'The Washington Quarterly'],
  [/\bJournal\s+of\s+Conflict\s+Resolution\b/i, 'Journal of Conflict Resolution'],
  [/\bAmerican\s+Political\s+Science\s+Review\b/i, 'American Political Science Review'],
  [/\bPrinceton\s+University\s+Press\b/i, 'Princeton University Press'],
  [/\bCambridge\s+University\s+Press\b/i, 'Cambridge University Press'],
  [/\bOxford\s+University\s+Press\b/i, 'Oxford University Press'],
  [/\bCornell\s+University\s+Press\b/i, 'Cornell University Press'],
  [/\bBrookings\s+Institution\s+Press\b/i, 'Brookings Institution Press'],
  [/\bRoutledge\b/i, 'Routledge'],
];

export function splitRawFootnotes(footnoteText: string): string[] {
  const cleaned = footnoteText
    .replace(/\r\n?/g, '\n')
    .replace(/\n\s*[·—\-|]?\s*\d{1,4}\s*[·—\-|]?\s*$/gm, '')
    .trim();
  if (!cleaned) return [];
  const indices: number[] = [];
  let m: RegExpExecArray | null;
  FOOTNOTE_SPLIT_RE.lastIndex = 0;
  while ((m = FOOTNOTE_SPLIT_RE.exec(cleaned)) !== null) {
    indices.push(m.index);
  }
  if (indices.length === 0) {
    return cleaned
      .split(/\n+/)
      .map((l) => l.trim())
      .filter((l) => l.length >= 10 && !/^[*∗＊]感谢/.test(l));
  }
  const items: string[] = [];
  for (let i = 0; i < indices.length; i++) {
    const start = indices[i]!;
    const end = i + 1 < indices.length ? indices[i + 1]! : cleaned.length;
    const slice = cleaned
      .slice(start, end)
      .replace(/^\s*(?:[①-⑳]|\[\d{1,3}\]|［\d{1,3}］|〔\d{1,3}〕|\d{1,3}[.、\s])\s*/, '')
      .replace(/\s*\n+\s*/g, ' ')
      .trim();
    if (slice.length >= 8 && !/^[*∗＊]?感谢/.test(slice)) {
      items.push(slice);
    }
  }
  return items;
}

function classifySingleFootnote(
  note: string,
  whitelist: TrustedSourceRow[],
): {
  isRepeat: boolean;
  channel: CitedChannelType | null;
  outlet: string | null;
  domains: { domain: string; tier: string }[];
  zhJournal: string | null;
  enOutlet: string | null;
  flaggedUrls: string[];
} {
  if (/^(?:同上|Ibid\.?|Op\.?\s*cit\.?)/i.test(note)) {
    return { isRepeat: true, channel: null, outlet: null, domains: [], zhJournal: null, enOutlet: null, flaggedUrls: [] };
  }

  const urls = extractUrlsFromText(note);
  const domains: { domain: string; tier: string }[] = [];
  const flaggedUrls: string[] = [];
  let matchedRule: TrustedSourceRow | null = null;

  for (const u of urls) {
    if (hasAiSearchTrackingParam(u)) flaggedUrls.push(u);
    const host = extractHostFromUrl(u);
    if (!host) continue;
    const hit = matchTrustedSourceForHost(host, whitelist);
    if (hit?.tier === 'blocked') flaggedUrls.push(u);
    if (!matchedRule && hit) matchedRule = hit;
    domains.push({ domain: host, tier: hit?.tier ?? 'unlisted' });
  }

  // 1. URL 命中白名单类别时优先精准归类
  if (matchedRule) {
    if (matchedRule.source_category === 'government') {
      return { isRepeat: false, channel: 'government_policy', outlet: matchedRule.name, domains, zhJournal: null, enOutlet: null, flaggedUrls };
    }
    if (matchedRule.source_category === 'international_org') {
      return { isRepeat: false, channel: 'intl_org', outlet: matchedRule.name, domains, zhJournal: null, enOutlet: null, flaggedUrls };
    }
    if (matchedRule.source_category === 'think_tank') {
      return { isRepeat: false, channel: 'think_tank', outlet: matchedRule.name, domains, zhJournal: null, enOutlet: null, flaggedUrls };
    }
    if (matchedRule.source_category === 'database') {
      return { isRepeat: false, channel: 'database_stat', outlet: matchedRule.name, domains, zhJournal: null, enOutlet: null, flaggedUrls };
    }
    if (matchedRule.source_category === 'official_media' || matchedRule.source_category === 'industry_media') {
      return { isRepeat: false, channel: 'official_industry_media', outlet: matchedRule.name, domains, zhJournal: null, enOutlet: null, flaggedUrls };
    }
  }

  // 2. 政府/国际组织文本特征识别（无 URL 或子域名未命中时）
  if (
    /\b(?:The\s+White\s+House|U\.?\s*S\.?\s*Department\s+of\s+(?:Defense|State|the\s+Treasury|Commerce|Energy)|U\.?\s*S\.?\s*Space\s+Force|U\.?\s*S\.?\s*Congress|National\s+Defense\s+Authorization\s+Act|Executive\s+Order|Federal\s+Communications\s+Commission|Government\s+Accountability\s+Office|Office\s+of\s+Foreign\s+Assets\s+Control)\b/i.test(
      note,
    ) ||
    /(?:国务院新闻办公室|外交部|国防部|财政部|商务部|白皮书|行政令|国防授权法案|国家安全战略)/.test(note)
  ) {
    const orgMatch =
      note.match(
        /\b(The\s+White\s+House|U\.?\s*S\.?\s*Department\s+of\s+(?:Defense|State|the\s+Treasury|Commerce|Energy)|U\.?\s*S\.?\s*Space\s+Force|U\.?\s*S\.?\s*Congress|Federal\s+Communications\s+Commission|Government\s+Accountability\s+Office)\b/i,
      )?.[1] ??
      note.match(/(国务院新闻办公室|外交部|国防部|商务部)/)?.[1] ??
      '政府官方文件';
    return { isRepeat: false, channel: 'government_policy', outlet: orgMatch.replace(/\s+/g, ' '), domains, zhJournal: null, enOutlet: null, flaggedUrls };
  }

  if (
    /\b(?:United\s+Nations|Security\s+Council|General\s+Assembly|UNOOSA|A\/RES\/|S\/RES\/|European\s+Commission|NATO|International\s+Monetary\s+Fund|World\s+Trade\s+Organization)\b/i.test(
      note,
    ) ||
    /(?:联合国安理会|联合国大会|外空委|第\d+号决议)/.test(note)
  ) {
    const ioName =
      note.match(/\b(United\s+Nations(?:\s+Security\s+Council|\s+General\s+Assembly)?|European\s+Commission|NATO|UNOOSA)\b/i)?.[1] ??
      '国际组织文件';
    return { isRepeat: false, channel: 'intl_org', outlet: ioName, domains, zhJournal: null, enOutlet: null, flaggedUrls };
  }

  // 3. 智库特征
  if (
    /\b(?:RAND\s+Corporation|Center\s+for\s+Strategic\s+and\s+International\s+Studies|CSIS|Brookings\s+Institution|Carnegie\s+Endowment|Council\s+on\s+Foreign\s+Relations|Secure\s+World\s+Foundation|European\s+Space\s+Policy\s+Institute|ESPI|Aerospace\s+Corporation|Chatham\s+House|IISS|SIPRI)\b/i.test(
      note,
    )
  ) {
    const tt =
      note.match(
        /\b(RAND\s+Corporation|CSIS|Center\s+for\s+Strategic\s+and\s+International\s+Studies|Brookings\s+Institution|Carnegie\s+Endowment|Secure\s+World\s+Foundation|ESPI|Aerospace\s+Corporation|SIPRI|Council\s+on\s+Foreign\s+Relations)\b/i,
      )?.[1] ?? '国际智库报告';
    return { isRepeat: false, channel: 'think_tank', outlet: tt, domains, zhJournal: null, enOutlet: null, flaggedUrls };
  }

  // 4. 数据库与统计年鉴
  if (
    /\b(?:World\s+Energy\s+Outlook|Statistical\s+Review\s+of\s+World\s+Energy|UCS\s+Satellite\s+Database|World\s+Development\s+Indicators|UN\s+Comtrade|Eurostat)\b/i.test(
      note,
    ) ||
    /(?:统计年鉴|数据库)/.test(note)
  ) {
    return { isRepeat: false, channel: 'database_stat', outlet: domains[0]?.domain ?? '统计年鉴/数据库', domains, zhJournal: null, enOutlet: null, flaggedUrls };
  }

  // 5. 官方与权威行业媒体
  if (
    /\b(?:SpaceNews|Space\s+News|Defense\s+News|Breaking\s+Defense|Reuters|Financial\s+Times|New\s+York\s+Times|Wall\s+Street\s+Journal|Bloomberg|Aviation\s+Week)\b/i.test(
      note,
    ) ||
    /(?:《人民日报》|新华网|新华社|《光明日报》|《解放军报》)/.test(note)
  ) {
    const media =
      note.match(/\b(SpaceNews|Defense\s+News|Breaking\s+Defense|Reuters|Financial\s+Times|New\s+York\s+Times|Bloomberg)\b/i)?.[1] ??
      note.match(/(《人民日报》|新华网|新华社|《解放军报》)/)?.[1] ??
      '权威媒体';
    return { isRepeat: false, channel: 'official_industry_media', outlet: media, domains, zhJournal: null, enOutlet: null, flaggedUrls };
  }

  // 6. 中文期刊与中文专著/译著
  const zhJnMatch = note.match(/载《([^》]{2,30})》/) ?? note.match(/《([^》]{2,30})》[，,\s]*\d{4}\s*年第\s*\d+\s*期/);
  if (zhJnMatch?.[1]) {
    const jn = zhJnMatch[1].trim();
    return { isRepeat: false, channel: 'zh_journal_book', outlet: `《${jn}》`, domains, zhJournal: jn, enOutlet: null, flaggedUrls };
  }
  if (/出版社\s*\d{4}\s*年版/.test(note)) {
    const press = note.match(/([\p{Script=Han}]{2,14}出版社)\s*\d{4}\s*年版/u)?.[1] ?? '中文学术出版社';
    return { isRepeat: false, channel: 'zh_journal_book', outlet: press, domains, zhJournal: null, enOutlet: null, flaggedUrls };
  }

  // 7. 外文学术期刊与学术专著
  for (const [re, canonical] of EN_OUTLET_PATTERNS) {
    if (re.test(note)) {
      return { isRepeat: false, channel: 'en_journal_book', outlet: canonical, domains, zhJournal: null, enOutlet: canonical, flaggedUrls };
    }
  }
  if (/\bVol\.?\s*\d+|\bpp\.?\s*\d+|University\s+Press\b/i.test(note)) {
    const container =
      note.match(/,\s*([A-Z][A-Za-z\s&]{3,48}?),\s*Vol\.?\s*\d+/)?.[1]?.trim() ??
      note.match(/:\s*([A-Z][A-Za-z\s]{2,35}University\s+Press)\b/)?.[1]?.trim() ??
      '英文学术期刊/专著';
    return { isRepeat: false, channel: 'en_journal_book', outlet: container, domains, zhJournal: null, enOutlet: container, flaggedUrls };
  }

  // 8. 兜底：若含中文书名号归中文文献，含 URL 归媒体/网络，其余归英文文献
  if (/《[^》]+》/.test(note)) {
    return { isRepeat: false, channel: 'zh_journal_book', outlet: '中文学术文献', domains, zhJournal: null, enOutlet: null, flaggedUrls };
  }
  if (urls.length > 0) {
    return { isRepeat: false, channel: 'official_industry_media', outlet: domains[0]?.domain ?? '网络信息源', domains, zhJournal: null, enOutlet: null, flaggedUrls };
  }
  return { isRepeat: false, channel: 'en_journal_book', outlet: '外文学术文献', domains, zhJournal: null, enOutlet: null, flaggedUrls };
}

export async function analyzeEmpiricalCitations(
  db: D1Database,
  opts: { journal_id?: string; paper_id?: string },
): Promise<EmpiricalCitationProfile> {
  const whitelist = await listTrustedSourcesForEnforcement(db);
  let rows: { paper_id: string; footnote_text: string }[] = [];
  if (opts.paper_id) {
    const res = await db
      .prepare("SELECT paper_id, footnote_text FROM paper_pages WHERE paper_id = ? AND coalesce(footnote_text, '') != '' ORDER BY pdf_page")
      .bind(opts.paper_id)
      .all<{ paper_id: string; footnote_text: string }>();
    rows = res.results ?? [];
  } else if (opts.journal_id) {
    const res = await db
      .prepare(
        `SELECT pg.paper_id, pg.footnote_text
         FROM paper_pages pg
         JOIN papers p ON p.id = pg.paper_id
         WHERE p.journal_id = ? AND coalesce(pg.footnote_text, '') != ''
         ORDER BY p.id, pg.pdf_page`,
      )
      .bind(opts.journal_id)
      .all<{ paper_id: string; footnote_text: string }>();
    rows = res.results ?? [];
  }

  const paperIds = new Set(rows.map((r) => r.paper_id));
  let totalFootnotes = 0;
  let repeatCount = 0;
  let urlFootnoteCount = 0;
  let zhAccessDateHits = 0;
  let enAccessDateHits = 0;

  const channelCounts = new Map<CitedChannelType, number>();
  const channelOutlets = new Map<CitedChannelType, Map<string, number>>();
  const channelSamples = new Map<CitedChannelType, string[]>();
  const domainMap = new Map<string, { tier: string; count: number }>();
  const zhJnMap = new Map<string, number>();
  const enOutletMap = new Map<string, number>();
  const flaggedSet = new Set<string>();

  for (const r of rows) {
    const items = splitRawFootnotes(r.footnote_text);
    for (const note of items) {
      totalFootnotes++;
      if (/https?:\/\//i.test(note)) urlFootnoteCount++;
      if (/访问时间[:：]\s*\d{4}\s*年/.test(note)) zhAccessDateHits++;
      if (/\b(?:Accessed|accessed)\b.*\d{4}/.test(note)) enAccessDateHits++;

      const cls = classifySingleFootnote(note, whitelist);
      for (const f of cls.flaggedUrls) flaggedSet.add(f);
      for (const d of cls.domains) {
        const cur = domainMap.get(d.domain);
        domainMap.set(d.domain, { tier: d.tier, count: (cur?.count ?? 0) + 1 });
      }
      if (cls.zhJournal) zhJnMap.set(cls.zhJournal, (zhJnMap.get(cls.zhJournal) ?? 0) + 1);
      if (cls.enOutlet) enOutletMap.set(cls.enOutlet, (enOutletMap.get(cls.enOutlet) ?? 0) + 1);

      if (cls.isRepeat || !cls.channel) {
        repeatCount++;
        continue;
      }
      channelCounts.set(cls.channel, (channelCounts.get(cls.channel) ?? 0) + 1);
      if (cls.outlet) {
        const om = channelOutlets.get(cls.channel) ?? new Map<string, number>();
        om.set(cls.outlet, (om.get(cls.outlet) ?? 0) + 1);
        channelOutlets.set(cls.channel, om);
      }
      const samples = channelSamples.get(cls.channel) ?? [];
      if (samples.length < 3 && note.length >= 25 && note.length <= 360) {
        samples.push(note);
        channelSamples.set(cls.channel, samples);
      }
    }
  }

  const substantiveTotal = Math.max(totalFootnotes - repeatCount, 1);
  const breakdown: EmpiricalFootnoteChannelStat[] = (Object.keys(CITED_CHANNEL_TYPE_LABELS) as CitedChannelType[])
    .map((ch) => {
      const count = channelCounts.get(ch) ?? 0;
      const om = channelOutlets.get(ch) ?? new Map<string, number>();
      const topOutlets = [...om.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 6)
        .map(([name, c]) => ({ name, count: c }));
      return {
        channel: ch,
        label: CITED_CHANNEL_TYPE_LABELS[ch],
        count,
        share_pct: totalFootnotes > 0 ? Math.round((count / substantiveTotal) * 1000) / 10 : 0,
        top_outlets: topOutlets,
        sample_footnotes: channelSamples.get(ch) ?? [],
      };
    })
    .filter((x) => x.count > 0)
    .sort((a, b) => b.count - a.count);

  const accessDateStyle =
    zhAccessDateHits > 0
      ? '中文句末标注“访问时间：YYYY年M月D日”'
      : enAccessDateHits > 0
        ? '英文标注“Accessed Month D, YYYY”'
        : null;

  return {
    paper_count: paperIds.size,
    total_footnotes: totalFootnotes,
    repeat_shorthand_count: repeatCount,
    url_footnote_count: urlFootnoteCount,
    access_date_style: accessDateStyle,
    channel_breakdown: breakdown,
    top_domains: [...domainMap.entries()]
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 12)
      .map(([domain, v]) => ({ domain, tier: v.tier, count: v.count })),
    top_zh_journals: [...zhJnMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([name, count]) => ({ name, count })),
    top_en_outlets: [...enOutletMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([name, count]) => ({ name, count })),
    flagged_unreliable_urls: [...flaggedSet],
  };
}
