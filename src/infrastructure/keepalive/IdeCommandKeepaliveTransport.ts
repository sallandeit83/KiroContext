import type {
  KeepaliveSendResult,
  KeepaliveTransportPort,
} from '../../domain/ports/KeepaliveTransportPort';

export const KIRO_SEND_PROMPT_COMMAND = 'kiroAgent.sessions.sendPrompt';

export interface VsCodeCommandsLike {
  getCommands(filterInternal?: boolean): PromiseLike<string[]> | Promise<string[]>;
  executeCommand(command: string, ...rest: unknown[]): PromiseLike<unknown> | Promise<unknown>;
}

export class IdeCommandKeepaliveTransport implements KeepaliveTransportPort {
  public readonly mode = 'ide-command' as const;
  public readonly label = 'IDE 原生续温';
  public readonly hint =
    '通过 Kiro IDE 原生会话通道静默发送续温短句，共享当前会话视图且无额外进程开销';
  public readonly supportsAutoSend = true;

  private readonly timeoutMs: number;

  constructor(
    private readonly commands: VsCodeCommandsLike,
    timeoutMs = 15_000,
  ) {
    this.timeoutMs = Math.max(1000, timeoutMs);
  }

  async isAvailable(): Promise<boolean> {
    try {
      const list = await Promise.resolve(this.commands.getCommands(true));
      return Array.isArray(list) && list.includes(KIRO_SEND_PROMPT_COMMAND);
    } catch {
      return false;
    }
  }

  async send(sessionId: string, promptText: string): Promise<KeepaliveSendResult> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const execPromise = Promise.resolve(
        this.commands.executeCommand(KIRO_SEND_PROMPT_COMMAND, sessionId, promptText),
      );
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`IDE 续温调用超时（>${Math.round(this.timeoutMs / 1000)}s）`));
        }, this.timeoutMs);
      });

      await Promise.race([execPromise, timeoutPromise]);
      return {
        ok: true,
        mode: this.mode,
        message: '已通过 IDE 原生通道发送续温短句',
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        mode: this.mode,
        message: `IDE 原生通道发送失败：${msg}`,
      };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }
}
