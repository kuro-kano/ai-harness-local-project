import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stringify } from 'yaml';
import { ollamaModelId } from '@harness/shared';

/** The seven agents of DESIGN.md "Agent เริ่มต้น". */
export const DEFAULT_AGENTS_DIR = fileURLToPath(new URL('../../assets/agents/', import.meta.url));

/** In local-helper's AGENT.md until a real model is known. It is in no list of models, so the agent shows a warning. */
export const LOCAL_MODEL_PLACEHOLDER = ollamaModelId('choose-a-model');

/**
 * Copies the default agents when agents/ holds no AGENT.md at all, so a deleted one does not
 * come back while others exist. Returns the names written.
 */
export function seedAgents(dir: string, localModel: string | null): string[] {
  mkdirSync(dir, { recursive: true });
  if (readdirSync(dir).some((name) => existsSync(path.join(dir, name, 'AGENT.md')))) return [];
  const names = readdirSync(DEFAULT_AGENTS_DIR);
  for (const name of names) {
    const content = readFileSync(path.join(DEFAULT_AGENTS_DIR, name, 'AGENT.md'), 'utf8');
    mkdirSync(path.join(dir, name), { recursive: true });
    writeFileSync(
      path.join(dir, name, 'AGENT.md'),
      content.replace(LOCAL_MODEL_PLACEHOLDER, () => stringify(localModel ?? LOCAL_MODEL_PLACEHOLDER).trim()),
      'utf8',
    );
  }
  return names;
}
