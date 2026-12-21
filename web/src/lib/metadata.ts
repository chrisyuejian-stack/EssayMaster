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

function detectTitle(lines: ExtractResult['first_page_lines']): { title: string; subtitle: string | null } {
  const top = lines.filter((l) => l.y > 0.35 && l.text.length >= 2 && !/^\d+$/.test(l.text));
  if (!top.length) return { title: '', subtitle: null };
  const maxSize = Math.max(...top.map((l) => l.size));
  const titleLines: string[] = [];
  let started = false;
  for (const l of lines) {
    if (l.size >= maxSize * 0.9 && l.y > 0.35) {
      titleLines.push(l.text);
      started = true;
    } else if (started) break;
  }
  let title = clean(titleLines.join(isCjkText(titleLines.join('')) ? '' : ' '));
  let subtitle: string | null = null;
  const idx = lines.findIndex((l) => l.text === titleLines[titleLines.length - 1]);
  const next = lines[idx + 1];
  if (next && /^[—\-–]{1,2}/.test(next.text)) subtitle = clean(next.text.replace(/^[—\-–]+/, ''));
  const inline = title.match(/^(.+?)\s*[—–]{1,2}\s*(.+)$/);
  if (inline?.[1] && inline[2] && !subtitle) {
    title = clean(inline[1]);
    subtitle = clean(inline[2]);
  }
  return { title, subtitle };
}

function detectAuthors(lines: ExtractResult['first_page_lines'], title: string): { name: string }[] {
  const idx = lines.findIndex((l) => title.includes(l.text) || l.text.includes(title.slice(0, 6)));
  const window = lines.slice(Math.max(0, idx + 1), idx + 5);
  for (const l of window) {
    const t = l.text.replace(/[\d*＊∗]+/g, ' ').replace(/^[—\-–].*$/, '');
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
  const text = [p1?.body_text, p1?.footnote_text, p1?.header_text, p2?.header_text, p2?.body_text?.slice(0, 1500)]
    .filter(Boolean)
    .join('\n');
  const language: 'zh' | 'en' = isCjkText(p1?.body_text ?? '') ? 'zh' : 'en';
  const { title, subtitle } = detectTitle(result.first_page_lines);

  const abstract =
    language === 'zh'
      ? firstMatch(text, /(?:内容提要|内容摘要|摘\s*要)\s*[】\]]?\s*[:：]?\s*([\s\S]{20,1500}?)(?=\n?\s*[【\[]?\s*关\s*键\s*词)/)
      : firstMatch(text, /Abstract\s*[:：.]?\s*([\s\S]{40,3000}?)(?=\n?\s*Key\s*words)/i);
  const kwRaw =
    language === 'zh'
      ? firstMatch(text, /关\s*键\s*词\s*[】\]]?\s*[:：]?\s*([^\n]{2,200})/)
      : firstMatch(text, /Key\s*words\s*[:：.]?\s*([^\n]{2,300})/i);
  const keywords = (kwRaw ?? '')
    .replace(/(作者简介|中图分类号|文献标识码|DOI|文章编号|【|\[).*$/i, '')
    .split(/[;；,，、]|\s{2,}|\s(?=[\u4e00-\u9fa5])/)
    .map((k) => clean(k))
    .filter((k) => k.length >= 2 && k.length <= 30)
    .slice(0, 12);

  const fund = firstMatch(text, /(?:基金项目\s*[:：]\s*|本文(?:系|为|是))([^\n]{5,300}?(?:成果|资助|支持)[^\n。]{0,20})/);
  // DOI 可能被折行：续行以 . / - 开头时拼回
  const doi = firstMatch(text.replace(/(10\.\d{4,9}\/\S+)\n(?=[./\-])/g, '$1'), /DOI\s*[:：]?\s*(10\.\d{4,9}\/[^\s，。；]+)/i)?.replace(/[.,;]$/, '') ?? null;
  const clc = firstMatch(text, /中图分类号\s*[】\]]?\s*[:：]?\s*([A-Z][0-9A-Z.\-;；/\s]{1,40}?)(?=\s*(?:文献标识码|文章编号|\[|【|\n|$))/);

  // 期刊：优先在页眉、首页中匹配已登记期刊名（长名优先，避免“国际政治”误配）
  let journal_id: string | null = null;
  let journal_hint: string | null = null;
  const byLength = [...journals].sort((a, b) => b.name_zh.length - a.name_zh.length);
  for (const j of byLength) {
    if (text.includes(j.name_zh) || (j.name_en && text.toLowerCase().includes(j.name_en.toLowerCase()))) {
      journal_id = j.id;
      journal_hint = j.name_zh;
      break;
    }
  }
  if (!journal_id) journal_hint = firstMatch(text, /《([^》]{2,20})》\s*(?:19|20)\d{2}\s*年/);

  const yi = text.match(/((?:19|20)\d{2})\s*年\s*第\s*(\d{1,2})\s*期/);
  const pub_year = yi?.[1] ? Number(yi[1]) : (() => {
    const y = text.match(/\b(19[89]\d|20[0-4]\d)\b/);
    return y?.[1] ? Number(y[1]) : null;
  })();
  const issue = yi?.[2] ?? firstMatch(text, /No\.\s*(\d{1,2})/i);

  const first = result.offset.value !== null ? 1 + result.offset.value : null;
  const page_start = first !== null && first > 0 ? String(first) : null;
  const page_end = first !== null && first > 0 ? String(result.page_count + (result.offset.value ?? 0)) : null;

  return {
    title,
    subtitle,
    authors: language === 'zh' ? detectAuthors(result.first_page_lines, title) : [],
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
