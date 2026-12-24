import {
  type ClipboardEvent,
  type Ref,
  useImperativeHandle,
  useEffect,
  useRef,
  useState,
} from 'react';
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

type PasteImages = (files: File[], insert: (markdown: string) => void) => void;

export function useAttachmentPaste(setText: (update: (text: string) => string) => void) {
  const picker = useRef<PasteImages>(null);
  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (!picker.current) return;
    const files = Array.from(event.clipboardData.files).filter((file) =>
      file.type.startsWith('image/'),
    );
    if (!files.length) return;
    event.preventDefault();
    const field = event.currentTarget;
    const { value, selectionStart, selectionEnd } = field;
    picker.current(files, (markdown) => {
      const before = value.slice(0, selectionStart);
      const after = value.slice(selectionEnd);
      const prefix = before + (before ? '\n\n' : '') + markdown;
      const next = prefix + (after ? '\n\n' : '') + after;
      // Keep edits made while the upload was in flight.
      setText((text) => (text === value ? next : [text, markdown].filter(Boolean).join('\n\n')));
      requestAnimationFrame(() => {
        if (document.activeElement === field && field.value === next)
          field.setSelectionRange(prefix.length, prefix.length);
      });
    });
  }
  return { picker, onPaste };
}

export function AttachmentPicker({
  ref,
  projectId,
  disabled,
  onInsert,
  onUploading,
}: {
  ref?: Ref<PasteImages>;
  projectId: string;
  disabled?: boolean;
  onInsert: (markdown: string) => void;
  onUploading: (value: boolean) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const upload = useRef<{ controller: AbortController; files: File[] } | null>(null);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const uploadingCallback = useRef(onUploading);
  uploadingCallback.current = onUploading;
  useEffect(
    () => () => {
      upload.current?.controller.abort();
      uploadingCallback.current(false);
    },
    [projectId],
  );

  async function uploadFiles(files: File[], insert: (markdown: string) => void) {
    if (!files.length || disabled) return;
    if (upload.current) {
      upload.current.files.push(...files);
      return;
    }
    const links: string[] = [];
    const controller = new AbortController();
    upload.current = { controller, files };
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
          if (!controller.signal.aborted) links.push(result.markdown);
        } catch (err) {
          errors.push(`${file.name}：${err instanceof Error ? err.message : '上传失败'}`);
        }
      }
    } finally {
      if (upload.current?.controller === controller) upload.current = null;
      if (!controller.signal.aborted) {
        if (links.length) insert(links.join('\n\n'));
        setStatus('');
        setError(errors.join('、'));
        onUploading(false);
      }
    }
  }
  useImperativeHandle(disabled ? null : ref, () => uploadFiles);

  return (
    <div className="attachment-picker">
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-label="选择附件文件"
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = '';
          void uploadFiles(files, onInsert);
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
