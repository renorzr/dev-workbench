import { useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, X } from 'lucide-react';
import { attachmentUrl } from '@workbench/shared/attachments';

type Image = { src: string; alt: string };
type Node = {
  tagName?: string;
  type: string;
  value?: string;
  children?: Node[];
  properties?: Record<string, unknown>;
};
const whitespace = (n: Node) => n.type === 'text' && !n.value?.trim();
export function pictures(node?: Node) {
  if (node?.tagName !== 'p') return [];
  const result: Image[] = [];
  for (const child of node.children ?? []) {
    if (whitespace(child) || child.tagName === 'br') continue;
    const src = child.properties?.src;
    if (
      child.tagName !== 'img' ||
      typeof src !== 'string' ||
      !(attachmentUrl(src) || src.startsWith('https://'))
    )
      return [];
    result.push({ src, alt: String(child.properties?.alt || '附件图片') });
  }
  return result;
}

// Merge only adjacent image paragraphs, leaving captions and prose in place.
export function groupPictures() {
  return (root: Node) => {
    if (!root.children) return;
    const nodes: Node[] = [];
    let previous: Node | undefined;
    for (const node of root.children) {
      if (pictures(node).length) {
        if (previous) {
          previous.children!.push(...node.children!);
          continue;
        }
        previous = node;
      } else if (!whitespace(node)) previous = undefined;
      nodes.push(node);
    }
    root.children = nodes;
  };
}

export function ImageGallery({ images }: { images: Image[] }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [index, setIndex] = useState(0);
  const current = images[index] ?? images[0];
  const step = (by: number) => setIndex((i) => (i + by + images.length) % images.length);
  const multiple = images.length > 1;
  return (
    <div className="chat-gallery">
      <div className={multiple ? 'chat-grid' : 'chat-single'}>
        {images.map(({ src, alt }, i) => (
          <button
            key={i}
            type="button"
            aria-label={'放大 ' + alt}
            onClick={() => {
              setIndex(i);
              dialog.current?.showModal();
            }}
          >
            <img src={src} alt={alt} loading="lazy" referrerPolicy="no-referrer" />
            {multiple && <span>{alt.replace(/\.(jpe?g|webp|png|gif)$/i, '')}</span>}
          </button>
        ))}
      </div>
      <dialog
        ref={dialog}
        className="chat-lightbox"
        aria-label="查看图片"
        onKeyDown={(e) => {
          if (e.key === 'ArrowLeft') step(-1);
          if (e.key === 'ArrowRight') step(1);
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) dialog.current?.close();
        }}
      >
        <header>
          <strong>{current.alt}</strong>
          <span>
            {index + 1} / {images.length}
          </span>
          <a href={current.src} target="_blank" rel="noopener noreferrer">
            原图
          </a>
          {attachmentUrl(current.src) && (
            <a href={current.src + '?download=1'} download aria-label="下载原图">
              <Download size={18} />
            </a>
          )}
          <button type="button" aria-label="关闭图片" onClick={() => dialog.current?.close()}>
            <X size={20} />
          </button>
        </header>
        <div>
          {multiple && (
            <button type="button" aria-label="上一张" onClick={() => step(-1)}>
              <ChevronLeft />
            </button>
          )}
          <img src={current.src} alt={current.alt} loading="lazy" referrerPolicy="no-referrer" />
          {multiple && (
            <button type="button" aria-label="下一张" onClick={() => step(1)}>
              <ChevronRight />
            </button>
          )}
        </div>
      </dialog>
    </div>
  );
}
