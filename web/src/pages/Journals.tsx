import { useState } from 'preact/hooks';
import type { Journal } from '../api';
import { api, ApiError } from '../api';
import { inputValue, Loading, useAsync } from '../components/ui';
import { GROUP_LABELS, JOURNAL_GROUPS, JOURNAL_TIERS, TIER_LABELS } from '../../../src/shared/constants';

type Draft = {
  name_zh: string;
  name_en: string;
  language: 'zh' | 'en';
  tier: string;
  tier_list_version: string;
  journal_group: string;
  sponsor: string;
  citation_style: string;
  submission_notes: string;
};

const empty: Draft = {
  name_zh: '',
  name_en: '',
  language: 'zh',
  tier: 'CSSCI',
  tier_list_version: '',
  journal_group: '',
  sponsor: '',
  citation_style: '',
  submission_notes: '',
};

const toDraft = (j: Journal): Draft => ({
  name_zh: j.name_zh,
  name_en: j.name_en ?? '',
  language: j.language,
  tier: j.tier,
  tier_list_version: j.tier_list_version ?? '',
  journal_group: j.journal_group ?? '',
  sponsor: j.sponsor ?? '',
  citation_style: j.citation_style ?? '',
  submission_notes: j.submission_notes ?? '',
});

const toPayload = (d: Draft) => ({
  name_zh: d.name_zh.trim(),
  name_en: d.name_en.trim() || null,
  language: d.language,
  tier: d.tier,
  tier_list_version: d.tier_list_version.trim() || null,
  journal_group: d.journal_group || null,
  sponsor: d.sponsor.trim() || null,
  citation_style: d.citation_style.trim() || null,
  submission_notes: d.submission_notes.trim() || null,
});

function JournalForm({ initial, onSave, onCancel }: { initial: Draft; onSave: (d: Draft) => Promise<void>; onCancel: () => void }) {
  const [d, setD] = useState(initial);
  const [err, setErr] = useState<string | null>(null);
  const set = (k: keyof Draft) => (e: Event) => setD({ ...d, [k]: inputValue(e) });
  return (
    <div class="form" style={{ marginTop: '10px' }}>
      <label>中文名 *</label>
      <input value={d.name_zh} onInput={set('name_zh')} />
      <label>英文名</label>
      <input value={d.name_en} onInput={set('name_en')} />
      <label>语言</label>
      <select value={d.language} onChange={set('language')}>
        <option value="zh">中文</option>
        <option value="en">英文</option>
      </select>
      <label>级别</label>
      <select value={d.tier} onChange={set('tier')}>
        {JOURNAL_TIERS.map((t) => (
          <option key={t} value={t}>
            {TIER_LABELS[t]}
          </option>
        ))}
      </select>
      <label>目录版本</label>
      <input value={d.tier_list_version} onInput={set('tier_list_version')} placeholder="如 CSSCI 2025-2026" />
      <label>分组</label>
      <select value={d.journal_group} onChange={set('journal_group')}>
        <option value="">（无）</option>
        {JOURNAL_GROUPS.map((g) => (
          <option key={g} value={g}>
            {GROUP_LABELS[g]}
          </option>
        ))}
      </select>
      <label>主办单位</label>
      <input value={d.sponsor} onInput={set('sponsor')} />
      <label>引注格式</label>
      <textarea value={d.citation_style} onInput={set('citation_style')} placeholder="该刊注释体例要点（页下注/参考文献、文献著录格式等）" />
      <label>投稿备注</label>
      <textarea value={d.submission_notes} onInput={set('submission_notes')} placeholder="字数要求、审稿周期、偏好选题等" />
      <div class="full row">
        <button
          class="primary"
          disabled={!d.name_zh.trim()}
          onClick={async () => {
            try {
              await onSave(d);
            } catch (e) {
              setErr(e instanceof ApiError ? String(e.body.error) : String(e));
            }
          }}
        >
          保存
        </button>
        <button onClick={onCancel}>取消</button>
        {err && <span class="error small">{err}</span>}
      </div>
    </div>
  );
}

export function Journals() {
  const list = useAsync(() => api.get<Journal[]>('/journals'), []);
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const groups = (list.data ?? []).reduce<Record<string, Journal[]>>((m, j) => ((m[j.tier] ??= []).push(j), m), {});

  return (
    <>
      <div class="row between">
        <h1>期刊</h1>
        <button class="primary" onClick={() => setAdding(true)}>
          新增期刊
        </button>
      </div>
      <div class="notice small">期刊是一级分类：不同期刊在结构、文法与引注上的偏好不同。预置名单依据 CSSCI（2025–2026）目录与常用 SSCI 期刊，如有出入可直接修改。</div>
      {adding && (
        <div class="panel">
          <h2>新增期刊</h2>
          <JournalForm
            initial={empty}
            onCancel={() => setAdding(false)}
            onSave={async (d) => {
              await api.post('/journals', toPayload(d));
              setAdding(false);
              list.reload();
            }}
          />
        </div>
      )}
      <Loading error={list.error} loading={list.loading}>
        {JOURNAL_TIERS.filter((t) => groups[t]?.length).map((tier) => (
          <div class="panel" key={tier}>
            <h2>
              {TIER_LABELS[tier]}（{groups[tier]!.length}）
            </h2>
            <table>
              <thead>
                <tr>
                  <th>名称</th>
                  <th>英文名</th>
                  <th>分组</th>
                  <th>主办单位</th>
                  <th>论文数</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {groups[tier]!.map((j) =>
                  editing === j.id ? (
                    <tr key={j.id}>
                      <td colSpan={6}>
                        <JournalForm
                          initial={toDraft(j)}
                          onCancel={() => setEditing(null)}
                          onSave={async (d) => {
                            await api.patch(`/journals/${j.id}`, toPayload(d));
                            setEditing(null);
                            list.reload();
                          }}
                        />
                      </td>
                    </tr>
                  ) : (
                    <tr key={j.id}>
                      <td>{j.name_zh}</td>
                      <td class="small muted">{j.name_en}</td>
                      <td class="small">{j.journal_group ? GROUP_LABELS[j.journal_group as keyof typeof GROUP_LABELS] : ''}</td>
                      <td class="small muted">{j.sponsor}</td>
                      <td>{j.paper_count ? <a href={`#/papers?journal_id=${j.id}`}>{j.paper_count}</a> : <span class="muted">0</span>}</td>
                      <td>
                        <button class="link" onClick={() => setEditing(j.id)}>
                          编辑
                        </button>
                      </td>
                    </tr>
                  ),
                )}
              </tbody>
            </table>
          </div>
        ))}
      </Loading>
    </>
  );
}
