import { describe, expect, it, vi } from 'vitest';
import {
  IdeCommandKeepaliveTransport,
  KIRO_SEND_PROMPT_COMMAND,
  type VsCodeCommandsLike,
} from '../../src/infrastructure/keepalive/IdeCommandKeepaliveTransport';

describe('IdeCommandKeepaliveTransport', () => {
  it('reports available only when kiroAgent.sessions.sendPrompt is registered', async () => {
    const withCmd: VsCodeCommandsLike = {
      getCommands: vi.fn(async () => ['other.cmd', KIRO_SEND_PROMPT_COMMAND]),
      executeCommand: vi.fn(async () => undefined),
    };
    const withoutCmd: VsCodeCommandsLike = {
      getCommands: vi.fn(async () => ['other.cmd']),
      executeCommand: vi.fn(async () => undefined),
    };

    expect(await new IdeCommandKeepaliveTransport(withCmd).isAvailable()).toBe(true);
    expect(await new IdeCommandKeepaliveTransport(withoutCmd).isAvailable()).toBe(false);
  });

  it('invokes kiroAgent.sessions.sendPrompt with sessionId and promptText on send', async () => {
    const executeCommand = vi.fn(async () => undefined);
    const transport = new IdeCommandKeepaliveTransport({
      getCommands: vi.fn(async () => [KIRO_SEND_PROMPT_COMMAND]),
      executeCommand,
    });

    expect(transport.label).toBe('');
    const result = await transport.send('sess_abc', '仅回复 OK');
    expect(result.ok).toBe(true);
    expect(result.mode).toBe('ide-command');
    expect(executeCommand).toHaveBeenCalledWith(KIRO_SEND_PROMPT_COMMAND, 'sess_abc', '仅回复 OK');
  });

  it('returns ok=false cleanly when executeCommand throws or rejects', async () => {
    const transport = new IdeCommandKeepaliveTransport({
      getCommands: vi.fn(async () => [KIRO_SEND_PROMPT_COMMAND]),
      executeCommand: vi.fn(async () => {
        throw new Error('session busy');
      }),
    });

    const result = await transport.send('sess_abc', '仅回复 OK');
    expect(result.ok).toBe(false);
    expect(result.mode).toBe('ide-command');
    expect(result.message).toContain('session busy');
  });
});
