// 从知网 PDF 首页（及第 2 页）识别题录。所有结果仅作为预填，由用户确认。
import type { Journal } from '../api';
import type { ExtractResult } from './extract';
import { isCjkText } from './extract';

export interface DetectedMeta {
  title: string;
  subtitle: string | null;
  authors: { name: string; affiliation?: string | null }[];
  journal_id: string | null;
  journal_hint: string | null;
  pub_year: number | null;
  issue: string | null;
  page_start: string | null;
  page_end: string | null;
  doi: string | null;
  clc_code: string | null;
  fund: string | null;
  keywords: string[];
  abstract: string | null;
  language: 'zh' | 'en';
}

const clean = (s: string | undefined | null) => (s ?? '').replace(/\s+/g, ' ').trim();

function firstMatch(text: string, re: RegExp): string | null {
  const m = text.match(re);
  return m?.[1] ? clean(m[1]) : null;
}

const MARKER_ONLY_RE = /^[*∗＊※†‡①-⑳\s]+$/;
const stripMarkers = (s: string) => clean(s.replace(/[*∗＊※†‡]+/g, ''));

function detectTitle(lines: ExtractResult['first_page_lines']): { title: string; subtitle: string | null; endIdx: number } {
  const top = lines.filter((l) => l.y > 0.35 && !MARKER_ONLY_RE.test(l.text) && l.text.length >= 2 && !/^\d+$/.test(l.text));
  if (!top.length) return { title: '', subtitle: null, endIdx: 0 };
  const maxSize = Math.max(...top.map((l) => l.size));
  const titleLines: string[] = [];
  let started = false;
  let lastTitleIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (MARKER_ONLY_RE.test(l.text)) continue;
    if (l.size >= maxSize * 0.9 && l.y > 0.35) {
      titleLines.push(stripMarkers(l.text));
      started = true;
      lastTitleIdx = i;
    } else if (started) break;
  }
  let title = clean(titleLines.join(isCjkText(titleLines.join('')) ? '' : ' '));
  let subtitle: string | null = null;
  let nextIdx = lastTitleIdx + 1;
  while (nextIdx < lines.length && MARKER_ONLY_RE.test(lines[nextIdx]!.text)) nextIdx++;
  const next = lines[nextIdx];
  if (next && /^[—\-–―]{1,4}/.test(next.text)) {
    subtitle = stripMarkers(next.text.replace(/^[—\-–―]+/, ''));
    lastTitleIdx = nextIdx;
  }
  const inline = title.match(/^(.+?)\s*[—–―]{1,4}\s*(.+)$/);
  if (inline?.[1] && inline[2] && !subtitle) {
    title = clean(inline[1]);
    subtitle = clean(inline[2]);
  }
  return { title, subtitle, endIdx: lastTitleIdx };
}

function detectAuthors(lines: ExtractResult['first_page_lines'], afterIdx: number): { name: string }[] {
  const window = lines.slice(afterIdx + 1, afterIdx + 6);
  for (const l of window) {
    if (MARKER_ONLY_RE.test(l.text)) continue;
    if (/内容提要|内容摘要|摘\s*要|关\s*键\s*词/.test(l.text)) break;
    const t = l.text.replace(/[\d*＊∗※†‡①-⑳]+/g, ' ').replace(/^[—\-–―].*$/, '').trim();
    if (/^[\u4e00-\u9fa5·\s,，、]{2,40}$/.test(t)) {
      const names = t.split(/[\s,，、]+/).filter((n) => n.length >= 2 && n.length <= 5);
      if (names.length) return names.map((name) => ({ name }));
    }
  }
  return [];
}

export function detectMeta(result: ExtractResult, journals: Journal[]): DetectedMeta {
  const p1 = result.pages[0];
  const p2 = result.pages[1];
  const pLast = result.pages.length > 2 ? result.pages[result.pages.length - 1] : undefined;
  const headerZone = [
    p1?.header_text,
    p2?.header_text,
    pLast?.header_text,
    ...(p1?.footnote_text?.match(/《[^》]{2,25}》/g) ?? []),
  ]
    .filter(Boolean)
    .join('\n');
  const text = [p1?.header_text, p2?.header_text, pLast?.header_text, p1?.body_text, p1?.footnote_text, p2?.body_text?.slice(0, 1500)]
    .filter(Boolean)
    .join('\n');
  const language: 'zh' | 'en' = isCjkText(p1?.body_text ?? '') ? 'zh' : 'en';
  const { title, subtitle, endIdx } = detectTitle(result.first_page_lines);

  const abstract =
    language === 'zh'
      ? firstMatch(text, /(?:内容提要|内容摘要|摘\s*要)\s*[】\]]?\s*[:：]?\s*([\s\S]{20,1800}?)(?=\n?\s*[【\[]?\s*关\s*键\s*词)/)
      : firstMatch(text, /Abstract\s*[:：.]?\s*([\s\S]{40,3000}?)(?=\n?\s*Key\s*words)/i);
  const kwRaw =
    language === 'zh'
      ? firstMatch(text, /关\s*键\s*词\s*[】\]]?\s*[:：]?\s*([^\n]{2,200})/)
      : firstMatch(text, /Key\s*words\s*[:：.]?\s*([^\n]{2,300})/i);
  const keywords = (kwRaw ?? '')
    .replace(/(作者简介|中图分类号|文献标识码|DOI|文章编号|【|\[).*$/i, '')
    .split(/[;；,，、]|\s{2,}|\s(?=[\u4e00-\u9fa5“"])/)
    .map((k) => clean(k))
    .filter((k) => k.length >= 2 && k.length <= 30)
    .slice(0, 12);

  const fund = firstMatch(text, /(?:基金项目\s*[:：]\s*|本文(?:系|为|是))([^\n]{5,300}?(?:成果|资助|支持)[^\n。]{0,20})/);
  // DOI 可能被折行：续行以 . / - 开头时拼回
  const doi =
    firstMatch(text.replace(/(10\.\d{4,9}\/\S+)\n(?=[./\-])/g, '$1'), /(?:DOI\s*[:：]?\s*)?(10\.\d{4,9}\/[A-Za-z0-9._;()/-]+)/i)?.replace(
      /[.,;。)）]+$/,
      '',
    ) ?? null;
  const clc = firstMatch(text, /中图分类号\s*[】\]]?\s*[:：]?\s*([A-Z][0-9A-Z.\-;；/\s]{1,40}?)(?=\s*(?:文献标识码|文章编号|DOI|\[|【|\n|$))/);

  // 期刊：先在页眉与致谢《刊名》中匹配，且中文论文优先匹配中文期刊（避免英文注释里的 SSCI 刊名误配）
  let journal_id: string | null = null;
  let journal_hint: string | null = null;
  const orderedJournals = [...journals].sort((a, b) => {
    const langDiff = Number(b.language === language) - Number(a.language === language);
    return langDiff !== 0 ? langDiff : b.name_zh.length - a.name_zh.length;
  });
  const matchIn = (haystack: string, allowEnOnZh: boolean) => {
    for (const j of orderedJournals) {
      if (language === 'zh' && j.language === 'en' && !allowEnOnZh) continue;
      if (haystack.includes(j.name_zh) || (j.name_en && haystack.toLowerCase().includes(j.name_en.toLowerCase()))) {
        return j;
      }
    }
    return null;
  };
  const matched = matchIn(headerZone, false) ?? matchIn(text, false) ?? matchIn(headerZone, true);
  if (matched) {
    journal_id = matched.id;
    journal_hint = matched.name_zh;
  } else {
    journal_hint = firstMatch(headerZone + '\n' + text, /《([^》]{2,20})》\s*(?:19|20)\d{2}\s*年/);
  }

  const yi = (headerZone + '\n' + text).match(/((?:19|20)\d{2})\s*年\s*第\s*(\d{1,2})\s*期/);
  const pub_year = yi?.[1]
    ? Number(yi[1])
    : (() => {
        const y = headerZone.match(/\b(19[89]\d|20[0-4]\d)\b/);
        return y?.[1] ? Number(y[1]) : null;
      })();
  const issue = yi?.[2] ?? firstMatch(headerZone, /No\.\s*(\d{1,2})/i);

  const off = result.offset.value;
  const first = off !== null ? 1 + off : null;
  const page_start = first !== null && first > 0 ? String(first) : null;
  let lastPrinted: number | null = null;
  if (off !== null && first !== null && first > 0) {
    // 排除期刊末尾附带的全刊英文摘要合集页（页码跳变，如正文 68-87、末页跳到 158）
    const lastPage = result.pages[result.pages.length - 1];
    if (lastPage?.detected_page_number !== null && lastPage?.detected_page_number !== undefined) {
      if (Math.abs(lastPage.detected_page_number - (lastPage.pdf_page + off)) <= 1) {
        lastPrinted = lastPage.detected_page_number;
      } else {
        const aligned = [...result.pages].reverse().find((p) => p.detected_page_number === p.pdf_page + off);
        lastPrinted = aligned?.detected_page_number ?? result.page_count + off;
      }
    } else {
      lastPrinted = result.page_count + off;
    }
  }
  const page_end = lastPrinted !== null && lastPrinted > 0 ? String(lastPrinted) : null;

  return {
    title,
    subtitle,
    authors: language === 'zh' ? detectAuthors(result.first_page_lines, endIdx) : [],
    journal_id,
    journal_hint,
    pub_year,
    issue,
    page_start,
    page_end,
    doi,
    clc_code: clc,
    fund,
    keywords,
    abstract,
    language,
  };
}
