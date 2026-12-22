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

const MARKER_ONLY_RE = /^[*∗＊※†‡①-⑳\s]+$|^[a-z](?:[\s,]+[a-z*∗†‡]+)*$/i;
const JOURNAL_HOMEPAGE_RE = /j\s*o\s*u\s*r\s*n\s*a\s*l\s+h\s*o\s*m\s*e\s*p\s*a\s*g\s*e\s*:/i;
const PUBLISHER_BOILERPLATE_RE =
  /^(?:Contents\s+lists\s+available\s+at\b|ScienceDirect\b|(?:Research|Review|Original|Short)\s+(?:Article|Paper|Communication)s?$|Available\s+online\s+at\b)/i;
const stripMarkers = (s: string) => clean(s.replace(/[*∗＊※†‡]+/g, ''));

/** 将作者列表序列化为表单输入框字符串。 */
export function formatAuthorsForInput(authors: { name: string; affiliation?: string | null }[]): string {
  return authors.map((a) => (a.affiliation ? `${a.name}（${a.affiliation}）` : a.name)).join('、');
}

/**
 * 括号深度感知的作者输入框解析：仅在顶层（括号深度为 0）按顿号/分号/逗号/换行切分，
 * 避免“高程（中国社会科学院大学副校长、教授）”或含嵌套括号的英文单位 "(SPRU), University of Sussex" 被误切碎。
 */
export function parseAuthorsInput(raw: string): { name: string; affiliation?: string }[] {
  const s = raw.trim();
  if (!s) return [];

  const tokens: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === '(' || ch === '（') {
      depth++;
    } else if (ch === ')' || ch === '）') {
      if (depth > 0) depth--;
    } else if (depth === 0 && (ch === '、' || ch === ';' || ch === '；' || ch === '\n' || ch === ',' || ch === '，')) {
      const seg = s.slice(start, i).trim();
      if (seg) tokens.push(seg);
      start = i + 1;
    }
  }
  const tail = s.slice(start).trim();
  if (tail) tokens.push(tail);

  const out: { name: string; affiliation?: string }[] = [];
  for (const tok of tokens) {
    const endCh = tok[tok.length - 1];
    if (endCh === ')' || endCh === '）') {
      let d = 0;
      let openIdx = -1;
      for (let i = tok.length - 1; i >= 0; i--) {
        const c = tok[i]!;
        if (c === ')' || c === '）') d++;
        else if (c === '(' || c === '（') {
          d--;
          if (d === 0) {
            openIdx = i;
            break;
          }
        }
      }
      if (openIdx > 0) {
        const name = clean(tok.slice(0, openIdx));
        const affiliation = clean(tok.slice(openIdx + 1, tok.length - 1));
        if (name) {
          out.push(affiliation ? { name, affiliation } : { name });
          continue;
        }
      }
    }
    const plainName = clean(tok);
    if (plainName) out.push({ name: plainName });
  }
  return out;
}

function detectTitle(lines: ExtractResult['first_page_lines']): {
  title: string;
  subtitle: string | null;
  endIdx: number;
  bannerJournal: string | null;
} {
  // 若首页顶部存在 ScienceDirect / Taylor & Francis 等 "journal homepage:" 横幅，跳过其上方刊名横幅并记录刊名提示
  let startFrom = 0;
  let bannerJournal: string | null = null;
  const homepageIdx = lines.slice(0, 10).findIndex((l) => JOURNAL_HOMEPAGE_RE.test(l.text));
  if (homepageIdx >= 0) {
    for (let i = 0; i < homepageIdx; i++) {
      const t = clean(lines[i]!.text);
      if (t.length >= 3 && !PUBLISHER_BOILERPLATE_RE.test(t)) bannerJournal = t;
    }
    startFrom = homepageIdx + 1;
  }

  const eligible = (minY: number) =>
    lines
      .slice(startFrom)
      .filter(
        (l) =>
          l.y > minY &&
          !MARKER_ONLY_RE.test(l.text) &&
          !PUBLISHER_BOILERPLATE_RE.test(l.text) &&
          l.text.length >= 2 &&
          !/^\d+$/.test(l.text),
      );

  let top = eligible(0.35);
  let minTitleY = 0.35;
  // 封面页报告（如 NASA 战略报告）标题可能位于封面下半部
  if (!top.length && lines.length <= 12) {
    top = eligible(-0.1);
    minTitleY = -0.1;
  }
  if (!top.length) return { title: '', subtitle: null, endIdx: 0, bannerJournal };

  const maxSize = Math.max(...top.map((l) => l.size));
  const titleLines: string[] = [];
  let started = false;
  let lastTitleIdx = startFrom;
  for (let i = startFrom; i < lines.length; i++) {
    const l = lines[i]!;
    if (MARKER_ONLY_RE.test(l.text) || (!started && PUBLISHER_BOILERPLATE_RE.test(l.text))) continue;
    if (l.size >= maxSize * 0.9 && l.y > minTitleY) {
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
  const inline = title.match(/^(.+?)\s*(?:[—–―]{1,4}|:\s+)(.+)$/);
  if (inline?.[1] && inline[2] && !subtitle && (isCjkText(title) ? /—|–|―/.test(title) : title.includes(':'))) {
    title = clean(inline[1]);
    subtitle = clean(inline[2]);
  }
  return { title, subtitle, endIdx: lastTitleIdx, bannerJournal };
}

function detectAuthors(lines: ExtractResult['first_page_lines'], afterIdx: number, language: 'zh' | 'en'): { name: string }[] {
  const RUBRIC_RE = /^(?:热点聚焦|本刊特稿|学术前沿|理论探讨|专题研究|国际观察|战略研究|青年论坛|专栏|特稿|笔谈|圆桌|综述|评论)$/;
  const window = lines.slice(afterIdx + 1, afterIdx + 8);
  if (language === 'zh') {
    for (const l of window) {
      if (MARKER_ONLY_RE.test(l.text)) continue;
      if (/内容提要|内容摘要|摘\s*要|关\s*键\s*词/.test(l.text)) break;
      const t = l.text.replace(/[\d*＊∗※†‡①-⑳]+/g, ' ').replace(/^[—\-–―].*$/, '').trim();
      if (RUBRIC_RE.test(t)) continue;
      if (/^[\u4e00-\u9fa5·\s,，、]{2,40}$/.test(t)) {
        const names = t.split(/[\s,，、]+/).filter((n) => n.length >= 2 && n.length <= 5 && !RUBRIC_RE.test(n));
        if (names.length) return names.map((name) => ({ name }));
      }
      // 兼容“贾庆国，全国政协常委，北京大学国际关系学院教授”单行署名+简介格式
      const bioLine = t.match(/^([\u4e00-\u9fa5·]{2,5})\s*[,，]\s*[\u4e00-\u9fa5]{3,}/);
      if (bioLine?.[1] && !RUBRIC_RE.test(bioLine[1])) return [{ name: bioLine[1] }];
    }
    return [];
  }

  const collected: string[] = [];
  for (const l of window) {
    const raw = l.text.trim();
    if (!raw || MARKER_ONLY_RE.test(raw) || PUBLISHER_BOILERPLATE_RE.test(raw)) continue;
    if (
      /^(?:A\s*B\s*S\s*T\s*R\s*A\s*C\s*T|Abstract|A\s*R\s*T\s*I\s*C\s*L\s*E\s+I\s*N\s*F\s*O|Keywords?|University|Department|Institute|School|College|Center|Centre|Faculty|Pardee|Politecnico)\b/i.test(
        raw,
      ) ||
      /\b(?:USA|UK|Italy|France|Germany|China|Japan|Canada|Australia|\d{4,6})\b/.test(raw)
    ) {
      if (collected.length) break;
      continue;
    }
    const cleaned = raw
      .replace(/[*∗＊※†‡①-⑳\d]+/g, '')
      .replace(/\s+[a-z](?:\s*,\s*[a-z])*\s*(?=,|$)/gi, '')
      .trim();
    const parts = cleaned
      .split(/\s*(?:,\s*and\s+|,\s*|\s+and\s+)\s*/i)
      .map((p) => clean(p))
      .filter((p) => /^[A-Z][A-Za-z.'’-]+(?:\s+[A-Z][A-Za-z.'’-]*){1,4}$/.test(p));
    if (parts.length) {
      collected.push(...parts);
      if (!raw.endsWith(',')) break;
    } else if (collected.length) {
      break;
    }
  }
  return collected.map((name) => ({ name }));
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
  const language: 'zh' | 'en' = isCjkText((p1?.body_text ?? '') + (p2?.body_text ?? '')) ? 'zh' : 'en';
  const { title, subtitle, endIdx, bannerJournal } = detectTitle(result.first_page_lines);

  const abstract =
    language === 'zh'
      ? firstMatch(text, /(?:内容提要|内容摘要|摘\s*要)\s*[】\]]?\s*[:：]?\s*([\s\S]{20,1800}?)(?=\n?\s*[【\[]?\s*关\s*键\s*词)/)
      : firstMatch(
          text,
          /(?:A\s*B\s*S\s*T\s*R\s*A\s*C\s*T|Abstract)\s*[:：.]?\s*\n?([\s\S]{40,3500}?)(?=\n\s*(?:Key\s*words?|1\.?\s+Introduction|Introduction\b|Abbreviations\b|\*\s*Corresponding))/i,
        );
  const kwRaw =
    language === 'zh'
      ? firstMatch(text, /关\s*键\s*词\s*[】\]]?\s*[:：]?\s*([^\n]{2,200})/)
      : (text.match(
          /Key\s*words?\s*[:：.]?\s*([\s\S]{2,400}?)(?=\n\s*(?:A\s*B\s*S\s*T\s*R\s*A\s*C\s*T|Abstract|1\.?\s+Introduction|JEL\b|©))/i,
        )?.[1] ?? firstMatch(text, /Key\s*words?\s*[:：.]?\s*([^\n]{2,300})/i));
  const keywords = (kwRaw ?? '')
    .replace(/(作者简介|作者介绍|中图分类号|文献标识码|DOI|文章编号|【|\[).*$/i, '')
    .split(language === 'en' ? /[;；,，•·\n]+/ : /[;；,，、]|\s{2,}|\s(?=[\u4e00-\u9fa5“"])/)
    .map((k) => clean(k))
    .filter((k) => k.length >= 2 && k.length <= (language === 'en' ? 60 : 30))
    .slice(0, 12);

  const fund = firstMatch(text, /(?:基金项目\s*[:：]\s*|[*∗]?\s*本文(?:系|为|是))([^\n]{5,300}?(?:成果|资助|支持)[^\n。]{0,20})/);
  // DOI 可能被折行：续行以 . / - 开头时拼回
  const doi =
    firstMatch(text.replace(/(10\.\d{4,9}\/\S+)\n(?=[./\-])/g, '$1'), /(?:DOI\s*[:：]?\s*|https?:\/\/doi\.org\/)?(10\.\d{4,9}\/[A-Za-z0-9._;()/-]+)/i)?.replace(
      /[.,;。)）]+$/,
      '',
    ) ?? null;
  const clc = firstMatch(text, /中图分类号\s*[】\]]?\s*[:：]?\s*([A-Z][0-9A-Z.\-;；/\s]{1,40}?)(?=\s*(?:文献标识码|文章编号|DOI|\[|【|\n|$))/);

  // 期刊：先在页眉、刊头横幅与致谢《刊名》中匹配，且中文论文优先匹配中文期刊（避免英文注释里的 SSCI 刊名误配）
  let journal_id: string | null = null;
  let journal_hint: string | null = null;
  const orderedJournals = [...journals].sort((a, b) => {
    const langDiff = Number(b.language === language) - Number(a.language === language);
    return langDiff !== 0 ? langDiff : b.name_zh.length - a.name_zh.length;
  });
  const matchIn = (haystack: string, allowEnOnZh: boolean) => {
    if (!haystack) return null;
    for (const j of orderedJournals) {
      if (language === 'zh' && j.language === 'en' && !allowEnOnZh) continue;
      if (haystack.includes(j.name_zh) || (j.name_en && haystack.toLowerCase().includes(j.name_en.toLowerCase()))) {
        return j;
      }
    }
    return null;
  };
  const topZone = [bannerJournal, headerZone].filter(Boolean).join('\n');
  const matched = matchIn(topZone, false) ?? matchIn(text, false) ?? matchIn(topZone, true);
  if (matched) {
    journal_id = matched.id;
    journal_hint = matched.name_zh;
  } else if (bannerJournal) {
    journal_hint = bannerJournal;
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
    authors: detectAuthors(result.first_page_lines, endIdx, language),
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
