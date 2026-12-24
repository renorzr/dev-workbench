import { memo } from 'react';
import { ImageGallery, pictures, groupPictures } from './ImageGallery';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { attachmentUrl } from '@workbench/shared/attachments';

const remarkPlugins = [remarkGfm];

function mediaType(path: string) {
  if (/\.(mp4|webm|m4v)$/i.test(path)) return 'video';
  if (/\.(mp3|wav|ogg|oga)$/i.test(path)) return 'audio';
  return null;
}

const rehypePlugins = [groupPictures];
const components: Components = {
  p: ({ node, children }) => {
    const images = pictures(node);
    return images.length ? <ImageGallery images={images} /> : <p>{children}</p>;
  },
  a: ({ href, children }) => {
    const attachment = href && attachmentUrl(href);
    if (attachment) {
      const type = mediaType(attachment[3]!);
      const download = (
        <a href={href + '?download=1'} download>
          {children}
        </a>
      );
      if (!type) return download;
      // A span can render inside Markdown paragraphs without invalid HTML.
      return (
        <span className="inline-attachment">
          {type === 'audio' ? (
            <audio controls preload="none" src={href} />
          ) : (
            <video controls playsInline preload="none" src={href} />
          )}
          {download}
        </span>
      );
    }
    return href?.startsWith('/') ? (
      <code title={href}>{children}</code>
    ) : (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
  img: ({ src, alt }) => {
    const usable = src && (attachmentUrl(src) || src.startsWith('https://'));
    if (!usable) return <span>{alt || '图片'}</span>;
    return (
      <a href={src} target="_blank" rel="noopener noreferrer" className="inline-attachment">
        <img src={src} alt={alt || '附件图片'} loading="lazy" referrerPolicy="no-referrer" />
      </a>
    );
  },
  table: ({ children }) => (
    <div className="markdown-table" role="region" aria-label="Markdown 表格" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
};

export const RenderMarkdown = memo(function RenderMarkdown({
  text,
  className = '',
}: {
  text: string;
  className?: string;
}) {
  return (
    <div className={`markdown ${className}`.trim()}>
      <Markdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components}>
        {text}
      </Markdown>
    </div>
  );
});
