import { useState } from 'preact/hooks';
import type { Term } from '../api';
import { api, ApiError } from '../api';
import { inputValue, Loading, TableScroll, useAsync } from '../components/ui';
import { FACETS, FACET_LABELS } from '../../../src/shared/constants';
import type { Facet } from '../../../src/shared/constants';

const STATUS_LABEL = { active: '启用', proposed: '待批准', deprecated: '停用' } as const;

export function Taxonomy() {
  const [facet, setFacet] = useState<Facet>('subfield');
  const all = useAsync(() => api.get<Term[]>('/taxonomy'), []);
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [aliases, setAliases] = useState('');
  const [err, setErr] = useState<string | null>(null);

  const terms = (all.data ?? []).filter((t) => t.facet === facet);
  const proposed = (all.data ?? []).filter((t) => t.status === 'proposed');
  const order = { proposed: 0, active: 1, deprecated: 2 };
  terms.sort((a, b) => order[a.status] - order[b.status]);

  const patch = async (id: string, body: object) => {
    await api.patch(`/taxonomy/${id}`, body);
    all.reload();
  };

  const add = async () => {
    setErr(null);
    try {
      await api.post('/taxonomy', {
        facet,
        name: name.trim(),
        description: desc.trim() || null,
        aliases: aliases
          .split(/[;；,，、]/)
          .map((s) => s.trim())
          .filter(Boolean),
      });
      setName('');
      setDesc('');
      setAliases('');
      all.reload();
    } catch (e) {
      setErr(e instanceof ApiError ? (e.status === 409 ? '该词条已存在' : String(e.body.error)) : String(e));
    }
  };

  const edit = async (t: Term) => {
    const d = prompt(`「${t.name}」的定义：`, t.description ?? '');
    if (d === null) return;
    const a = prompt('别名（用；分隔）：', t.aliases.join('；'));
    if (a === null) return;
    await patch(t.id, {
      description: d.trim() || null,
      aliases: a
        .split(/[;；,，、]/)
        .map((s) => s.trim())
        .filter(Boolean),
    });
  };

  return (
    <>
      <h1>受控词表</h1>
      <div class="notice small">
        AI 打标签只能使用“启用”的词条；需要新词条时 AI 会以“待批准”状态提议，由你在这里批准或停用。别名用于把不同说法（如“新古典现实主义 / neoclassical realism”）归并到同一词条。
      </div>
      {proposed.length > 0 && (
        <div class="panel">
          <h2>待批准（{proposed.length}）</h2>
          <TableScroll>
          <table>
            <tbody>
              {proposed.map((t) => (
                <tr key={t.id}>
                  <td class="small muted">{FACET_LABELS[t.facet as Facet]}</td>
                  <td>{t.name}</td>
                  <td class="small">{t.description}</td>
                  <td class="small muted">{t.client ?? ''}</td>
                  <td class="row">
                    <button class="primary" onClick={() => patch(t.id, { status: 'active' })}>
                      批准
                    </button>
                    <button onClick={() => patch(t.id, { status: 'deprecated' })}>拒绝</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </TableScroll>
        </div>
      )}
      <div class="tabs">
        {FACETS.map((f) => (
          <button key={f} class={facet === f ? 'active' : ''} onClick={() => setFacet(f)}>
            {FACET_LABELS[f]}（{(all.data ?? []).filter((t) => t.facet === f && t.status === 'active').length}）
          </button>
        ))}
      </div>
      <div class="panel">
        <Loading error={all.error} loading={all.loading}>
          <TableScroll>
          <table>
            <thead>
              <tr>
                <th>名称</th>
                <th>别名</th>
                <th>定义</th>
                <th>使用</th>
                <th>状态</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {terms.map((t) => (
                <tr key={t.id}>
                  <td>{t.name}</td>
                  <td class="small muted">{t.aliases.join('；')}</td>
                  <td class="small">{t.description}</td>
                  <td>{t.usage_count ?? 0}</td>
                  <td>
                    <span class={`badge ${t.status}`}>{STATUS_LABEL[t.status]}</span>
                  </td>
                  <td class="row" style={{ justifyContent: 'flex-end' }}>
                    <button class="link" onClick={() => edit(t)}>
                      编辑
                    </button>
                    {t.status !== 'active' && (
                      <button class="link" onClick={() => patch(t.id, { status: 'active' })}>
                        启用
                      </button>
                    )}
                    {t.status !== 'deprecated' && (
                      <button class="link" onClick={() => patch(t.id, { status: 'deprecated' })}>
                        停用
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {!terms.length && (
                <tr>
                  <td class="muted">暂无词条</td>
                </tr>
              )}
            </tbody>
          </table>
          </TableScroll>
        </Loading>
        <h3 style={{ marginTop: '16px' }}>新增「{FACET_LABELS[facet]}」词条</h3>
        <div class="row">
          <input placeholder="名称" value={name} onInput={(e) => setName(inputValue(e))} />
          <input placeholder="定义（可选）" value={desc} onInput={(e) => setDesc(inputValue(e))} style={{ flex: 1 }} />
          <input placeholder="别名，用；分隔" value={aliases} onInput={(e) => setAliases(inputValue(e))} />
          <button class="primary" disabled={!name.trim()} onClick={add}>
            添加
          </button>
          {err && <span class="error small">{err}</span>}
        </div>
      </div>
    </>
  );
}
