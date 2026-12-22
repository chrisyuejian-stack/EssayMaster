import { api } from '../api';
import { detectMeta } from './metadata';
import { extractPdf, ocrPage, openPdf, type ExtractResult } from './extract';

/**
 * 选取首部关键页与末尾 2 页发送给 DeepSeek 抽取题录：
 * - 常规期刊论文取第 1~3 页 + 末 2 页（兼顾 JSTOR/SSRN 封面页、首页题录与末页英文摘要/页码跳变）；
 * - 若前 2 页正文极短（<1200 字，常见于 NASA/智库报告封面+扉页+目录），额外纳入第 4~5 页以覆盖前言与执行摘要。
 */
export function buildSamplePagesForAi(result: ExtractResult) {
  const n = result.page_count;
  const p1Len = result.pages[0]?.body_text.trim().length ?? 0;
  const p2Len = result.pages[1]?.body_text.trim().length ?? 0;
  const sparseFront = p1Len + p2Len < 1200;
  const candidates = sparseFront
    ? [1, 2, 3, 4, 5, Math.max(1, n - 1), n]
    : [1, 2, ...(n >= 5 ? [3] : []), Math.max(1, n - 1), n];
  const wanted = new Set<number>(candidates.filter((p) => p >= 1 && p <= n));
  return result.pages
    .filter((p) => wanted.has(p.pdf_page))
    .slice(0, 8)
    .map((p) => ({
      pdf_page: p.pdf_page,
      detected_page_number: p.detected_page_number,
      header_text: p.header_text.slice(0, 4000),
      body_text: p.body_text.slice(0, 24000),
      footnote_text: p.footnote_text.slice(0, 14000),
    }));
}

/** 优先使用该页识别到的印刷页码；仅当该页无识别结果时才回退到 pdf_page + offset。 */
export function printedPageForUpload(
  detected: number | null | undefined,
  pdfPage: number,
  offset: number | null,
): string | undefined {
  if (detected != null && Number.isFinite(detected)) return String(detected);
  if (offset != null && Number.isFinite(offset)) return String(pdfPage + offset);
  return undefined;
}

/**
 * 从 R2 拉取已入库论文的原始 PDF，在浏览器本地用修复后的规则重提取分页文本（可自动 OCR 空白/乱码页），
 * 写回 D1，并可选调用 DeepSeek (deepseek-v4-pro · max) 修正题录。
 */
export async function reextractAndRepairPaper(
  paperId: string,
  opts: {
    autoOcr?: boolean;
    fixMetaWithAi?: boolean;
    preserveOffset?: boolean;
    printedPageOffset?: number | null;
    overwriteManual?: boolean;
    onStep?: (step: string) => void;
  } = {},
): Promise<{
  pages: number;
  offset: number | null;
  changedFields: string[];
  journal_created?: boolean;
  journal_name?: string | null;
  style_cards_stale?: number;
  style_cards_reverified?: number;
  preserved_manual?: number;
}> {
  opts.onStep?.('下载原始 PDF…');
  const res = await fetch(`/api/papers/${paperId}/pdf`, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(`下载 PDF 失败 (HTTP ${res.status})`);
  const buf = await res.arrayBuffer();

  opts.onStep?.('提取分页文本与分离页下注…');
  const { doc, close } = await openPdf(buf);
  let result: ExtractResult;
  try {
    result = await extractPdf(doc, (d, t) => opts.onStep?.(`提取分页文本（${d}/${t}）…`));
    const flagged = result.pages.filter((p) => p.quality === 'garbled' || p.quality === 'empty');
    if (opts.autoOcr && flagged.length) {
      const p1ok = result.pages[0]?.quality === 'ok';
      const lang = p1ok && detectMeta(result, []).language === 'en' ? 'en' : 'zh';
      for (const [k, p] of flagged.entries()) {
        opts.onStep?.(`OCR 第 ${p.pdf_page} 页（${k + 1}/${flagged.length}）…`);
        const o = await ocrPage(doc, p.pdf_page, lang);
        if (o.quality !== 'empty') Object.assign(p, o);
      }
    }
  } finally {
    await close();
  }

  opts.onStep?.('写回干净分页正文与页下注…');
  const offsetForPages =
    !opts.preserveOffset && result.offset.value !== null ? result.offset.value : (opts.printedPageOffset ?? result.offset.value);
  const putRes = await api.put<{
    style_cards_stale?: number;
    style_cards_reverified?: number;
    preserved_manual?: number;
  }>(`/papers/${paperId}/pages`, {
    ...(!opts.preserveOffset && result.offset.value !== null ? { printed_page_offset: result.offset.value } : {}),
    ...(opts.overwriteManual ? { overwrite_manual: true } : {}),
    pages: result.pages.map((p) => ({
      pdf_page: p.pdf_page,
      printed_page: printedPageForUpload(p.detected_page_number, p.pdf_page, offsetForPages) ?? null,
      body_text: p.body_text,
      footnote_text: p.footnote_text,
      text_source: p.text_source,
      quality: p.quality,
    })),
  });

  let changedFields: string[] = [];
  let journal_created = false;
  let journal_name: string | null = null;
  if (opts.fixMetaWithAi) {
    opts.onStep?.('DeepSeek (v4-pro · max) 核对并修复题录…');
    const r = await api.post<{ changed: string[]; journal_created?: boolean; journal_name?: string | null }>(`/papers/${paperId}/ai-fix-meta`, {
      detected_offset: result.offset,
      sample_pages: buildSamplePagesForAi(result),
    });
    changedFields = r.changed;
    journal_created = Boolean(r.journal_created);
    journal_name = r.journal_name ?? null;
  }

  return {
    pages: result.page_count,
    offset: result.offset.value,
    changedFields,
    journal_created,
    journal_name,
    style_cards_stale: putRes.style_cards_stale,
    style_cards_reverified: putRes.style_cards_reverified,
    preserved_manual: putRes.preserved_manual,
  };
}

export function summarizeReextract(
  r: {
    preserved_manual?: number;
    style_cards_stale?: number;
    style_cards_reverified?: number;
    journal_created?: boolean;
    journal_name?: string | null;
  },
  doneLabel: string,
): string {
  const bits = [doneLabel];
  if (r.journal_created && r.journal_name) bits.push(`已自动录入新期刊「${r.journal_name}」`);
  if (r.preserved_manual) bits.push(`已保留 ${r.preserved_manual} 页人工修订（未覆盖）`);
  if (r.style_cards_stale) bits.push(`${r.style_cards_stale} 张文法卡片原文已失配，已退回草稿`);
  else if (r.style_cards_reverified) bits.push(`已复核 ${r.style_cards_reverified} 张文法卡片`);
  return bits.join('；');
}
