import { useRef, useState } from 'preact/hooks';
import type { AiStatus, Journal, Paper, Term } from '../api';
import { api, ApiError, qs } from '../api';
import { fmtTime, inputValue, Loading, navigate, StatusBadge, TableScroll, useAsync } from '../components/ui';
import { reextractAndRepairPaper, summarizeReextract } from '../lib/reprocess';
import { FACET_LABELS, PAPER_STATUSES, PAPER_STATUS_LABELS } from '../../../src/shared/constants';

const PAGE_SIZE = 50;

export function Papers({ query }: { query: URLSearchParams }) {
  const f = {
    journal_id: query.get('journal_id') ?? '',
    status: query.get('status') ?? '',
    term_id: query.get('term_id') ?? '',
    q: query.get('q') ?? '',
    offset: Number(query.get('offset') ?? 0),
  };
  const [q, setQ] = useState(f.q);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchState, setBatchState] = useState<{
    running: boolean;
    done: number;
    total: number;
    currentTitle: string;
    step: string;
    errors: string[];
    notes: string[];
  } | null>(null);
  const stopRef = useRef(false);

  const journals = useAsync(() => api.get<Journal[]>('/journals'), []);
  const terms = useAsync(() => api.get<Term[]>('/taxonomy'), []);
  const aiStatus = useAsync(() => api.get<AiStatus>('/ai/status'), []);
  const list = useAsync(
    () => api.get<{ total: number; items: Paper[] }>(`/papers${qs({ ...f, limit: PAGE_SIZE })}`),
    [f.journal_id, f.status, f.term_id, f.q, f.offset],
  );

  const setFilter = (patch: Partial<typeof f>) => {
    const next = { ...f, offset: 0, ...patch };
    setSelected(new Set());
    navigate(`/papers${qs(next)}`);
  };

  const items = list.data?.items ?? [];
  const allChecked = items.length > 0 && items.every((p) => selected.has(p.id));

  const toggleAll = () => {
    if (allChecked) {
      const next = new Set(selected);
      for (const p of items) next.delete(p.id);
      setSelected(next);
    } else {
      const next = new Set(selected);
      for (const p of items) next.add(p.id);
      setSelected(next);
    }
  };

  const toggleOne = (id: string) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };

  async function runBatch(mode: 'reextract_only' | 'repair' | 'triage') {
    const targets = items.filter((p) => selected.has(p.id));
    if (!targets.length) return;
    stopRef.current = false;
    const errors: string[] = [];
    const notes: string[] = [];
    setBatchState({
      running: true,
      done: 0,
      total: targets.length,
      currentTitle: targets[0]!.title,
      step: '准备中…',
      errors: [],
      notes: [],
    });

    const aiReady = Boolean(aiStatus.data?.configured);
    for (let i = 0; i < targets.length; i++) {
      if (stopRef.current) break;
      const p = targets[i]!;
      const updateStep = (step: string) =>
        setBatchState({
          running: true,
          done: i,
          total: targets.length,
          currentTitle: p.title,
          step,
          errors: [...errors],
          notes: [...notes],
        });

      try {
        if (mode === 'reextract_only') {
          const r = await reextractAndRepairPaper(p.id, {
            autoOcr: false,
            fixMetaWithAi: false,
            preserveOffset: p.printed_page_offset !== null,
            printedPageOffset: p.printed_page_offset,
            onStep: updateStep,
          });
          if (r.preserved_manual || r.style_cards_stale) {
            notes.push(`《${p.title}》：${summarizeReextract(r, '重提取完成')}`);
          }
        } else if (mode === 'repair') {
          const r = await reextractAndRepairPaper(p.id, {
            autoOcr: false,
            fixMetaWithAi: aiReady,
            printedPageOffset: p.printed_page_offset,
            onStep: updateStep,
          });
          if (r.preserved_manual || r.style_cards_stale) {
            notes.push(`《${p.title}》：${summarizeReextract(r, '重提取与题录修复完成')}`);
          }
        } else {
          updateStep('DeepSeek (v4-pro · max 深度推理) 通读全文分拣中…');
          await api.post(`/papers/${p.id}/ai-triage`, {});
        }
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          errors.push(`《${p.title}》：已人工定稿，已自动跳过`);
        } else {
          const msg = e instanceof ApiError ? (e.body.error ?? e.message) : String(e);
          errors.push(`《${p.title}》：${msg}`);
        }
      }
    }

    setBatchState({
      running: false,
      done: targets.length,
      total: targets.length,
      currentTitle: '',
      step: stopRef.current ? '已手动停止' : '批量处理完成',
      errors,
      notes,
    });
    list.reload();
    journals.reload();
    terms.reload();
  }

  const usedTerms = (terms.data ?? []).filter((t) => (t.usage_count ?? 0) > 0);
  const aiReady = Boolean(aiStatus.data?.configured);

  return (
    <>
      <div class="row between">
        <h1>论文库</h1>
        <a href="#/upload">
          <button class="primary">上传论文</button>
        </a>
      </div>
      <div class="panel row" style={{ flexWrap: 'wrap' }}>
        <select value={f.journal_id} onChange={(e) => setFilter({ journal_id: inputValue(e) })}>
          <option value="">全部期刊</option>
          {(journals.data ?? []).map((j) => (
            <option key={j.id} value={j.id}>
              {j.name_zh}
              {j.paper_count ? `（${j.paper_count}）` : ''}
            </option>
          ))}
        </select>
        <select value={f.status} onChange={(e) => setFilter({ status: inputValue(e) })}>
          <option value="">全部状态</option>
          {PAPER_STATUSES.map((s) => (
            <option key={s} value={s}>
              {PAPER_STATUS_LABELS[s]}
            </option>
          ))}
        </select>
        <select value={f.term_id} onChange={(e) => setFilter({ term_id: inputValue(e) })}>
          <option value="">全部标签</option>
          {usedTerms.map((t) => (
            <option key={t.id} value={t.id}>
              {FACET_LABELS[t.facet as keyof typeof FACET_LABELS]}：{t.name}（{t.usage_count}）
            </option>
          ))}
        </select>
        <form
          class="row"
          onSubmit={(e) => {
            e.preventDefault();
            setFilter({ q });
          }}
        >
          <input class="grow" placeholder="标题 / 作者 / 关键词 / 摘要" value={q} onInput={(e) => setQ(inputValue(e))} />
          <button type="submit">筛选</button>
        </form>
      </div>

      {batchState && (
        <div class="notice" style={{ marginBottom: '12px' }}>
          <div class="row between small">
            <span>
              {batchState.running ? (
                <>
                  <strong>
                    [{batchState.done + 1} / {batchState.total}]
                  </strong>{' '}
                  《{batchState.currentTitle}》：{batchState.step}
                </>
              ) : (
                <strong>
                  {batchState.step}（共 {batchState.total} 篇）
                </strong>
              )}
            </span>
            {batchState.running ? (
              <button onClick={() => (stopRef.current = true)}>停止</button>
            ) : (
              <button class="link" onClick={() => setBatchState(null)}>
                关闭提示
              </button>
            )}
          </div>
          {batchState.running && (
            <div class="progress" style={{ marginTop: '6px' }}>
              <div style={{ width: `${Math.round((batchState.done / Math.max(1, batchState.total)) * 100)}%` }} />
            </div>
          )}
          {batchState.notes.length > 0 && (
            <ul class="small" style={{ margin: '6px 0 0', paddingLeft: '18px' }}>
              {batchState.notes.map((note, idx) => (
                <li key={idx}>{note}</li>
              ))}
            </ul>
          )}
          {batchState.errors.length > 0 && (
            <ul class="small error" style={{ margin: '6px 0 0', paddingLeft: '18px' }}>
              {batchState.errors.map((err, idx) => (
                <li key={idx}>{err}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div class="panel">
        <Loading error={list.error} loading={list.loading}>
          {list.data && (
            <>
              <div class="row between" style={{ marginBottom: '8px', flexWrap: 'wrap', gap: '8px' }}>
                <div class="row small">
                  <span class="muted">共 {list.data.total} 篇</span>
                  {selected.size > 0 && <span>· 已选 {selected.size} 篇</span>}
                </div>
                {items.length > 0 && (
                  <div class="row small" style={{ flexWrap: 'wrap' }}>
                    <button disabled={Boolean(batchState?.running)} onClick={toggleAll}>
                      {allChecked ? '取消全选' : `全选本页（${items.length}）`}
                    </button>
                    <button
                      disabled={selected.size === 0 || Boolean(batchState?.running)}
                      onClick={() => runBatch('reextract_only')}
                      title="仅重新提取干净正文并分离页下注（不改动已核对的题录与期刊归属，速度极快）"
                    >
                      仅重提取正文与页下注
                    </button>
                    {aiReady && (
                      <button
                        disabled={selected.size === 0 || Boolean(batchState?.running)}
                        onClick={() => runBatch('repair')}
                        title="拉取 R2 原 PDF 重新提取正文与页下注，并调用 DeepSeek 旗舰模型重新核对题录"
                      >
                        重提取 + DeepSeek 修题录
                      </button>
                    )}
                    {aiReady && (
                      <button
                        class="primary"
                        disabled={selected.size === 0 || Boolean(batchState?.running)}
                        onClick={() => runBatch('triage')}
                        title="由 deepseek-v4-pro (max 深度推理) 通读全文生成研究问题、核心论点、章节大纲与标签草稿"
                      >
                        DeepSeek 批量深度分拣
                      </button>
                    )}
                  </div>
                )}
              </div>
              <TableScroll>
              <table>
                <thead>
                  <tr>
                    <th style={{ width: '32px' }}>
                      <input type="checkbox" checked={allChecked} onChange={toggleAll} />
                    </th>
                    <th>标题</th>
                    <th>作者</th>
                    <th>期刊</th>
                    <th>年/期</th>
                    <th>页码</th>
                    <th>状态</th>
                    <th>入库</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((p) => (
                    <tr key={p.id} class="clickable" onClick={() => navigate(`/papers/${p.id}`)}>
                      <td onClick={(e) => e.stopPropagation()}>
                        <input type="checkbox" checked={selected.has(p.id)} onChange={() => toggleOne(p.id)} />
                      </td>
                      <td>
                        {p.title}
                        {p.subtitle && <span class="muted">——{p.subtitle}</span>}
                      </td>
                      <td class="small">{p.authors.map((a) => a.name).join('、') || <span class="error">—</span>}</td>
                      <td class="small">{p.journal_name ?? <span class="error">未归属</span>}</td>
                      <td class="small">
                        {p.pub_year ?? ''}
                        {p.issue ? `/${p.issue}` : ''}
                      </td>
                      <td class="small muted">
                        {p.page_start ? `${p.page_start}–${p.page_end ?? ''}` : `${p.page_count}p`}
                      </td>
                      <td>
                        <StatusBadge status={p.status} />
                      </td>
                      <td class="small muted">{fmtTime(p.created_at).slice(0, 10)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </TableScroll>
              {list.data.total > PAGE_SIZE && (
                <div class="row" style={{ marginTop: '10px' }}>
                  <button disabled={f.offset === 0} onClick={() => navigate(`/papers${qs({ ...f, offset: Math.max(0, f.offset - PAGE_SIZE) })}`)}>
                    上一页
                  </button>
                  <span class="muted small">
                    {f.offset + 1}–{Math.min(f.offset + PAGE_SIZE, list.data.total)}
                  </span>
                  <button
                    disabled={f.offset + PAGE_SIZE >= list.data.total}
                    onClick={() => navigate(`/papers${qs({ ...f, offset: f.offset + PAGE_SIZE })}`)}
                  >
                    下一页
                  </button>
                </div>
              )}
            </>
          )}
        </Loading>
      </div>
    </>
  );
}
