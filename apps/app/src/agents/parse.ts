import matter from 'gray-matter';
import { LineCounter, isMap, isNode, isScalar, isSeq, parseDocument } from 'yaml';
import type { Document } from 'yaml';
import type { z } from 'zod';
import { AgentFrontmatter } from '@harness/shared';
import type { AgentIssue } from '@harness/shared';

export type ParsedAgent = {
  /** False when the front matter is no YAML that can be read, whatever its fields are. */
  readable: boolean;
  /** Null when the front matter cannot be read or a field is invalid. */
  frontmatter: AgentFrontmatter | null;
  /** The instructions: everything after the front matter, trimmed. */
  body: string;
  /** Any of these makes the agent unusable for new sessions. */
  errors: AgentIssue[];
  /** 1-based line of a front matter field (or of one item of its list). */
  lineOf: (path: readonly PropertyKey[]) => number | null;
};

const issue = (message: string, line: number | null): AgentIssue => ({ severity: 'error', message, line });

/** Reads one AGENT.md. `folder` is the name of its folder, which `name` must repeat. Never throws. */
export function parseAgent(folder: string, content: string): ParsedAgent {
  const failed = (...errors: AgentIssue[]): ParsedAgent => ({ readable: false, frontmatter: null, body: '', errors, lineOf: () => null });

  const opening = /^\uFEFF?---(?!-)([^\r\n]*)/.exec(content);
  if (!opening) return failed(issue('The file must start with front matter between two "---" lines.', 1));
  // gray-matter picks an engine from this word, and its JavaScript engine runs the block as code.
  if (!/^\s*(ya?ml)?\s*$/i.test(opening[1]!)) return failed(issue('Only YAML front matter is accepted.', 1));
  if (!content.includes('\n---')) return failed(issue('The front matter has no closing "---" line.', 1));

  const lines = new LineCounter();
  let doc: Document | undefined;
  // The block starts right after the opening "---", so its line numbers are those of the file.
  const file = matter(content, {
    language: 'yaml',
    engines: {
      yaml: (text: string) => {
        // The closing line took the last "\n" with it, which would leave a bare "\r" in a CRLF file.
        doc = parseDocument(`${text}\n`, { lineCounter: lines, prettyErrors: false });
        return {};
      },
      javascript: () => {
        throw new Error('JavaScript front matter is turned off');
      },
    },
  });
  if (!doc) return failed(issue('The front matter is empty.', 1));

  const syntax = [...doc.errors, ...doc.warnings];
  if (syntax.length > 0) return failed(...syntax.map((e) => issue(`Invalid YAML: ${e.message}`, lines.linePos(e.pos[0]).line)));
  let data: unknown;
  try {
    data = doc.toJS();
  } catch (error) {
    return failed(issue(`Invalid YAML: ${error instanceof Error ? error.message : String(error)}`, null));
  }
  if (!isMap(doc.contents)) return failed(issue('The front matter must be a list of "field: value" lines.', 1));

  const lineOf = fieldLines(doc, lines);
  const body = file.content.trim();
  const parsed = AgentFrontmatter.safeParse(data);
  const errors = parsed.success ? [] : parsed.error.issues.flatMap((i) => fieldErrors(i, data, lineOf));
  if (parsed.success && parsed.data.name !== folder) {
    errors.push(issue(`name: "${parsed.data.name}" is not the name of its folder, "${folder}".`, lineOf(['name'])));
  }
  if (body === '') errors.push(issue('There are no instructions after the front matter.', null));
  return { readable: true, frontmatter: parsed.success ? parsed.data : null, body, errors, lineOf };
}

function fieldErrors(problem: z.core.$ZodIssue, data: unknown, lineOf: ParsedAgent['lineOf']): AgentIssue[] {
  if (problem.code === 'unrecognized_keys') return problem.keys.map((key) => issue(`${key}: unknown field.`, lineOf([key])));
  const field = problem.path.join('.');
  const value = problem.path.reduce<unknown>((v, key) => (v as Record<PropertyKey, unknown> | null | undefined)?.[key], data);
  // Rules of our own (custom) already say what is missing; Zod only says "received undefined".
  if (value === undefined && problem.code !== 'custom') return [issue(`${field}: missing.`, null)];
  return [issue(`${field}: ${problem.message}`, lineOf(problem.path))];
}

function fieldLines(doc: Document, lines: LineCounter): ParsedAgent['lineOf'] {
  return (path) => {
    // The item itself, or else the closest field around it.
    for (let depth = path.length; depth > 0; depth--) {
      const parent = depth === 1 ? doc.contents : doc.getIn(path.slice(0, depth - 1), true);
      const key = path[depth - 1];
      const node = isMap(parent)
        ? parent.items.find((pair) => isScalar(pair.key) && pair.key.value === key)?.key
        : isSeq(parent)
          ? parent.items[Number(key)]
          : undefined;
      if (isNode(node) && node.range) return lines.linePos(node.range[0]).line;
    }
    return null;
  };
}
