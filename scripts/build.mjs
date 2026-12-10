import { build } from 'esbuild';
import { copyFile, cp, mkdir, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = resolve(rootDir, 'dist');
const vendorMcpDir = resolve(rootDir, 'vendor', 'mcp');
const distMcpDir = resolve(distDir, 'mcp');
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

async function syncBundledMcpAssets() {
  await rm(distMcpDir, { recursive: true, force: true });
  await cp(vendorMcpDir, distMcpDir, { recursive: true });
}

await Promise.all([
  build(extensionOptions),
  build(webviewOptions),
  copyFile(
    resolve(rootDir, 'src/webview/styles.css'),
    resolve(distDir, 'webview.css'),
  ),
  syncBundledMcpAssets(),
]);

console.log('[KiroContext] Built dist/extension.js, dist/webview.js, dist/webview.css, dist/mcp/**');
