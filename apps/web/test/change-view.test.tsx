import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ChangeView, changeCount } from '@/components/change-view.tsx';
import type { Change } from '@/lib/tools.ts';

const change = (isNew: boolean): Change => ({
  isNew,
  lines: [
    { type: 'hunk', text: '@@ -1,2 +1,2 @@' },
    { type: 'context', text: 'same' },
    { type: 'del', text: '- old' },
    { type: 'add', text: '+ new' },
    { type: 'add', text: '' },
  ],
});
function show(c: Change) {
  const { container } = render(<ChangeView {...c} />);
  return (type: string) => container.querySelector<HTMLElement>(`[data-line="${type}"]`)!;
}

describe('ChangeView', () => {
  it('tints changed lines and gives them a sign', () => {
    const line = show(change(false));
    expect(line('add')).toHaveClass('bg-diff-add-bg', 'text-ink');
    expect(line('del')).toHaveClass('bg-diff-del-bg', 'text-ink');
    expect(line('context').className + line('hunk').className).not.toContain('bg-');
    expect(['add', 'del', 'context', 'hunk'].map((t) => line(t).querySelector('[data-sign]')!.textContent)).toEqual(['+', '-', '', '']);
    expect(line('add').querySelector('[data-sign]')).toHaveClass('text-diff-add-sign');
    expect(line('del').querySelector('[data-sign]')).toHaveClass('text-diff-del-sign');
  });

  it('gives a new file signs without a tint', () => {
    const line = show(change(true));
    expect(line('add').className).not.toContain('bg-');
    expect(line('add').querySelector('[data-sign]')).toHaveTextContent('+');
  });

  it('leaves signs and hunk headers out of a copy, and only those', () => {
    const { container } = render(<ChangeView {...change(false)} />);
    container.querySelectorAll('.select-none').forEach((e) => e.remove());
    expect(container.textContent).toBe('same\n- old\n+ new\n\n');
  });

  it('wraps prose when asked, and only then', () => {
    const pre = (wrap?: boolean) => render(<ChangeView {...change(false)} wrap={wrap} />).container.querySelector('pre')!;
    expect(pre(true)).toHaveClass('whitespace-pre-wrap');
    expect(pre(true).querySelector('code')).not.toHaveClass('w-max');
    expect(pre()).not.toHaveClass('whitespace-pre-wrap');
    expect(pre().querySelector('code')).toHaveClass('w-max');
  });

  it('counts changed lines only', () => {
    expect(changeCount([change(false), change(true)])).toBe('+4 −2');
  });
});
