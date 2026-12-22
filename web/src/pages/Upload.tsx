import { useEffect, useRef, useState } from 'preact/hooks';
import type { AiExtractedMeta, AiStatus, Journal } from '../api';
import { api, ApiError } from '../api';
import { fmtSize, inputValue, useAsync } from '../components/ui';
import type { ExtractedPage, ExtractResult } from '../lib/extract';
import { extractPdf, ocrPage, openPdf, sha256OfBuffer, terminateOcr } from '../lib/extract';
import { detectMeta } from '../lib/metadata';
import { buildSamplePagesForAi, printedPageForUpload } from '../lib/reprocess';
import { GROUP_LABELS, JOURNAL_TIERS, MAX_PDF_BYTES, TIER_LABELS } from '../../../src/shared/constants';

type Stage = 'queued' | 'hashing' | 'extracting' | 'ocr' | 'ai_meta' | 'review' | 'uploading' | 'done' | 'duplicate' | 'skipped' | 'error';

interface Form {
  title: string;
  subtitle: string;
  title_en: string;
  authors: string;
  journal_id: string;
  pub_year: string;
  volume: string;
  issue: string;
  page_start: string;
  page_end: string;
  doi: string;
  clc_code: string;
  fund: string;
  keywords: string;
  abstract: string;
  language: 'zh' | 'en';
  offset: string;
}

interface Item {
  key: string;
  file: File;
  stage: Stage;
  progress: number;
  message?: string;
  sha?: string;
  duplicate?: { id: string; title: string };
  result?: ExtractResult;
  journalHint?: string | null;
  journalCreated?: boolean;
  metaSource?: 'deepseek' | 'local';
  form?: Form;
  expanded?: boolean;
  paperId?: string;
  fileUploaded?: boolean;
}

const STAGE_LABEL: Record<Stage, string> = {
  queued: '排队中',
  hashing: '计算指纹',
  extracting: '提取文本',
  ocr: 'OCR 识别',
  ai_meta: 'DeepSeek 识别题录',
  review: '待确认',
  uploading: '上传中',
  done: '已入库',
  duplicate: '重复',
  skipped: '已跳过',
  error: '出错',
};

const ACTIVE: Stage[] = ['hashing', 'extracting', 'ocr', 'ai_meta'];

function parseAuthors(s: string) {
  return s
    .split(/[、;；\n]+|,(?![^（(]*[)）])|，(?![^（(]*[)）])/)
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const m = x.match(/^(.+?)\s*[（(](.+)[)）]$/);
      return m ? { name: m[1]!.trim(), affiliation: m[2]!.trim() } : { name: x };
    });
}

function qualitySummary(pages: ExtractedPage[]) {
  const c = { ok: 0, ocr: 0, bad: [] as number[] };
  for (const p of pages) {
    if (p.text_source === 'ocr') c.ocr++;
    if (p.quality === 'ok') c.ok++;
    else c.bad.push(p.pdf_page);
  }
  return c;
}

export function Upload() {
  const journals = useAsync(() => api.get<Journal[]>('/journals'), []);
  const aiStatus = useAsync(() => api.get<AiStatus>('/ai/status'), []);
  const [items, setItems] = useState<Item[]>([]);
  const [over, setOver] = useState(false);
  const [autoOcr, setAutoOcr] = useState(true);
  const [useAiMeta, setUseAiMeta] = useState(true);
  const [autoAiTriage, setAutoAiTriage] = useState(false);
  const itemsRef = useRef<Item[]>([]);
  const running = useRef(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const autoOcrRef = useRef(autoOcr);
  const useAiMetaRef = useRef(useAiMeta);
  const autoAiTriageRef = useRef(autoAiTriage);
  autoOcrRef.current = autoOcr;
  useAiMetaRef.current = useAiMeta;
  autoAiTriageRef.current = autoAiTriage;

  const commit = (next: Item[]) => {
    itemsRef.current = next;
    setItems(next);
  };
  const update = (key: string, patch: Partial<Item>) =>
    commit(itemsRef.current.map((i) => (i.key === key ? { ...i, ...patch } : i)));
  const updateForm = (key: string, patch: Partial<Form>) => {
    const it = itemsRef.current.find((i) => i.key === key);
    if (it?.form) update(key, { form: { ...it.form, ...patch } });
  };

  useEffect(() => () => void terminateOcr(), []);

  const addFiles = (files: FileList | File[]) => {
    const fresh: Item[] = [];
    for (const file of Array.from(files)) {
      if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') continue;
      const key = `${file.name}-${file.size}-${file.lastModified}`;
      if (itemsRef.current.some((i) => i.key === key)) continue;
      fresh.push(
        file.size > MAX_PDF_BYTES
          ? { key, file, stage: 'error', progress: 0, message: `文件超过 ${fmtSize(MAX_PDF_BYTES)}` }
          : { key, file, stage: 'queued', progress: 0 },
      );
    }
    commit([...itemsRef.current, ...fresh]);
    void processQueue();
  };

  function metaToForm(
    meta: {
      title: string;
      subtitle: string | null;
      title_en?: string | null;
      authors: { name: string; affiliation?: string | null }[];
      journal_id: string | null;
      pub_year: number | null;
      volume?: string | null;
      issue: string | null;
      page_start: string | null;
      page_end: string | null;
      doi: string | null;
      clc_code: string | null;
      fund: string | null;
      keywords: string[];
      abstract: string | null;
      language: 'zh' | 'en';
      printed_page_offset?: number | null;
    },
    fallbackTitle: string,
    defaultOffset: number | null,
  ): Form {
    const off = meta.printed_page_offset !== undefined ? meta.printed_page_offset : defaultOffset;
    return {
      title: meta.title || fallbackTitle,
      subtitle: meta.subtitle ?? '',
      title_en: meta.title_en ?? '',
      authors: meta.authors.map((a) => (a.affiliation ? `${a.name}（${a.affiliation}）` : a.name)).join('、'),
      journal_id: meta.journal_id ?? '',
      pub_year: meta.pub_year ? String(meta.pub_year) : '',
      volume: meta.volume ?? '',
      issue: meta.issue ?? '',
      page_start: meta.page_start ?? '',
      page_end: meta.page_end ?? '',
      doi: meta.doi ?? '',
      clc_code: meta.clc_code ?? '',
      fund: meta.fund ?? '',
      keywords: meta.keywords.join('；'),
      abstract: meta.abstract ?? '',
      language: meta.language,
      offset: off !== null && off !== undefined ? String(off) : '',
    };
  }

  async function runAiMetaOnItem(_key: string, result: ExtractResult, fallbackName: string) {
    const r = await api.post<{ meta: AiExtractedMeta; journal_created?: boolean; journal_name?: string | null }>('/ai/extract-meta', {
      page_count: result.page_count,
      detected_offset: result.offset,
      sample_pages: buildSamplePagesForAi(result),
    });
    await journals.reload();
    return {
      form: metaToForm(r.meta, fallbackName, result.offset.value),
      journalHint: r.meta.journal_name ?? r.meta.journal_hint ?? r.journal_name ?? null,
      journalCreated: Boolean(r.meta.journal_created ?? r.journal_created),
    };
  }

  async function processOne(item: Item) {
    const key = item.key;
    const fallbackName = item.file.name.replace(/\.pdf$/i, '');
    try {
      update(key, { stage: 'hashing', progress: 0 });
      const buf = await item.file.arrayBuffer();
      const sha = await sha256OfBuffer(buf);
      const dup = await api.get<{ existing: { id: string; title: string } | null }>(`/papers/check/${sha}`);
      if (dup.existing) {
        update(key, { stage: 'duplicate', sha, duplicate: dup.existing, message: '库中已有相同文件' });
        return;
      }
      update(key, { stage: 'extracting', sha });
      const { doc, close } = await openPdf(buf);
      let result: ExtractResult;
      try {
        result = await extractPdf(doc, (d, t) => update(key, { progress: d / t }));
        const flagged = result.pages.filter((p) => p.quality === 'garbled' || p.quality === 'empty');
        if (autoOcrRef.current && flagged.length) {
          const p1ok = result.pages[0]?.quality === 'ok';
          const lang = p1ok && detectMeta(result, []).language === 'en' ? 'en' : 'zh';
          for (const [k, p] of flagged.entries()) {
            update(key, { stage: 'ocr', progress: k / flagged.length, message: `OCR 第 ${p.pdf_page} 页（${k + 1}/${flagged.length}）` });
            const o = await ocrPage(doc, p.pdf_page, lang);
            if (o.quality !== 'empty') Object.assign(p, o);
          }
        }
      } finally {
        await close();
      }

      let form: Form | undefined;
      let journalHint: string | null = null;
      let journalCreated = false;
      let metaSource: 'deepseek' | 'local' = 'local';
      let warnMsg: string | undefined;

      const dsReady = aiStatus.data?.configured ?? (await api.get<AiStatus>('/ai/status').then((s) => s.configured).catch(() => false));
      if (useAiMetaRef.current && dsReady) {
        update(key, { stage: 'ai_meta', progress: 0.9, message: 'DeepSeek (v4-pro · max 深度推理) 正在核对题录…' });
        try {
          const aiRes = await runAiMetaOnItem(key, result, fallbackName);
          form = aiRes.form;
          journalHint = aiRes.journalHint;
          journalCreated = aiRes.journalCreated;
          metaSource = 'deepseek';
        } catch (err) {
          const detail = err instanceof ApiError ? (err.body.error ?? err.message) : String(err);
          warnMsg = `DeepSeek 题录识别未成功，已回退本地规则（${detail}）`;
        }
      }

      if (!form) {
        const localMeta = detectMeta(result, journals.data ?? (await api.get<Journal[]>('/journals')));
        form = metaToForm(localMeta, fallbackName, result.offset.value);
        journalHint = localMeta.journal_hint;
      }

      update(key, {
        stage: 'review',
        progress: 1,
        message: warnMsg,
        result,
        journalHint,
        journalCreated,
        metaSource,
        expanded: itemsRef.current.filter((i) => i.stage === 'review').length === 0,
        form,
      });
    } catch (e) {
      console.error(e);
      update(key, { stage: 'error', message: e instanceof Error ? e.message : String(e) });
    }
  }

  async function rerunAiMeta(key: string) {
    const it = itemsRef.current.find((i) => i.key === key);
    if (!it?.result) return;
    update(key, { stage: 'ai_meta', message: 'DeepSeek (v4-pro · max) 重新识别题录…' });
    try {
      const aiRes = await runAiMetaOnItem(key, it.result, it.file.name.replace(/\.pdf$/i, ''));
      update(key, {
        stage: 'review',
        message: undefined,
        form: aiRes.form,
        journalHint: aiRes.journalHint,
        journalCreated: aiRes.journalCreated,
        metaSource: 'deepseek',
      });
    } catch (e) {
      const msg = e instanceof ApiError ? `${e.body.error ?? e.message}` : String(e);
      update(key, { stage: 'review', message: `DeepSeek 识别失败：${msg}` });
    }
  }

  async function processQueue() {
    if (running.current) return;
    running.current = true;
    try {
      for (;;) {
        const next = itemsRef.current.find((i) => i.stage === 'queued');
        if (!next) break;
        await processOne(next);
      }
    } finally {
      running.current = false;
    }
  }

  async function confirm(key: string) {
    const it = itemsRef.current.find((i) => i.key === key);
    if (!it?.form || !it.result || !it.sha) return;
    const f = it.form;
    if (!f.title.trim()) return update(key, { message: '标题不能为空' });
    update(key, { stage: 'uploading', message: '创建记录…' });
    try {
      let id = it.paperId;
      const offset = f.offset.trim() === '' ? null : Number(f.offset);
      if (!id) {
        const r = await api.post<{ id: string; journal_id?: string | null; journal_created?: boolean }>('/papers', {
          sha256: it.sha,
          file_size: it.file.size,
          page_count: it.result.page_count,
          title: f.title.trim(),
          subtitle: f.subtitle.trim() || null,
          title_en: f.title_en.trim() || null,
          authors: parseAuthors(f.authors),
          journal_id: f.journal_id || null,
          journal_name: !f.journal_id && it.journalHint ? it.journalHint : null,
          pub_year: f.pub_year ? Number(f.pub_year) : null,
          volume: f.volume || null,
          issue: f.issue || null,
          page_start: f.page_start || null,
          page_end: f.page_end || null,
          doi: f.doi || null,
          clc_code: f.clc_code || null,
          fund: f.fund || null,
          keywords: f.keywords
            .split(/[;；,，、]/)
            .map((k) => k.trim())
            .filter(Boolean),
          abstract: f.abstract.trim() || null,
          language: f.language,
          printed_page_offset: Number.isFinite(offset) ? offset : null,
        });
        id = r.id;
        if (r.journal_created) await journals.reload();
        update(key, { paperId: id });
      }
      if (!itemsRef.current.find((i) => i.key === key)?.fileUploaded) {
        update(key, { message: `上传 PDF（${fmtSize(it.file.size)}）…` });
        await api.put(`/papers/${id}/file`, it.file, { 'content-type': 'application/pdf' });
        update(key, { fileUploaded: true });
      }
      update(key, { message: '写入分页文本…' });
      await api.put(`/papers/${id}/pages`, {
        printed_page_offset: Number.isFinite(offset) ? offset : null,
        pages: it.result.pages.map((p) => ({
          pdf_page: p.pdf_page,
          printed_page: printedPageForUpload(p.detected_page_number, p.pdf_page, Number.isFinite(offset) ? offset : null) ?? null,
          body_text: p.body_text,
          footnote_text: p.footnote_text,
          text_source: p.text_source,
          quality: p.quality,
        })),
      });
      if (autoAiTriageRef.current && aiStatus.data?.configured) {
        update(key, { message: 'DeepSeek (v4-pro · max) 全文深度分拣中（约 30–90 秒）…' });
        const triage = await api.post<{ journal_created?: boolean }>(`/papers/${id}/ai-triage`, {});
        if (triage.journal_created) await journals.reload();
      }
      update(key, { stage: 'done', message: undefined, expanded: false, result: undefined });
    } catch (e) {
      const msg = e instanceof ApiError ? `${e.body.error ?? e.message}` : String(e);
      update(key, { stage: 'review', message: `上传失败：${msg}（可重试）` });
    }
  }

  const confirmAllReady = async () => {
    for (const it of itemsRef.current.filter((i) => i.stage === 'review' && i.form?.journal_id && i.form.title)) {
      await confirm(it.key);
    }
  };

  const counts = items.reduce<Record<string, number>>((m, i) => ((m[i.stage] = (m[i.stage] ?? 0) + 1), m), {});
  const busy = items.some((i) => ACTIVE.includes(i.stage));
  const journalsByTier = (journals.data ?? []).reduce<Record<string, Journal[]>>((m, j) => ((m[j.tier] ??= []).push(j), m), {});

  return (
    <>
      <h1>上传论文</h1>
      <div class="notice small">
        PDF 在<strong>浏览器本地</strong>完成无空格文本提取（含分栏重排、上标注号归位、页下注分离与页码偏移识别），
        {aiStatus.data?.configured
          ? `再由服务端 DeepSeek 旗舰模型（${aiStatus.data.model} · max 深度推理）精准识别标题、作者单位、期刊、页码与 DOI。`
          : '确认题录后再上传 PDF 与分页文本到 Cloudflare。'}{' '}
        请在全部处理完成前保持本页打开。
      </div>
      <div
        class={`dropzone ${over ? 'over' : ''}`}
        onClick={() => fileInput.current?.click()}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          if (e.dataTransfer?.files) addFiles(e.dataTransfer.files);
        }}
      >
        把 PDF 拖到这里，或点击选择（可多选）
        <input
          ref={fileInput}
          type="file"
          accept="application/pdf,.pdf"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            const fl = (e.currentTarget as HTMLInputElement).files;
            if (fl) addFiles(fl);
            (e.currentTarget as HTMLInputElement).value = '';
          }}
        />
      </div>
      <div class="row" style={{ margin: '12px 0', flexWrap: 'wrap', gap: '12px' }}>
        <label class="row small">
          <input type="checkbox" checked={autoOcr} onChange={(e) => setAutoOcr((e.currentTarget as HTMLInputElement).checked)} />
          乱码 / 空白页自动 OCR
        </label>
        {aiStatus.data?.configured && (
          <>
            <label class="row small">
              <input type="checkbox" checked={useAiMeta} onChange={(e) => setUseAiMeta((e.currentTarget as HTMLInputElement).checked)} />
              DeepSeek ({aiStatus.data.model} · max) 精准识别题录
            </label>
            <label class="row small">
              <input type="checkbox" checked={autoAiTriage} onChange={(e) => setAutoAiTriage((e.currentTarget as HTMLInputElement).checked)} />
              确认入库后自动由 DeepSeek 完成全文初筛分拣
            </label>
          </>
        )}
        <span class="spacer" />
        <span class="muted small">
          {Object.entries(counts)
            .map(([s, n]) => `${STAGE_LABEL[s as Stage]} ${n}`)
            .join(' · ')}
        </span>
        {(counts.review ?? 0) > 0 && (
          <button onClick={confirmAllReady} disabled={busy && false}>
            批量确认（已识别期刊的）
          </button>
        )}
        {items.some((i) => ['done', 'duplicate', 'skipped'].includes(i.stage)) && (
          <button onClick={() => commit(itemsRef.current.filter((i) => !['done', 'duplicate', 'skipped'].includes(i.stage)))}>清除已完成</button>
        )}
      </div>

      {items.map((it) => {
        const matchedJournal = it.form?.journal_id ? (journals.data ?? []).find((j) => j.id === it.form!.journal_id) : undefined;
        const journalBadgeName = matchedJournal?.name_zh ?? (it.form?.journal_id ? it.journalHint : null);
        return (
          <div class="panel" key={it.key}>
            <div class="row">
              <strong style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{it.form?.title || it.file.name}</strong>
              <span class="muted small">{fmtSize(it.file.size)}</span>
              {journalBadgeName && (
                <span class={`badge ${it.journalCreated ? 'ok' : ''}`}>
                  《{journalBadgeName}》{it.journalCreated ? ' · 新刊已录入' : ''}
                </span>
              )}
              {it.metaSource === 'deepseek' && <span class="badge ai">DeepSeek 题录</span>}
              <span class={`badge ${it.stage === 'done' ? 'ok' : it.stage === 'error' ? 'bad' : it.stage === 'review' ? 'warn' : ''}`}>{STAGE_LABEL[it.stage]}</span>
              {it.stage === 'review' && (
                <button class="link" onClick={() => update(it.key, { expanded: !it.expanded })}>
                  {it.expanded ? '收起' : '展开确认'}
                </button>
              )}
              {['review', 'error', 'queued'].includes(it.stage) && !it.paperId && (
                <button class="link" onClick={() => update(it.key, { stage: 'skipped', result: undefined })}>
                  跳过
                </button>
              )}
            </div>
            {ACTIVE.includes(it.stage) && (
              <div class="progress" style={{ marginTop: '8px' }}>
                <div style={{ width: `${Math.round(it.progress * 100)}%` }} />
              </div>
            )}
            {it.message && <div class={`small ${it.stage === 'error' || it.message.startsWith('上传失败') ? 'error' : 'muted'}`}>{it.message}</div>}
            {it.stage === 'duplicate' && it.duplicate && (
              <div class="small">
                已存在：<a href={`#/papers/${it.duplicate.id}`}>{it.duplicate.title}</a>
              </div>
            )}
            {it.stage === 'done' && it.paperId && (
              <div class="small">
                <a href={`#/papers/${it.paperId}`}>查看论文</a>
              </div>
            )}
            {it.stage === 'review' && it.expanded && it.form && it.result && (
              <ReviewForm
                item={it}
                aiConfigured={Boolean(aiStatus.data?.configured)}
                journalsByTier={journalsByTier}
                journals={journals.data ?? []}
                onChange={(p) => updateForm(it.key, p)}
                onRerunAi={() => rerunAiMeta(it.key)}
                onConfirm={() => confirm(it.key)}
              />
            )}
          </div>
        );
      })}
    </>
  );
}

function ReviewForm({
  item,
  aiConfigured,
  journalsByTier,
  journals,
  onChange,
  onRerunAi,
  onConfirm,
}: {
  item: Item;
  aiConfigured: boolean;
  journalsByTier: Record<string, Journal[]>;
  journals: Journal[];
  onChange: (p: Partial<Form>) => void;
  onRerunAi: () => void;
  onConfirm: () => void;
}) {
  const f = item.form!;
  const r = item.result!;
  const qs = qualitySummary(r.pages);
  const [previewPage, setPreviewPage] = useState(1);
  const pv = r.pages[previewPage - 1];
  const field = (k: keyof Form, label: string, props: Record<string, unknown> = {}) => (
    <>
      <label>{label}</label>
      <input value={f[k]} onInput={(e) => onChange({ [k]: inputValue(e) } as Partial<Form>)} {...props} />
    </>
  );
  const tierOrder = [...JOURNAL_TIERS, ...Object.keys(journalsByTier).filter((t) => !(JOURNAL_TIERS as readonly string[]).includes(t))];

  return (
    <div class="grid cols-2" style={{ marginTop: '12px' }}>
      <div class="form">
        {field('title', '标题 *')}
        {field('subtitle', '副标题')}
        {field('title_en', '英文标题')}
        {field('authors', '作者', { placeholder: '张三（某大学）、李四' })}
        <label>期刊 *</label>
        <div>
          <select value={f.journal_id} onChange={(e) => onChange({ journal_id: inputValue(e) })} style={{ width: '100%' }}>
            <option value="" selected={!f.journal_id}>
              （未选择）
            </option>
            {f.journal_id && !journals.some((j) => j.id === f.journal_id) && (
              <option value={f.journal_id} selected>
                {item.journalHint || f.journal_id}
              </option>
            )}
            {tierOrder.map((tier) => {
              const js = journalsByTier[tier];
              if (!js?.length) return null;
              return (
                <optgroup key={tier} label={TIER_LABELS[tier as keyof typeof TIER_LABELS] ?? tier}>
                  {js.map((j) => (
                    <option key={j.id} value={j.id} selected={f.journal_id === j.id}>
                      {j.name_zh}
                      {j.journal_group ? ` · ${GROUP_LABELS[j.journal_group as keyof typeof GROUP_LABELS] ?? ''}` : ''}
                    </option>
                  ))}
                </optgroup>
              );
            })}
          </select>
          {item.journalCreated && f.journal_id && (
            <div class="small muted">已自动将新期刊「{item.journalHint || '未名期刊'}」录入期刊库并选中。</div>
          )}
          {!f.journal_id && item.journalHint && (
            <div class="small muted">原文期刊名“{item.journalHint}”尚未关联；确认入库时将自动登记该期刊。</div>
          )}
        </div>
        <label>年 / 卷 / 期</label>
        <div class="row">
          <input style={{ width: '80px' }} placeholder="年" value={f.pub_year} onInput={(e) => onChange({ pub_year: inputValue(e) })} />
          <input style={{ width: '60px' }} placeholder="卷" value={f.volume} onInput={(e) => onChange({ volume: inputValue(e) })} />
          <input style={{ width: '60px' }} placeholder="期" value={f.issue} onInput={(e) => onChange({ issue: inputValue(e) })} />
        </div>
        <label>起止页码</label>
        <div class="row">
          <input style={{ width: '80px' }} value={f.page_start} onInput={(e) => onChange({ page_start: inputValue(e) })} />—
          <input style={{ width: '80px' }} value={f.page_end} onInput={(e) => onChange({ page_end: inputValue(e) })} />
        </div>
        <label>页码偏移</label>
        <div>
          <input style={{ width: '80px' }} value={f.offset} onInput={(e) => onChange({ offset: inputValue(e) })} />
          <span class="small muted">
            {' '}
            印刷页码 = PDF 页码 + 偏移。
            {r.offset.value !== null ? `自动推算 ${r.offset.value}（${r.offset.votes}/${r.offset.candidates} 页一致）` : '未能自动识别页码'}
          </span>
        </div>
        {field('keywords', '关键词', { placeholder: '用；分隔' })}
        {field('doi', 'DOI')}
        {field('clc_code', '中图分类号')}
        {field('fund', '基金项目')}
        <label>语言</label>
        <select value={f.language} onChange={(e) => onChange({ language: inputValue(e) as 'zh' | 'en' })}>
          <option value="zh">中文</option>
          <option value="en">英文</option>
        </select>
        <label>摘要</label>
        <textarea value={f.abstract} onInput={(e) => onChange({ abstract: inputValue(e) })} rows={4} />
        <div class="full row">
          <button class="primary" onClick={onConfirm} disabled={!f.title.trim()}>
            确认入库
          </button>
          {aiConfigured && (
            <button type="button" onClick={onRerunAi}>
              DeepSeek 重新识别题录
            </button>
          )}
          {!f.journal_id && <span class="small muted">未选期刊也可入库，之后可在论文详情页或由 AI 分拣时补充。</span>}
        </div>
      </div>
      <div>
        <div class="row small" style={{ marginBottom: '6px' }}>
          <span>共 {r.page_count} 页</span>
          <span class="badge ok">正常 {qs.ok}</span>
          {qs.ocr > 0 && <span class="badge">OCR {qs.ocr}</span>}
          {qs.bad.length > 0 && <span class="badge wrap bad">存疑 {qs.bad.length}：第 {qs.bad.join('、')} 页</span>}
        </div>
        <div class="row small" style={{ marginBottom: '6px' }}>
          <button disabled={previewPage <= 1} onClick={() => setPreviewPage(previewPage - 1)}>
            ‹
          </button>
          <span>
            PDF 第 {previewPage} 页
            {pv?.detected_page_number ? `（识别页码 ${pv.detected_page_number}）` : ''} · {pv?.text_source} · {pv?.quality}
          </span>
          <button disabled={previewPage >= r.page_count} onClick={() => setPreviewPage(previewPage + 1)}>
            ›
          </button>
        </div>
        <div class="pagetext">{pv?.body_text || <span class="muted">（无文本）</span>}</div>
        {pv?.footnote_text && (
          <>
            <div class="small muted" style={{ margin: '6px 0 2px' }}>
              页下注
            </div>
            <div class="pagetext fn">{pv.footnote_text}</div>
          </>
        )}
      </div>
    </div>
  );
}
