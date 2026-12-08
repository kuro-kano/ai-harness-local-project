import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Markdown } from '@/components/markdown.tsx';
import { languageOf } from '@/lib/highlight.ts';

describe('code in the transcript', () => {
  // The production CSP has no 'wasm-unsafe-eval', so Shiki has to work without it.
  const wasm = Object.getOwnPropertyDescriptor(globalThis, 'WebAssembly')!;
  beforeEach(() => void Reflect.deleteProperty(globalThis, 'WebAssembly'));
  afterEach(() => void Object.defineProperty(globalThis, 'WebAssembly', wasm));

  it('is highlighted without WebAssembly, with a colour for each theme', async () => {
    expect('WebAssembly' in globalThis).toBe(false);
    const source = "const name: string = 'x';\nexport { name };";
    const { container } = render(<Markdown text={`\`\`\`ts\n${source}\n\`\`\``} />);
    const code = container.querySelector('code')!;
    expect(code).toHaveTextContent("const name: string = 'x';");
    await waitFor(() => expect(code).toHaveAttribute('data-highlighted'), { timeout: 10_000 });
    expect(code.textContent).toBe(source);
    const styles = [...code.querySelectorAll<HTMLElement>('.token')].map((t) => t.style.getPropertyValue('--shiki-light') + t.style.getPropertyValue('--shiki-dark'));
    expect(new Set(styles).size).toBeGreaterThan(2);
    expect(styles.every((s) => /^#\w+#\w+$/.test(s))).toBe(true);
  }, 15_000);

  it('knows short names, and leaves an unknown language plain', () => {
    expect(['ts', 'SH', 'yml', 'constructor', 'brainfuck'].map(languageOf)).toEqual(['typescript', 'bash', 'yaml', null, null]);
    const { container } = render(<Markdown text={'```brainfuck\n+++\n```'} />);
    expect(container.querySelector('code')).toHaveTextContent('+++');
  });
});

describe('text from an agent', () => {
  it('renders no HTML, loads no picture and opens links in a new tab', () => {
    const { container } = render(<Markdown text={'<img src=x onerror=alert(1)> ![chart](https://example.com/a.png) [docs](https://example.com) [bad](javascript:alert(1))'} />);
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByRole('link', { name: 'chart' })).toHaveAttribute('href', 'https://example.com/a.png');
    expect(screen.getByRole('link', { name: 'docs' })).toHaveAttribute('rel', 'noreferrer noopener');
    expect(screen.getByText('bad').getAttribute('href') ?? '').not.toContain('javascript');
  });
});
