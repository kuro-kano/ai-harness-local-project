import { isValidElement, memo, useContext, useMemo } from 'react';
import type { ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { SavedOutputsContext, linkSavedOutputs, savedPaths } from '@/lib/saved-output.ts';
import { CodeBlock } from './code-block.tsx';
import { SavedOutputChip } from './saved-output.tsx';

function Link({ href = '', children }: { href?: string; children?: ReactNode }) {
  const saved = useContext(SavedOutputsContext);
  if (saved && savedPaths(href, saved.sessionId)[0] === href) return <SavedOutputChip path={href} />;
  return (
    <a href={href} target="_blank" rel="noreferrer noopener">
      {children}
    </a>
  );
}

const components: Components = {
  pre({ children }) {
    if (!isValidElement<{ className?: string; children?: unknown }>(children)) return <pre className="code-block">{children}</pre>;
    const { className = '', children: code } = children.props;
    return <CodeBlock code={String(code ?? '').replace(/\n$/, '')} language={/language-(\S+)/.exec(className)?.[1]} />;
  },
  a: ({ href, children }) => <Link href={href}>{children}</Link>,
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

/** What one line of an agent's text may hold where only text can stand. Lists, headings and links lose their marks and keep their words. */
const INLINE = ['p', 'strong', 'em', 'del', 'code', 'br'];
const inline: Components = { p: ({ children }) => <>{children}</>, a: components.a };

/**
 * One line from an agent inside something else: a headline (`links`), or a button, which cannot hold a
 * link. Bold, italics and inline code stay.
 */
export const InlineMarkdown = memo(function InlineMarkdown({ text, links = false }: { text: string; links?: boolean }) {
  return (
    <span className="markdown-inline">
      <ReactMarkdown remarkPlugins={[remarkGfm]} allowedElements={links ? [...INLINE, 'a'] : INLINE} unwrapDisallowed components={inline}>
        {text}
      </ReactMarkdown>
    </span>
  );
});

/** Text from an agent. HTML in it is shown as text, not rendered. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const sessionId = useContext(SavedOutputsContext)?.sessionId;
  const rehypePlugins = useMemo(() => (sessionId ? [[linkSavedOutputs, sessionId] as [typeof linkSavedOutputs, string]] : []), [sessionId]);
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={rehypePlugins} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
});
