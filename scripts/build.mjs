import { build } from 'esbuild';
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = resolve(rootDir, 'dist');
const isWatch = process.argv.includes('--watch');

await mkdir(distDir, { recursive: true });

const extensionOptions = {
  entryPoints: [resolve(rootDir, 'src/extension.ts')],
  outfile: resolve(distDir, 'extension.js'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
  sourcemap: true,
  minify: !isWatch,
};

const webviewOptions = {
  entryPoints: [resolve(rootDir, 'src/webview/main.ts')],
  outfile: resolve(distDir, 'webview.js'),
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  sourcemap: true,
  minify: !isWatch,
};

await Promise.all([
  build(extensionOptions),
  build(webviewOptions),
  copyFile(
    resolve(rootDir, 'src/webview/styles.css'),
    resolve(distDir, 'webview.css'),
  ),
]);

console.log('[KiroContext] Built dist/extension.js, dist/webview.js, dist/webview.css');
