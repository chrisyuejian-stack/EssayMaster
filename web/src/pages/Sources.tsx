import { useEffect, useState } from 'preact/hooks';
import {
  CITATION_ORIGIN_TYPES,
  CITATION_ORIGIN_TYPE_LABELS,
  CITED_CHANNEL_TYPES,
  CITED_CHANNEL_TYPE_LABELS,
  PAYWALL_TYPES,
  PAYWALL_TYPE_LABELS,
  REVIEW_LABELS,
  TRUSTED_SOURCE_CATEGORIES,
  TRUSTED_SOURCE_CATEGORY_LABELS,
  TRUSTED_SOURCE_TIERS,
  TRUSTED_SOURCE_TIER_LABELS,
  type CitationOriginType,
  type CitedChannelType,
  type PaywallType,
  type TrustedSourceCategory,
  type TrustedSourceTier,
} from '../../../src/shared/constants';
import {
  api,
  type CitationPatternItem,
  type Journal,
  type JournalCitationStatsResponse,
  type TrustedSourceItem,
  type TrustedSourcesListResponse,
} from '../api';
import { inputValue, Loading, TableScroll, useAsync } from '../components/ui';

type SourcesTab = 'whitelist' | 'patterns';

function tierBadgeClass(tier: string): string {
  if (tier === 'tier1_official') return 'ok';
  if (tier === 'tier2_scholarly_thinktank') return 'triaged';
  if (tier === 'tier3_media') return 'warn';
  if (tier === 'blocked') return 'bad';
  return '';
}

function tierShortLabel(tier: string): string {
  if (tier === 'tier1_official') return '一级 · 官方一手公报';
  if (tier === 'tier2_scholarly_thinktank') return '二级 · 学术期刊/智库/数据库';
  if (tier === 'tier3_media') return '三级 · 官方与权威媒体';
  if (tier === 'blocked') return '禁引黑名单';
  return '未登记域名';
}

export function Sources() {
  const [tab, setTab] = useState<SourcesTab>('whitelist');

  return (
    <div>
      <div class="row between" style={{ marginBottom: '12px' }}>
        <div>
          <h1 style={{ marginBottom: '4px' }}>三级权威信源白名单 & 引源偏好库</h1>
          <div class="muted small">
            配置新论文立项近 3—5 年外部检索的权威信源分级、付费墙边界提醒与禁引黑名单，并查看库内期刊与外部权威报告的引源习惯沉淀。
          </div>
        </div>
      </div>

      <div class="tabs">
        <button class={tab === 'whitelist' ? 'active' : ''} onClick={() => setTab('whitelist')}>
          三级权威信源白名单与黑名单
        </button>
        <button class={tab === 'patterns' ? 'active' : ''} onClick={() => setTab('patterns')}>
          引源偏好与引用习惯库（期刊实测 & 外部报告沉淀）
        </button>
      </div>

      {tab === 'whitelist' ? <TrustedSourcesTab /> : <CitationPatternsTab />}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab 1：三级权威信源白名单与禁引黑名单可视化管理
// ---------------------------------------------------------------------------

interface SourceFormState {
  id: string | null;
  name: string;
  domain_pattern: string;
  tier: TrustedSourceTier;
  source_category: TrustedSourceCategory;
  region: string;
  paywall_type: PaywallType;
  usage_rule: string;
  citation_example: string;
  enabled: boolean;
}

const EMPTY_SOURCE_FORM: SourceFormState = {
  id: null,
  name: '',
  domain_pattern: '',
  tier: 'tier2_scholarly_thinktank',
  source_category: 'think_tank',
  region: '',
  paywall_type: 'free',
  usage_rule: '',
  citation_example: '',
  enabled: true,
};

function TrustedSourcesTab() {
  const [filterTier, setFilterTier] = useState('');
  const [filterCategory, setFilterCategory] = useState('');
  const [filterPaywall, setFilterPaywall] = useState('');
  const [q, setQ] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<SourceFormState>(EMPTY_SOURCE_FORM);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  const listReq = useAsync(() => {
    const sp = new URLSearchParams();
    if (filterTier) sp.set('tier', filterTier);
    if (filterCategory) sp.set('category', filterCategory);
    if (filterPaywall) sp.set('paywall_type', filterPaywall);
    if (q.trim()) sp.set('q', q.trim());
    const qs = sp.toString();
    return api.get<TrustedSourcesListResponse>(`/sources/trusted${qs ? `?${qs}` : ''}`);
  }, [filterTier, filterCategory, filterPaywall, q]);

  const allStatsReq = useAsync(() => api.get<TrustedSourcesListResponse>('/sources/trusted'), []);

  const reloadAll = async () => {
    await Promise.all([listReq.reload(), allStatsReq.reload()]);
  };

  const openNew = () => {
    setForm(EMPTY_SOURCE_FORM);
    setShowForm(true);
    setErrMsg(null);
    setMsg(null);
  };

  const openEdit = (item: TrustedSourceItem) => {
    setForm({
      id: item.id,
      name: item.name,
      domain_pattern: item.domain_pattern,
      tier: item.tier,
      source_category: item.source_category as TrustedSourceCategory,
      region: item.region ?? '',
      paywall_type: item.paywall_type,
      usage_rule: item.usage_rule ?? '',
      citation_example: item.citation_example ?? '',
      enabled: item.enabled,
    });
    setShowForm(true);
    setErrMsg(null);
    setMsg(null);
  };

  const handleSave = async (e: Event) => {
    e.preventDefault();
    setErrMsg(null);
    setMsg(null);
    if (!form.name.trim() || !form.domain_pattern.trim()) {
      setErrMsg('请填写机构/平台名称与域名规则。');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: form.name.trim(),
        domain_pattern: form.domain_pattern.trim(),
        tier: form.tier,
        source_category: form.source_category,
        region: form.region.trim() || null,
        paywall_type: form.paywall_type,
        usage_rule: form.usage_rule.trim() || null,
        citation_example: form.citation_example.trim() || null,
        enabled: form.enabled,
      };
      if (form.id) {
        await api.patch(`/sources/trusted/${form.id}`, payload);
        setMsg(`已更新信源规则「${form.name}」（${form.domain_pattern}）。`);
      } else {
        await api.post('/sources/trusted', payload);
        setMsg(`已新增信源规则「${form.name}」（${form.domain_pattern}）。`);
      }
      setShowForm(false);
      setForm(EMPTY_SOURCE_FORM);
      await reloadAll();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async (item: TrustedSourceItem) => {
    setErrMsg(null);
    try {
      await api.patch(`/sources/trusted/${item.id}`, { enabled: !item.enabled });
      await reloadAll();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDelete = async (item: TrustedSourceItem) => {
    if (!confirm(`确定从信源名单中删除「${item.name}（${item.domain_pattern}）」吗？`)) return;
    setErrMsg(null);
    try {
      await api.del(`/sources/trusted/${item.id}`);
      setMsg(`已删除「${item.name}」。`);
      await reloadAll();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const counts = allStatsReq.data?.counts;

  return (
    <div>
      {counts && (
        <div class="grid cols-4" style={{ marginBottom: '16px' }}>
          <div class="stat">
            <div class="n">{counts.tier1_official}</div>
            <div class="l">一级：政府/立法/国际组织公报</div>
          </div>
          <div class="stat">
            <div class="n">{counts.tier2_scholarly_thinktank}</div>
            <div class="l">二级：核心期刊/顶级智库/数据库</div>
          </div>
          <div class="stat">
            <div class="n">{counts.tier3_media}</div>
            <div class="l">三级：官方与行业权威媒体</div>
          </div>
          <div class="stat alert">
            <div class="n">
              {counts.paywall} / {counts.blocked}
            </div>
            <div class="l">付费墙边界提醒 / 禁引黑名单</div>
          </div>
        </div>
      )}

      {msg && <div class="notice small">{msg}</div>}
      {errMsg && (
        <div class="notice small error" style={{ borderColor: '#f0c6c2' }}>
          {errMsg}
        </div>
      )}

      <div class="panel">
        <div class="row between" style={{ gap: '8px' }}>
          <div class="row" style={{ flex: 1 }}>
            <select value={filterTier} onChange={(e) => setFilterTier(inputValue(e))}>
              <option value="">全部层级</option>
              {TRUSTED_SOURCE_TIERS.map((t) => (
                <option key={t} value={t}>
                  {TRUSTED_SOURCE_TIER_LABELS[t]}
                </option>
              ))}
            </select>
            <select value={filterCategory} onChange={(e) => setFilterCategory(inputValue(e))}>
              <option value="">全部类别</option>
              {TRUSTED_SOURCE_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {TRUSTED_SOURCE_CATEGORY_LABELS[c]}
                </option>
              ))}
            </select>
            <select value={filterPaywall} onChange={(e) => setFilterPaywall(inputValue(e))}>
              <option value="">全部访问边界</option>
              {PAYWALL_TYPES.map((p) => (
                <option key={p} value={p}>
                  {PAYWALL_TYPE_LABELS[p]}
                </option>
              ))}
            </select>
            <input
              class="grow"
              placeholder="搜机构名、域名（如 csis.org、gov.cn）、国别或规则…"
              value={q}
              onInput={(e) => setQ(inputValue(e))}
            />
          </div>
          <button class="primary" onClick={openNew}>
            + 新增权威信源 / 黑名单
          </button>
        </div>
      </div>

      {showForm && (
        <div class="panel">
          <div class="row between" style={{ marginBottom: '10px' }}>
            <h2 style={{ margin: 0 }}>{form.id ? `编辑信源规则：${form.name}` : '新增信源白名单 / 黑名单规则'}</h2>
            <button onClick={() => setShowForm(false)}>收起</button>
          </div>
          <form class="form" onSubmit={(e) => void handleSave(e)}>
            <label>机构/平台名 *</label>
            <input
              value={form.name}
              onInput={(e) => setForm({ ...form, name: inputValue(e) })}
              placeholder="例如：战略与国际研究中心（CSIS）、美国联邦通信委员会（FCC）"
            />
            <label>域名规则 *</label>
            <input
              value={form.domain_pattern}
              onInput={(e) => setForm({ ...form, domain_pattern: inputValue(e) })}
              placeholder="根域名或子域名，如 csis.org、fcc.gov、cnki.net（自动匹配其下所有子域名）"
            />
            <label>权威层级 *</label>
            <select
              value={form.tier}
              onChange={(e) => setForm({ ...form, tier: inputValue(e) as TrustedSourceTier })}
            >
              {TRUSTED_SOURCE_TIERS.map((t) => (
                <option key={t} value={t}>
                  {TRUSTED_SOURCE_TIER_LABELS[t]}
                </option>
              ))}
            </select>
            <label>信源类别 *</label>
            <select
              value={form.source_category}
              onChange={(e) => setForm({ ...form, source_category: inputValue(e) as TrustedSourceCategory })}
            >
              {TRUSTED_SOURCE_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {TRUSTED_SOURCE_CATEGORY_LABELS[c]}
                </option>
              ))}
            </select>
            <label>国别/区域</label>
            <input
              value={form.region}
              onInput={(e) => setForm({ ...form, region: inputValue(e) })}
              placeholder="例如：中国、美国、欧盟、国际"
            />
            <label>付费墙边界</label>
            <select
              value={form.paywall_type}
              onChange={(e) => setForm({ ...form, paywall_type: inputValue(e) as PaywallType })}
            >
              {PAYWALL_TYPES.map((p) => (
                <option key={p} value={p}>
                  {PAYWALL_TYPE_LABELS[p]}
                </option>
              ))}
            </select>
            <label>引用效力规范</label>
            <textarea
              value={form.usage_rule}
              onInput={(e) => setForm({ ...form, usage_rule: inputValue(e) })}
              placeholder="说明该信源在学术论文中可证明什么、有哪些限制（例如三级媒体仅用于锚定事件时点与官员原话；黑名单说明禁引原因）"
            />
            <label>标准注释示例</label>
            <textarea
              value={form.citation_example}
              onInput={(e) => setForm({ ...form, citation_example: inputValue(e) })}
              placeholder="符合国内国关核心期刊或 Chicago 体例的标准页下注写法示例"
            />
            <label>启用状态</label>
            <label class="check-row" style={{ color: 'var(--ink)' }}>
              <input
                type="checkbox"
                checked={form.enabled}
                onChange={(e) => setForm({ ...form, enabled: (e.currentTarget as HTMLInputElement).checked })}
              />
              启用该域名规则
            </label>
            <div class="full row" style={{ justifyContent: 'flex-end', marginTop: '6px' }}>
              <button type="button" onClick={() => setShowForm(false)}>
                取消
              </button>
              <button type="submit" class="primary" disabled={saving}>
                {saving ? '保存中…' : '保存信源规则'}
              </button>
            </div>
          </form>
        </div>
      )}

      <Loading error={listReq.error} loading={listReq.loading && !listReq.data}>
        <div class="panel">
          <div class="muted small" style={{ marginBottom: '8px' }}>
            共匹配 {listReq.data?.items.length ?? 0} 条规则（按最长子域名后缀优先匹配，如 <code>docs.fcc.gov</code> 自动命中{' '}
            <code>fcc.gov</code>，<code>baike.baidu.com</code> 命中禁引黑名单）。
          </div>
          <TableScroll>
            <table>
              <thead>
                <tr>
                  <th>机构 / 平台</th>
                  <th>域名匹配</th>
                  <th>权威层级</th>
                  <th>类别 / 区域</th>
                  <th>访问与付费墙边界</th>
                  <th>引用效力规范 & 页下注示例</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {(listReq.data?.items ?? []).map((item) => (
                  <tr key={item.id} style={{ opacity: item.enabled ? 1 : 0.55 }}>
                    <td>
                      <strong>{item.name}</strong>
                      {!item.enabled && <span class="badge" style={{ marginLeft: '6px' }}>已停用</span>}
                    </td>
                    <td class="mono">{item.domain_pattern}</td>
                    <td>
                      <span class={`badge wrap ${tierBadgeClass(item.tier)}`}>{tierShortLabel(item.tier)}</span>
                    </td>
                    <td class="small">
                      <div>{item.category_label}</div>
                      {item.region && <div class="muted">{item.region}</div>}
                    </td>
                    <td>
                      <span class={`badge wrap ${item.paywall_type === 'paywall' ? 'warn' : item.paywall_type === 'free' ? 'ok' : ''}`}>
                        {item.paywall_label}
                      </span>
                    </td>
                    <td class="small" style={{ maxWidth: '380px' }}>
                      {item.usage_rule && <div>{item.usage_rule}</div>}
                      {item.citation_example && (
                        <div class="muted" style={{ marginTop: '4px', fontFamily: "'Songti SC', serif" }}>
                          例：{item.citation_example}
                        </div>
                      )}
                    </td>
                    <td>
                      <div class="row" style={{ gap: '6px' }}>
                        <button class="small" onClick={() => openEdit(item)}>
                          编辑
                        </button>
                        <button class="small" onClick={() => void toggleEnabled(item)}>
                          {item.enabled ? '停用' : '启用'}
                        </button>
                        <button class="small danger" onClick={() => void handleDelete(item)}>
                          删除
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScroll>
        </div>
      </Loading>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Tab 2：引源偏好与引用习惯库（期刊实测页下注统计 + 沉淀规则 CRUD）
// ---------------------------------------------------------------------------

interface PatternFormState {
  id: string | null;
  origin_type: CitationOriginType;
  journal_id: string;
  external_origin_name: string;
  cited_channel_type: CitedChannelType;
  preferred_outlets_text: string;
  citation_role: string;
  how_cited_convention: string;
  sample_footnote: string;
  frequency_pct: string;
  taboo_or_pitfall: string;
}

const EMPTY_PATTERN_FORM: PatternFormState = {
  id: null,
  origin_type: 'journal_synthesis',
  journal_id: '',
  external_origin_name: '',
  cited_channel_type: 'government_policy',
  preferred_outlets_text: '',
  citation_role: '',
  how_cited_convention: '',
  sample_footnote: '',
  frequency_pct: '',
  taboo_or_pitfall: '',
};

function CitationPatternsTab() {
  const journalsReq = useAsync(() => api.get<Journal[]>('/journals'), []);
  const [selectedJournalId, setSelectedJournalId] = useState<string>('');
  const [filterOrigin, setFilterOrigin] = useState<string>('');
  const [filterChannel, setFilterChannel] = useState<string>('');
  const [filterStatus, setFilterStatus] = useState<string>('');
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<PatternFormState>(EMPTY_PATTERN_FORM);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedJournalId && journalsReq.data && journalsReq.data.length > 0) {
      const withPapers = journalsReq.data.find((j) => (j.paper_count ?? 0) > 0) ?? journalsReq.data[0]!;
      setSelectedJournalId(withPapers.id);
    }
  }, [journalsReq.data, selectedJournalId]);

  const statsReq = useAsync(
    () =>
      selectedJournalId
        ? api.get<JournalCitationStatsResponse>(`/journals/${selectedJournalId}/citation-stats`)
        : Promise.resolve(null),
    [selectedJournalId],
  );

  const patternsReq = useAsync(() => {
    const sp = new URLSearchParams();
    if (filterOrigin) sp.set('origin_type', filterOrigin);
    if (filterChannel) sp.set('cited_channel_type', filterChannel);
    if (filterStatus) sp.set('review_status', filterStatus);
    sp.set('limit', '150');
    return api.get<{ items: CitationPatternItem[] }>(`/sources/citation-patterns?${sp.toString()}`);
  }, [filterOrigin, filterChannel, filterStatus]);

  const reloadPatterns = async () => {
    await Promise.all([patternsReq.reload(), statsReq.reload()]);
  };

  const openNewPattern = () => {
    setForm({ ...EMPTY_PATTERN_FORM, journal_id: selectedJournalId });
    setShowForm(true);
    setErrMsg(null);
    setMsg(null);
  };

  const openEditPattern = (p: CitationPatternItem) => {
    setForm({
      id: p.id,
      origin_type: p.origin_type,
      journal_id: p.journal_id ?? '',
      external_origin_name: p.external_origin_name ?? '',
      cited_channel_type: p.cited_channel_type as CitedChannelType,
      preferred_outlets_text: p.preferred_outlets.join('；'),
      citation_role: p.citation_role,
      how_cited_convention: p.how_cited_convention,
      sample_footnote: p.sample_footnote ?? '',
      frequency_pct: p.frequency_pct != null ? String(p.frequency_pct) : '',
      taboo_or_pitfall: p.taboo_or_pitfall ?? '',
    });
    setShowForm(true);
    setErrMsg(null);
    setMsg(null);
  };

  const handleSavePattern = async (e: Event) => {
    e.preventDefault();
    setErrMsg(null);
    setMsg(null);
    if (!form.citation_role.trim() || !form.how_cited_convention.trim()) {
      setErrMsg('请填写论证职能（用来证什么）与引用方式惯例（喜欢如何引）。');
      return;
    }
    const outlets = form.preferred_outlets_text
      .split(/[;；,，、\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const freq = form.frequency_pct.trim() ? Number(form.frequency_pct.trim()) : null;
    setSaving(true);
    try {
      if (form.id) {
        await api.patch(`/sources/citation-patterns/${form.id}`, {
          cited_channel_type: form.cited_channel_type,
          external_origin_name: form.external_origin_name.trim() || null,
          preferred_outlets: outlets,
          citation_role: form.citation_role.trim(),
          how_cited_convention: form.how_cited_convention.trim(),
          sample_footnote: form.sample_footnote.trim() || null,
          frequency_pct: Number.isFinite(freq) ? freq : null,
          taboo_or_pitfall: form.taboo_or_pitfall.trim() || null,
        });
        setMsg('已更新引源偏好规则。');
      } else {
        await api.post('/sources/citation-patterns', {
          origin_type: form.origin_type,
          journal_id: form.origin_type !== 'external_report' ? form.journal_id || null : null,
          external_origin_name: form.origin_type === 'external_report' ? form.external_origin_name.trim() || null : null,
          cited_channel_type: form.cited_channel_type,
          preferred_outlets: outlets,
          citation_role: form.citation_role.trim(),
          how_cited_convention: form.how_cited_convention.trim(),
          sample_footnote: form.sample_footnote.trim() || null,
          frequency_pct: Number.isFinite(freq) ? freq : null,
          taboo_or_pitfall: form.taboo_or_pitfall.trim() || null,
        });
        setMsg('已新增引源偏好规则。');
      }
      setShowForm(false);
      await reloadPatterns();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleReviewPattern = async (p: CitationPatternItem, status: 'approved' | 'rejected') => {
    setErrMsg(null);
    try {
      await api.patch(`/sources/citation-patterns/${p.id}`, { review_status: status });
      await reloadPatterns();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeletePattern = async (p: CitationPatternItem) => {
    if (!confirm('确定删除该条引源偏好规则吗？')) return;
    setErrMsg(null);
    try {
      await api.del(`/sources/citation-patterns/${p.id}`);
      await reloadPatterns();
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const emp = statsReq.data?.empirical;

  return (
    <div>
      {msg && <div class="notice small">{msg}</div>}
      {errMsg && (
        <div class="notice small error" style={{ borderColor: '#f0c6c2' }}>
          {errMsg}
        </div>
      )}

      {/* 上半部分：库内期刊真实页下注引源渠道实测透视 */}
      <div class="panel">
        <div class="row between" style={{ marginBottom: '12px' }}>
          <div>
            <h2 style={{ margin: 0 }}>期刊真实页下注引源渠道实测透视</h2>
            <div class="muted small">自动解析库内各期刊论文全量页下注（footnote_text），统计其真实引源渠道占比、偏好出处与注释体例。</div>
          </div>
          <div class="row">
            <label class="muted small">选择期刊：</label>
            <select value={selectedJournalId} onChange={(e) => setSelectedJournalId(inputValue(e))}>
              {(journalsReq.data ?? []).map((j) => (
                <option key={j.id} value={j.id}>
                  《{j.name_zh}》（库内 {j.paper_count ?? 0} 篇）
                </option>
              ))}
            </select>
          </div>
        </div>

        <Loading error={statsReq.error} loading={statsReq.loading && !statsReq.data}>
          {emp && emp.total_footnotes === 0 ? (
            <div class="muted small">该刊当前在库内尚无已提取的页下注文本。</div>
          ) : (
            emp && (
              <div>
                <div class="row" style={{ marginBottom: '12px' }}>
                  <span class="badge triaged">样本论文：{emp.paper_count} 篇</span>
                  <span class="badge ok">解析页下注总数：{emp.total_footnotes} 条</span>
                  <span class="badge">连续短注（同上 / Ibid.）：{emp.repeat_shorthand_count} 条</span>
                  <span class="badge">含外部 URL 注释：{emp.url_footnote_count} 条</span>
                  {emp.access_date_style && <span class="badge wrap">访问日期体例：{emp.access_date_style}</span>}
                </div>

                <div class="chain-list" style={{ marginBottom: '12px' }}>
                  {emp.channel_breakdown.map((ch) => (
                    <div key={ch.channel} class="case-item">
                      <div class="row between" style={{ marginBottom: '4px' }}>
                        <strong>{ch.label}</strong>
                        <span class="mono">
                          {ch.count} 条（占比 <strong>{ch.share_pct}%</strong>）
                        </span>
                      </div>
                      <div class="progress" style={{ marginBottom: '6px' }}>
                        <div style={{ width: `${Math.min(ch.share_pct, 100)}%` }} />
                      </div>
                      {ch.top_outlets.length > 0 && (
                        <div class="small muted">
                          高频偏好出处：
                          {ch.top_outlets.map((o) => (
                            <span key={o.name} class="connector-chip" style={{ marginRight: '4px' }}>
                              {o.name} ({o.count})
                            </span>
                          ))}
                        </div>
                      )}
                      {ch.sample_footnotes[0] && (
                        <div class="small muted" style={{ marginTop: '4px', fontFamily: "'Songti SC', serif" }}>
                          原刊页下注实测例：{ch.sample_footnotes[0]}
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                <div class="grid cols-2">
                  <div class="case-item small">
                    <strong>高频被引外文期刊 / 学术出版社：</strong>
                    <div style={{ marginTop: '6px' }}>
                      {emp.top_en_outlets.length === 0
                        ? '—'
                        : emp.top_en_outlets.map((o) => (
                            <span key={o.name} class="connector-chip" style={{ margin: '2px 4px 2px 0' }}>
                              {o.name} ({o.count})
                            </span>
                          ))}
                    </div>
                  </div>
                  <div class="case-item small">
                    <strong>高频被引中文核心期刊 & 外部域名：</strong>
                    <div style={{ marginTop: '6px' }}>
                      {emp.top_zh_journals.map((j) => (
                        <span key={j.name} class="connector-chip" style={{ margin: '2px 4px 2px 0' }}>
                          《{j.name}》({j.count})
                        </span>
                      ))}
                      {emp.top_domains.slice(0, 6).map((d) => (
                        <span key={d.domain} class={`badge ${tierBadgeClass(d.tier)}`} style={{ margin: '2px 4px 2px 0' }}>
                          {d.domain} ({d.count})
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            )
          )}
        </Loading>
      </div>

      {/* 下半部分：沉淀在库中的引源偏好与引用方式规则 */}
      <div class="panel">
        <div class="row between" style={{ marginBottom: '12px' }}>
          <div class="row">
            <h2 style={{ margin: 0 }}>已沉淀引源偏好与引用习惯规则</h2>
            <select value={filterOrigin} onChange={(e) => setFilterOrigin(inputValue(e))}>
              <option value="">全部归纳来源</option>
              {CITATION_ORIGIN_TYPES.map((o) => (
                <option key={o} value={o}>
                  {CITATION_ORIGIN_TYPE_LABELS[o]}
                </option>
              ))}
            </select>
            <select value={filterChannel} onChange={(e) => setFilterChannel(inputValue(e))}>
              <option value="">全部被引渠道（从哪里引）</option>
              {CITED_CHANNEL_TYPES.map((c) => (
                <option key={c} value={c}>
                  {CITED_CHANNEL_TYPE_LABELS[c]}
                </option>
              ))}
            </select>
            <select value={filterStatus} onChange={(e) => setFilterStatus(inputValue(e))}>
              <option value="">全部状态</option>
              <option value="approved">已认可</option>
              <option value="draft">待审草稿</option>
              <option value="rejected">已驳回</option>
            </select>
          </div>
          <button class="primary" onClick={openNewPattern}>
            + 手动沉淀引源规则
          </button>
        </div>

        {showForm && (
          <div class="case-item" style={{ marginBottom: '14px' }}>
            <div class="row between" style={{ marginBottom: '8px' }}>
              <strong>{form.id ? '编辑引源偏好规则' : '新增引源偏好与引用习惯规则'}</strong>
              <button class="small" onClick={() => setShowForm(false)}>
                收起
              </button>
            </div>
            <form class="form" onSubmit={(e) => void handleSavePattern(e)}>
              {!form.id && (
                <>
                  <label>归纳来源 *</label>
                  <select
                    value={form.origin_type}
                    onChange={(e) => setForm({ ...form, origin_type: inputValue(e) as CitationOriginType })}
                  >
                    {CITATION_ORIGIN_TYPES.map((o) => (
                      <option key={o} value={o}>
                        {CITATION_ORIGIN_TYPE_LABELS[o]}
                      </option>
                    ))}
                  </select>
                </>
              )}
              {form.origin_type !== 'external_report' ? (
                <>
                  <label>关联期刊</label>
                  <select value={form.journal_id} onChange={(e) => setForm({ ...form, journal_id: inputValue(e) })}>
                    <option value="">（不限定期刊）</option>
                    {(journalsReq.data ?? []).map((j) => (
                      <option key={j.id} value={j.id}>
                        《{j.name_zh}》
                      </option>
                    ))}
                  </select>
                </>
              ) : (
                <>
                  <label>外部报告/来源名 *</label>
                  <input
                    value={form.external_origin_name}
                    onInput={(e) => setForm({ ...form, external_origin_name: inputValue(e) })}
                    placeholder="例如：CSIS Aerospace Security Project 2025 年度太空威胁评估报告"
                  />
                </>
              )}
              <label>从哪里引（渠道）*</label>
              <select
                value={form.cited_channel_type}
                onChange={(e) => setForm({ ...form, cited_channel_type: inputValue(e) as CitedChannelType })}
              >
                {CITED_CHANNEL_TYPES.map((c) => (
                  <option key={c} value={c}>
                    {CITED_CHANNEL_TYPE_LABELS[c]}
                  </option>
                ))}
              </select>
              <label>偏好具体出处</label>
              <input
                value={form.preferred_outlets_text}
                onInput={(e) => setForm({ ...form, preferred_outlets_text: inputValue(e) })}
                placeholder="用分号分隔，例如：The White House；U.S. Department of Defense；FCC；国务院新闻办"
              />
              <label>实测占比 (%)</label>
              <input
                type="number"
                step="0.1"
                min="0"
                max="100"
                value={form.frequency_pct}
                onInput={(e) => setForm({ ...form, frequency_pct: inputValue(e) })}
                placeholder="可选，如 28.5"
              />
              <label>用来证什么 *</label>
              <textarea
                value={form.citation_role}
                onInput={(e) => setForm({ ...form, citation_role: inputValue(e) })}
                placeholder="说明该渠道承担的证据角色（例如：锚定国家战略转向的官方文本依据与具体预算/部署条款）"
              />
              <label>喜欢如何引用 *</label>
              <textarea
                value={form.how_cited_convention}
                onInput={(e) => setForm({ ...form, how_cited_convention: inputValue(e) })}
                placeholder="说明正文引入语习惯、正注配合方式、一手溯源原则及页下注格式细节"
              />
              <label>真实注释原例</label>
              <textarea
                value={form.sample_footnote}
                onInput={(e) => setForm({ ...form, sample_footnote: inputValue(e) })}
                placeholder="粘贴一条代表性的真实页下注或引用原例"
              />
              <label>引源红线与忌讳</label>
              <textarea
                value={form.taboo_or_pitfall}
                onInput={(e) => setForm({ ...form, taboo_or_pitfall: inputValue(e) })}
                placeholder="例如：忌用国内门户网站二手编译替代白宫/国防部英文原件；URL 严禁保留搜索引擎追踪参数"
              />
              <div class="full row" style={{ justifyContent: 'flex-end' }}>
                <button type="button" onClick={() => setShowForm(false)}>
                  取消
                </button>
                <button type="submit" class="primary" disabled={saving}>
                  {saving ? '保存中…' : '保存规则'}
                </button>
              </div>
            </form>
          </div>
        )}

        <Loading error={patternsReq.error} loading={patternsReq.loading && !patternsReq.data}>
          {(patternsReq.data?.items.length ?? 0) === 0 ? (
            <div class="muted small">
              当前筛选条件下暂无已沉淀的引源偏好规则。精读论文、归纳期刊档案或立项扫描外部权威报告时将自动学习沉淀。
            </div>
          ) : (
            <div class="chain-list">
              {(patternsReq.data?.items ?? []).map((p) => (
                <div key={p.id} class="chain-step">
                  <div class="row between" style={{ marginBottom: '6px' }}>
                    <div class="row">
                      <span class="badge triaged">{p.origin_type_label}</span>
                      {p.journal_name && <span class="badge ok">《{p.journal_name}》</span>}
                      {p.paper_title && (
                        <a href={`#/papers/${p.paper_id}`} class="small">
                          《{p.paper_title}》
                        </a>
                      )}
                      {p.external_origin_name && <span class="badge wrap">{p.external_origin_name}</span>}
                      <strong>→ {p.cited_channel_label}</strong>
                      {p.frequency_pct != null && <span class="badge">实测约 {p.frequency_pct}%</span>}
                      <span class={`badge ${p.review_status}`}>{REVIEW_LABELS[p.review_status] ?? p.review_status}</span>
                    </div>
                    <div class="row" style={{ gap: '6px' }}>
                      {p.review_status !== 'approved' && (
                        <button class="small" onClick={() => void handleReviewPattern(p, 'approved')}>
                          认可
                        </button>
                      )}
                      <button class="small" onClick={() => openEditPattern(p)}>
                        编辑
                      </button>
                      {p.review_status !== 'rejected' && (
                        <button class="small" onClick={() => void handleReviewPattern(p, 'rejected')}>
                          驳回
                        </button>
                      )}
                      <button class="small danger" onClick={() => void handleDeletePattern(p)}>
                        删除
                      </button>
                    </div>
                  </div>

                  {p.preferred_outlets.length > 0 && (
                    <div class="small" style={{ marginBottom: '6px' }}>
                      <span class="muted">偏好从哪里引：</span>
                      {p.preferred_outlets.map((o) => (
                        <span key={o} class="connector-chip" style={{ marginRight: '4px' }}>
                          {o}
                        </span>
                      ))}
                    </div>
                  )}

                  <div class="kv small">
                    <div>用来证什么</div>
                    <div>{p.citation_role}</div>
                    <div>喜欢如何引</div>
                    <div>{p.how_cited_convention}</div>
                    {p.taboo_or_pitfall && (
                      <>
                        <div>引源忌讳</div>
                        <div class="error">{p.taboo_or_pitfall}</div>
                      </>
                    )}
                  </div>

                  {p.sample_footnote && (
                    <div class="pagetext fn" style={{ marginTop: '8px', padding: '8px 10px' }}>
                      原注示例：{p.sample_footnote}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </Loading>
      </div>
    </div>
  );
}
