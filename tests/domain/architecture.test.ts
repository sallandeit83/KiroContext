import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

function collectTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      results.push(...collectTsFiles(full));
    } else if (full.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results;
}

describe('Clean Architecture boundary', () => {
  it('forbids vscode and node:* imports inside src/domain', () => {
    const domainDir = resolve(process.cwd(), 'src/domain');
    const files = collectTsFiles(domainDir);
    expect(files.length).toBeGreaterThan(0);

    const forbidden = /from\s+['"](vscode|node:[^'"]+|fs|path|os|child_process)['"]/;
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(content, `${file} must not import external runtime modules`).not.toMatch(forbidden);
    }
  });

  it.each([
    ['domain', /from\s+['"][./]*\/(application|infrastructure|webview)\/[^'"]*['"]/],
    ['infrastructure', /from\s+['"][./]*\/webview\/[^'"]*['"]/],
    ['application', /from\s+['"](vscode|node:[^'"]+|fs|path|os|child_process|[./]*\/(infrastructure|webview)\/[^'"]*)['"]/],
    ['webview', /^import(?!\s+type)[^;]*from\s+['"](vscode|node:[^'"]+|[./]*\/(infrastructure|application)\/[^'"]*)['"]/m],
  ])('keeps src/%s inside its layer', (layer, forbidden) => {
    const files = collectTsFiles(resolve(process.cwd(), 'src', layer));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(readFileSync(file, 'utf8'), `${file} crosses a layer boundary`).not.toMatch(forbidden);
    }
  });
});
