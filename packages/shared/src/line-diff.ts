/**
 * A line of a diff, with the type names the Task view's diff already draws (DESIGN.md "แถว tool
 * และ diff"): `context` is unchanged, `del` is only in the old text, `add` only in the new one.
 */
export type LineDiff = { type: 'context' | 'add' | 'del'; text: string };

/** Above this many cells of the comparison table the changed middle is shown as removed, then added. */
const MAX_CELLS = 1_000_000;

const linesOf = (text: string) => (text === '' ? [] : text.replace(/\r\n/gu, '\n').replace(/\n$/u, '').split('\n'));

/**
 * The line diff of two texts, for prompts and briefs in plan revisions. Lines both texts share at
 * the start and the end are context; in between, the longest common subsequence. Within a changed
 * block, removed lines come before added ones.
 */
export function diffLines(before: string, after: string): LineDiff[] {
  const a = linesOf(before);
  const b = linesOf(after);
  const most = Math.min(a.length, b.length);
  let head = 0;
  while (head < most && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < most - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;

  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const context = (lines: string[]) => lines.map((text): LineDiff => ({ type: 'context', text }));
  return [...context(a.slice(0, head)), ...middle(midA, midB), ...context(a.slice(a.length - tail))];
}

function middle(a: string[], b: string[]): LineDiff[] {
  const n = a.length;
  const m = b.length;
  const del = (text: string): LineDiff => ({ type: 'del', text });
  const add = (text: string): LineDiff => ({ type: 'add', text });
  if (n === 0 || m === 0 || (n + 1) * (m + 1) > MAX_CELLS) return [...a.map(del), ...b.map(add)];

  // lcs[i * (m + 1) + j]: the longest common subsequence of a[i..] and b[j..].
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] = a[i] === b[j] ? lcs[(i + 1) * width + j + 1]! + 1 : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
    }
  }

  const out: LineDiff[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'context', text: a[i]! });
      i++;
      j++;
    } else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) {
      out.push(del(a[i++]!));
    } else {
      out.push(add(b[j++]!));
    }
  }
  while (i < n) out.push(del(a[i++]!));
  while (j < m) out.push(add(b[j++]!));
  return out;
}
