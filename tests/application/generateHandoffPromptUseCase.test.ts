import { describe, expect, it } from 'vitest';
import { GenerateHandoffPromptUseCase } from '../../src/application/GenerateHandoffPromptUseCase';
import type { ClipboardPort } from '../../src/domain/ports/ClipboardPort';
import type { SessionSummary } from '../../src/domain/models/SessionSnapshot';

class FakeClipboard implements ClipboardPort {
  public lastCopied = '';
  async writeText(text: string): Promise<void> {
    this.lastCopied = text;
  }
}

const SESSION: SessionSummary = {
  id: 'sess_demo',
  workspaceHash: 'ws',
  title: 'Demo',
  modelId: 'claude-opus-5.5',
  modelDisplay: 'Claude Opus 5.5',
  workspacePaths: ['d:\\Work\\Demo'],
  status: 'active',
  createdAt: '2026-12-01T00:00:00.000Z',
  lastModifiedAt: '2026-12-01T01:00:00.000Z',
  sessionDir: 'd:/tmp/demo',
};

describe('GenerateHandoffPromptUseCase', () => {
  it('generates and copies warm or cold handoff prompt via ClipboardPort', async () => {
    const clipboard = new FakeClipboard();
    const useCase = new GenerateHandoffPromptUseCase(clipboard);

    const warmDraft = await useCase.copyWarm({ session: SESSION, outputPath: 'doc/next.md' });
    expect(clipboard.lastCopied).toBe(warmDraft.prompt);
    expect(clipboard.lastCopied).toContain('doc/next.md');

    const coldDraft = await useCase.copyCold({
      session: SESSION,
      events: [{ type: 'user', timestampMs: 1, content: '修复登录逻辑', chars: 6, cjkChars: 6 }],
      modifiedFiles: ['src/auth.ts'],
      maxChars: 2500,
    });
    expect(clipboard.lastCopied).toBe(coldDraft.prompt);
    expect(clipboard.lastCopied).toContain('修复登录逻辑');
  });
});
