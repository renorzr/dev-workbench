import { useEffect, useState } from 'react';
import type { Run } from '@workbench/shared';
import { api } from './api';

export function RunContext({ run }: { run: Run }) {
  const [open, setOpen] = useState(false);
  const [context, setContext] = useState<Run['resumeContext']>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!open || !run.snapshotDetailsOmitted) return;
    const controller = new AbortController();
    setContext(null);
    setError('');
    void api<Run>(`/api/runs/${run.id}`, 'GET', undefined, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setContext(result.resumeContext ?? {});
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setError(error instanceof Error ? error.message : '加载失败');
      });
    return () => controller.abort();
  }, [run.id, run.updatedAt, run.snapshotDetailsOmitted, open, retry]);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>恢复上下文</summary>
      {open &&
        (error ? (
          <p className="error-text" role="alert">
            {error}{' '}
            <button className="button" onClick={() => setRetry(retry + 1)}>
              重试加载
            </button>
          </p>
        ) : run.snapshotDetailsOmitted && !context ? (
          <p className="muted">正在加载完整恢复上下文…</p>
        ) : (
          <pre className="log-code">
            {JSON.stringify(run.snapshotDetailsOmitted ? context : run.resumeContext, null, 2)}
          </pre>
        ))}
    </details>
  );
}
