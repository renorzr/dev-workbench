import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

const remarkPlugins = [remarkGfm];
const components: Components = {
  a: ({ href, children }) =>
    href?.startsWith('/') ? (
      <code title={href}>{children}</code>
    ) : (
      <a href={href} target="_blank" rel="noreferrer">
        {children}
      </a>
    ),
  table: ({ children }) => (
    <div className="markdown-table" role="region" aria-label="Markdown 表格" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
};

export function RenderMarkdown({ text, className = '' }: { text: string; className?: string }) {
  return (
    <div className={`markdown ${className}`.trim()}>
      <Markdown remarkPlugins={remarkPlugins} components={components}>
        {text}
      </Markdown>
    </div>
  );
}
