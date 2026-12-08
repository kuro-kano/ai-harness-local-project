/// <reference types="vitest/config" />
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const APP_URL = 'http://127.0.0.1:3000';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      // Source in dev and tests, so changes in shared need no build step.
      '@harness/shared': fileURLToPath(new URL('../../packages/shared/src/index.ts', import.meta.url)),
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    // No changeOrigin: the browser's Host (localhost:5173) reaches app unchanged, so
    // app's Origin check compares http://localhost:5173 with itself and passes.
    proxy: {
      '/api': { target: APP_URL },
      '/ws': { target: APP_URL, ws: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    // Vite would put small fonts into the CSS as data: URLs, which `font-src 'self'` blocks.
    assetsInlineLimit: (file) => (/\.(woff2?|ttf)$/.test(file) ? false : undefined),
  },
  test: {
    name: 'web',
    environment: 'jsdom',
    include: ['test/**/*.test.{ts,tsx}'],
    setupFiles: [fileURLToPath(new URL('../../vitest.setup.ts', import.meta.url)), './test/setup.ts'],
  },
});
