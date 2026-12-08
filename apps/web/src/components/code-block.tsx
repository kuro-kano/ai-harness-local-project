import { useEffect, useMemo, useState } from 'react';
import { languageOf, loadLanguage, tokenize } from '@/lib/highlight.ts';
import { cn } from '@/lib/utils.ts';

/** Code with colours once its language has loaded. React elements, so no HTML string is ever inserted. */
export function CodeBlock({ code, language: name, className }: { code: string; language?: string; className?: string }) {
  const language = name ? languageOf(name) : null;
  const [loaded, setLoaded] = useState(0);
  useEffect(() => {
    if (!language) return;
    let current = true;
    loadLanguage(language).then(
      () => current && setLoaded((n) => n + 1),
      // Plain code is still readable.
      (error: unknown) => console.warn('cannot highlight', language, error),
    );
    return () => {
      current = false;
    };
  }, [language]);
  // `loaded` is the signal that tokenize() has an answer now.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const lines = useMemo(() => (language ? tokenize(code, language) : null), [code, language, loaded]);

  return (
    <pre tabIndex={0} className={cn('code-block', className)}>
      <code data-language={language ?? undefined} data-highlighted={lines ? '' : undefined}>
        {lines
          ? lines.map((tokens, i) => (
              <span key={i}>
                {tokens.map((token, j) => (
                  <span key={j} className="token" style={token.htmlStyle}>
                    {token.content}
                  </span>
                ))}
                {i < lines.length - 1 ? '\n' : null}
              </span>
            ))
          : code}
      </code>
    </pre>
  );
}
