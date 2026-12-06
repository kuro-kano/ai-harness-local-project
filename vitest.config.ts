import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const sharedSrc = fileURLToPath(new URL('./packages/shared/src/index.ts', import.meta.url));
const setup = fileURLToPath(new URL('./vitest.setup.ts', import.meta.url));

/** Node projects resolve @harness/shared from source, like `--conditions=@harness/source` in dev. */
const node = (name: string, dir: string) => ({
  resolve: { alias: { '@harness/shared': sharedSrc } },
  test: {
    name,
    root: fileURLToPath(new URL(`./${dir}`, import.meta.url)),
    include: ['test/**/*.test.ts'],
    environment: 'node',
    setupFiles: [setup],
  },
});

export default defineConfig({
  test: {
    projects: [
      node('shared', 'packages/shared'),
      node('app', 'apps/app'),
      node('runner', 'apps/runner'),
      './apps/web/vite.config.ts',
    ],
  },
});
