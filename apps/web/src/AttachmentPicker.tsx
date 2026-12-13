import { useEffect, useRef, useState } from 'react';
import { Paperclip } from 'lucide-react';
import { attachmentMaxBytes } from '@workbench/shared/attachments';
import { api } from './api';

function readBase64(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',', 2)[1]!);
    reader.onerror = () => reject(new Error('无法读取本地文件'));
    reader.onabort = reader.onerror;
    reader.readAsDataURL(file);
  });
}

export function AttachmentPicker({
  projectId,
  disabled,
  onInsert,
  onUploading,
}: {
  projectId: string;
  disabled?: boolean;
  onInsert: (markdown: string) => void;
  onUploading: (value: boolean) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const upload = useRef<AbortController | null>(null);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const uploadingCallback = useRef(onUploading);
  uploadingCallback.current = onUploading;
  useEffect(
    () => () => {
      upload.current?.abort();
      uploadingCallback.current(false);
    },
    [projectId],
  );

  return (
    <div className="attachment-picker">
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-label="选择附件文件"
        onChange={async (event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          if (!files.length || upload.current) return;
          const controller = new AbortController();
          upload.current = controller;
          onUploading(true);
          setError('');
          const errors: string[] = [];
          try {
            for (const [index, file] of files.entries()) {
              if (controller.signal.aborted) break;
              setStatus(`正在上传附件 ${index + 1}/${files.length}`);
              try {
                if (!file.size || file.size > attachmentMaxBytes)
                  throw new Error('每个附件须大于 0 字节且不超过 25 MiB');
                const data = await readBase64(file);
                if (controller.signal.aborted) break;
                const result = await api<{ markdown: string }>(
                  `/api/projects/${projectId}/attachments`,
                  'POST',
                  { name: file.name, data },
                  { signal: controller.signal, timeoutMs: 120_000 },
                );
                if (!controller.signal.aborted) onInsert(result.markdown);
              } catch (err) {
                errors.push(`${file.name}：${err instanceof Error ? err.message : '上传失败'}`);
              }
            }
          } finally {
            if (upload.current === controller) upload.current = null;
            if (!controller.signal.aborted) {
              setStatus('');
              setError(errors.join('、'));
              onUploading(false);
            }
          }
        }}
      />
      <button
        type="button"
        className="button attachment-button"
        disabled={disabled || !!status}
        onClick={() => input.current?.click()}
      >
        <Paperclip size={15} /> 添加附件
      </button>
      {status && (
        <span role="status" className="muted">
          {status}
        </span>
      )}
      {error && (
        <small className="error-text" role="alert">
          {error}
        </small>
      )}
    </div>
  );
}
