import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // Host-side tests run `activate()` against an in-memory VS Code
    alias: { vscode: resolve(__dirname, 'tests/support/fakeVscode.ts') },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    globals: false,
  },
});
