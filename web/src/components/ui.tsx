import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import { PAPER_STATUS_LABELS, REVIEW_LABELS } from '../../../src/shared/constants';

/** 简单 hash 路由：#/papers/123?x=1 */
export function useRoute(): { path: string; query: URLSearchParams } {
  const parse = () => {
    const h = location.hash.replace(/^#/, '') || '/';
    const [path = '/', q = ''] = h.split('?');
    return { path, query: new URLSearchParams(q) };
  };
  const [route, setRoute] = useState(parse);
  useEffect(() => {
    const on = () => setRoute(parse());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

export const navigate = (to: string) => {
  location.hash = to;
};

/** 异步数据加载 hook；reload() 返回 Promise，便于在自动录入新期刊/题录后等待下拉列表同步完成。 */
export function useAsync<T>(
  fn: () => Promise<T>,
  deps: unknown[],
): { data: T | undefined; error: string | null; loading: boolean; reload: () => Promise<T | undefined> } {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reload = useCallback((): Promise<T | undefined> => {
    const seq = ++seqRef.current;
    setLoading(true);
    return fnRef
      .current()
      .then((d) => {
        if (mountedRef.current && seq === seqRef.current) {
          setData(d);
          setError(null);
        }
        return d;
      })
      .catch((e: unknown) => {
        if (mountedRef.current && seq === seqRef.current) {
          setError(e instanceof Error ? e.message : String(e));
        }
        return undefined;
      })
      .finally(() => {
        if (mountedRef.current && seq === seqRef.current) {
          setLoading(false);
        }
      });
  }, []);

  useEffect(() => {
    void reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return { data, error, loading, reload };
}

export const fmtTime = (iso: string | null | undefined) => {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export const fmtSize = (n: number | null | undefined) =>
  !n ? '' : n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;

export function StatusBadge({ status }: { status: string }) {
  return <span class={`badge ${status}`}>{PAPER_STATUS_LABELS[status as keyof typeof PAPER_STATUS_LABELS] ?? status}</span>;
}

export function ReviewBadge({ status }: { status: string }) {
  return <span class={`badge ${status}`}>{REVIEW_LABELS[status as keyof typeof REVIEW_LABELS] ?? status}</span>;
}

export function Loading({ error, loading, children }: { error: string | null; loading: boolean; children?: ComponentChildren }) {
  if (error) return <div class="error">加载失败：{error}</div>;
  if (loading && !children) return <div class="muted">加载中…</div>;
  return <>{children}</>;
}

/** 宽表在窄屏下横向滚动，避免把列挤成单字或撑破页面。 */
export function TableScroll({ children }: { children?: ComponentChildren }) {
  return <div class="table-scroll">{children}</div>;
}

/** 渲染带【】高亮的检索片段。 */
export function Snippet({ text }: { text: string }) {
  const parts = text.split(/(【[^】]*】)/g);
  return (
    <div class="snippet">
      {parts.map((p, i) => (p.startsWith('【') && p.endsWith('】') ? <mark key={i}>{p.slice(1, -1)}</mark> : p))}
    </div>
  );
}

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

export const inputValue = (e: Event) => (e.currentTarget as HTMLInputElement).value;
