import { isValidElement, memo } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CodeBlock } from './code-block.tsx';

const components: Components = {
  pre({ children }) {
    if (!isValidElement<{ className?: string; children?: unknown }>(children)) return <pre className="code-block">{children}</pre>;
    const { className = '', children: code } = children.props;
    return <CodeBlock code={String(code ?? '').replace(/\n$/, '')} language={/language-(\S+)/.exec(className)?.[1]} />;
  },
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  ),
  // The agent chooses the address, so the picture is only fetched when the user opens it.
  img: ({ src, alt }) => (
    <a href={typeof src === 'string' ? src : undefined} target="_blank" rel="noreferrer noopener">
      {alt || 'รูปภาพ'}
    </a>
  ),
  table: ({ children }) => (
    <div className="overflow-x-auto">
      <table>{children}</table>
    </div>
  ),
};

/** Text from an agent. HTML in it is shown as text, not rendered. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
