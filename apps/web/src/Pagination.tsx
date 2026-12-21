import { useRef, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

export function usePagination(total: number, label: string, scope = '', initialSize = 10) {
  const [state, setState] = useState({ scope, page: 1, size: initialSize });
  const { size } = state;
  const pages = Math.max(1, Math.ceil(total / size));
  const page = state.scope === scope ? Math.min(state.page, pages) : 1;
  // Keep the last valid page when a live update removes the final row.
  if (state.scope !== scope || state.page !== page) setState({ scope, page, size });
  const offset = (page - 1) * size;
  const start = useRef<HTMLDivElement>(null);
  const go = (next: number, nextSize = size) => {
    setState({ scope, page: next, size: nextSize });
    requestAnimationFrame(() => start.current?.scrollIntoView({ block: 'start' }));
  };
  const numbers = [...new Set([1, page - 1, page, page + 1, pages])].filter(
    (n) => n >= 1 && n <= pages,
  );
  const controls = total > 10 && (
    <nav className="pagination" aria-label={label + '分页'}>
      <span>
        {offset + 1}–{Math.min(offset + size, total)} / 共 {total} 条
      </span>
      <select
        aria-label={label + '每页条数'}
        value={size}
        onChange={(e) => go(1, Number(e.target.value))}
      >
        {[10, 20, 50].map((n) => (
          <option key={n} value={n}>
            {n} 条/页
          </option>
        ))}
      </select>
      <div>
        <button
          type="button"
          aria-label="上一页"
          disabled={page === 1}
          onClick={() => go(page - 1)}
        >
          <ChevronLeft size={16} />
        </button>
        {numbers.map((n, i) => [
          i > 0 && n - numbers[i - 1]! > 1 && (
            <span key={'gap' + n} aria-hidden="true">
              …
            </span>
          ),
          <button
            type="button"
            key={n}
            aria-label={'第 ' + n + ' 页'}
            aria-current={page === n ? 'page' : undefined}
            onClick={() => go(n)}
          >
            {n}
          </button>,
        ])}
        <button
          type="button"
          aria-label="下一页"
          disabled={page === pages}
          onClick={() => go(page + 1)}
        >
          <ChevronRight size={16} />
        </button>
      </div>
    </nav>
  );
  return { start, controls, offset, size };
}

export function usePagedRows<T>(items: T[], label: string, scope = '', initialSize = 10) {
  const pager = usePagination(items.length, label, scope, initialSize);
  return { ...pager, rows: items.slice(pager.offset, pager.offset + pager.size) };
}

export function Paged<T>({
  items,
  label,
  scope,
  children,
}: {
  items: T[];
  label: string;
  scope?: string;
  children: (rows: T[]) => ReactNode;
}) {
  const { start, controls, rows } = usePagedRows(items, label, scope);
  return (
    <>
      <div ref={start}>{children(rows)}</div>
      {controls}
    </>
  );
}
