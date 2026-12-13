import { useState } from 'react';
import { api } from './api';
export function MainlineWorkspaceChanges({ projectId }: { projectId: string }) {
  const [preview, setPreview] = useState<{ hash: string; files: string; diff: string } | null>(
      null,
    ),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [action, setAction] = useState<string | null>(null);
  const inspect = async () => {
    setBusy(true);
    setError('');
    try {
      setPreview(await api(`/api/projects/${projectId}/mainline/workspace-diff`));
      setAction(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : '差异加载失败');
    } finally {
      setBusy(false);
    }
  };
  const prepare = async () => {
    if (!preview) return;
    setBusy(true);
    setError('');
    try {
      const result = await api<{ id: string }>(
        `/api/projects/${projectId}/mainline/prepare-workspace`,
        'POST',
        { hash: preview.hash },
      );
      setAction(result.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : '处理任务创建失败');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="workspace-changes">
      <button className="button" disabled={busy} onClick={() => void inspect()}>
        查看主分支未提交修改
      </button>
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      {preview && (
        <>
          <pre className="mainline-diff">{preview.diff || preview.files}</pre>
          <p>处理任务会验证并提交已预览的主分支修改。完成后，分叉的 Ticket 仍需同步并重新验证。</p>
          {action ? (
            <a href={`/projects/${projectId}/actions/${action}`}>查看主分支修改处理任务</a>
          ) : (
            <button className="button" disabled={busy} onClick={() => void prepare()}>
              创建主分支修改处理任务
            </button>
          )}
        </>
      )}
    </div>
  );
}
