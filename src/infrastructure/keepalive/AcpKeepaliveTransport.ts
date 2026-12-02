import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  KeepaliveSendResult,
  KeepaliveTransportPort,
} from '../../domain/ports/KeepaliveTransportPort';

export interface AcpPromptRequest {
  readonly sessionId: string;
  readonly promptText: string;
  readonly cwd: string;
}

export interface AcpPromptRunnerResult {
  readonly ok: boolean;
  readonly message: string;
}

export interface AcpPromptRunner {
  isCliAvailable(): Promise<boolean>;
  sendPromptV3(request: AcpPromptRequest): Promise<AcpPromptRunnerResult>;
}

export interface AcpKeepaliveOptions {
  readonly kiroHome?: string;
  readonly cwd?: string;
  readonly cliPath?: string;
  readonly timeoutMs?: number;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly runner?: AcpPromptRunner;
}

interface LeaseRecord {
  readonly pid?: number;
  readonly clientName?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getOwn<T = unknown>(obj: Record<string, unknown>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? (obj[key] as T) : undefined;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export class DefaultAcpV3Runner implements AcpPromptRunner {
  private readonly cliPath: string;
  private readonly timeoutMs: number;

  constructor(cliPath = 'kiro-cli', timeoutMs = 30_000) {
    this.cliPath = cliPath;
    this.timeoutMs = Math.max(3000, timeoutMs);
  }

  async isCliAvailable(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      execFile(this.cliPath, ['--version'], { timeout: 3000 }, (err) => {
        resolve(!err);
      });
    });
  }

  async sendPromptV3(request: AcpPromptRequest): Promise<AcpPromptRunnerResult> {
    return new Promise<AcpPromptRunnerResult>((resolve) => {
      const child = spawn(this.cliPath, ['acp', '--agent-engine', 'v3'], {
        cwd: request.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let settled = false;
      let stdoutBuf = '';
      let stderrBuf = '';
      let stage: 'init' | 'load' | 'prompt' = 'init';

      const finish = (result: AcpPromptRunnerResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        try {
          child.stdin.end();
        } catch {
          // ignore
        }
        try {
          child.kill();
        } catch {
          // ignore
        }
        resolve(result);
      };

      const sendRpc = (payload: Record<string, unknown>): void => {
        if (!child.stdin.writable) {
          return;
        }
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      };

      const timer = setTimeout(() => {
        finish({
          ok: false,
          message: `ACP v3 续温超时（>${Math.round(this.timeoutMs / 1000)}s）`,
        });
      }, this.timeoutMs);

      child.on('error', (err) => {
        finish({ ok: false, message: `启动 kiro-cli 失败：${err.message}` });
      });

      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 2000) {
          stderrBuf = stderrBuf.slice(-2000);
        }
      });

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? '';

        for (const rawLine of lines) {
          const trimmed = rawLine.trim();
          if (!trimmed) {
            continue;
          }
          let msg: unknown;
          try {
            msg = JSON.parse(trimmed);
          } catch {
            continue;
          }
          if (!isRecord(msg)) {
            continue;
          }
          const id = getOwn<number>(msg, 'id');
          if (typeof id !== 'number') {
            continue;
          }
          const errorObj = getOwn<Record<string, unknown>>(msg, 'error');
          if (isRecord(errorObj)) {
            const errMsg = getOwn<string>(errorObj, 'message') ?? 'ACP 返回未知错误';
            finish({ ok: false, message: `ACP v3 错误（阶段 ${stage}）：${errMsg}` });
            return;
          }

          if (id === 1 && stage === 'init') {
            stage = 'load';
            sendRpc({
              jsonrpc: '2.0',
              id: 2,
              method: 'session/load',
              params: {
                sessionId: request.sessionId,
                cwd: request.cwd,
                mcpServers: [],
              },
            });
          } else if (id === 2 && stage === 'load') {
            stage = 'prompt';
            sendRpc({
              jsonrpc: '2.0',
              id: 3,
              method: 'session/prompt',
              params: {
                sessionId: request.sessionId,
                prompt: [{ type: 'text', text: request.promptText }],
              },
            });
          } else if (id === 3 && stage === 'prompt') {
            finish({ ok: true, message: '已通过 ACP v3 通道发送续温短句' });
            return;
          }
        }
      });

      child.on('exit', (code) => {
        if (!settled) {
          const detail = stderrBuf.trim().slice(0, 160);
          finish({
            ok: false,
            message: `ACP v3 进程提前退出（code=${String(code)}）${detail ? `: ${detail}` : ''}`,
          });
        }
      });

      sendRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'kiro-context', version: '0.1.0' },
        },
      });
    });
  }
}

export class AcpKeepaliveTransport implements KeepaliveTransportPort {
  public readonly mode = 'acp-v3' as const;
  public readonly label = 'ACP v3 续温';
  public readonly hint =
    '通过 kiro-cli acp (v3) 发送续温短句；发送前自动校验 IDE 会话租约，避免并发写冲突';
  public readonly supportsAutoSend = true;

  private readonly kiroHome: string;
  private readonly cwdProvider: () => string;
  private readonly isPidAlive: (pid: number) => boolean;
  private readonly runner: AcpPromptRunner;

  constructor(options: AcpKeepaliveOptions & { readonly cwdProvider?: () => string } = {}) {
    this.kiroHome = options.kiroHome?.trim() ? options.kiroHome.trim() : join(homedir(), '.kiro');
    this.cwdProvider = options.cwdProvider ?? (() => options.cwd ?? process.cwd());
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
    this.runner =
      options.runner ?? new DefaultAcpV3Runner(options.cliPath ?? 'kiro-cli', options.timeoutMs);
  }

  async isAvailable(): Promise<boolean> {
    try {
      return await this.runner.isCliAvailable();
    } catch {
      return false;
    }
  }

  async send(sessionId: string, promptText: string): Promise<KeepaliveSendResult> {
    const leaseGuard = await this.checkActiveIdeLease(sessionId);
    if (leaseGuard) {
      return {
        ok: false,
        mode: this.mode,
        message: leaseGuard,
      };
    }

    try {
      const res = await this.runner.sendPromptV3({
        sessionId,
        promptText,
        cwd: this.cwdProvider(),
      });
      return {
        ok: res.ok,
        mode: this.mode,
        message: res.message,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        mode: this.mode,
        message: `ACP v3 发送失败：${msg}`,
      };
    }
  }

  private async checkActiveIdeLease(sessionId: string): Promise<string | null> {
    const leasePath = join(this.kiroHome, 'session-leases', `${sessionId}.lease`);
    let raw: string;
    try {
      raw = await readFile(leasePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        return null;
      }
      return `无法读取会话租约文件，已拒绝 ACP 跨进程写入以防冲突`;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return '会话租约文件格式异常，已拒绝 ACP 跨进程写入以防冲突';
    }

    if (!isRecord(parsed)) {
      return null;
    }

    const lease: LeaseRecord = {
      pid: typeof getOwn(parsed, 'pid') === 'number' ? getOwn<number>(parsed, 'pid') : undefined,
      clientName:
        typeof getOwn(parsed, 'clientName') === 'string'
          ? getOwn<string>(parsed, 'clientName')
          : undefined,
    };

    const isIdeClient =
      typeof lease.clientName === 'string' && lease.clientName.toLowerCase().includes('kiro-ide');
    if (isIdeClient && typeof lease.pid === 'number' && this.isPidAlive(lease.pid)) {
      return `检测到 Kiro IDE 正在持有该会话租约（PID ${lease.pid}），已拒绝 ACP 跨进程写入以避免冲突`;
    }

    return null;
  }
}
