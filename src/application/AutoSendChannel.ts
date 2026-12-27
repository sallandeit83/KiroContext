import type {
  KeepaliveSendResult,
  KeepaliveTransportPort,
} from '../domain/ports/KeepaliveTransportPort';

/** Outcome of switching an automatic sender on or off. */
export interface EnableResult {
  readonly ok: boolean;
  readonly reason?: string;
}

async function canAutoSend(transport: KeepaliveTransportPort): Promise<boolean> {
  if (!transport.supportsAutoSend) {
    return false;
  }
  try {
    return await transport.isAvailable();
  } catch {
    return false;
  }
}

/** Priority-ordered transports that can post a prompt without user action. */
export class AutoSendChannel {
  private current: KeepaliveTransportPort | null = null;

  constructor(private transports: readonly KeepaliveTransportPort[]) {}

  /** Swaps in rebuilt transports; the last working one stays reported until the next probe. */
  use(transports: readonly KeepaliveTransportPort[]): void {
    this.transports = transports;
  }

  /** The transport last seen working; null until probed or when none is usable. */
  get active(): KeepaliveTransportPort | null {
    return this.current;
  }

  async probe(): Promise<void> {
    for (const transport of this.transports) {
      if (await canAutoSend(transport)) {
        this.current = transport;
        return;
      }
    }
    this.current = null;
  }

  /** Tries each usable transport in order and reports the first failure if all fail. */
  async send(
    sessionId: string,
    promptText: string,
    unavailableMessage: string,
  ): Promise<KeepaliveSendResult> {
    let firstFailure: KeepaliveSendResult | null = null;

    for (const transport of this.transports) {
      if (!(await canAutoSend(transport))) {
        continue;
      }
      let result: KeepaliveSendResult;
      try {
        result = await transport.send(sessionId, promptText);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        result = { ok: false, mode: transport.mode, message };
      }
      if (result.ok) {
        this.current = transport;
        return result;
      }
      firstFailure ??= result;
    }

    if (firstFailure) {
      return firstFailure;
    }
    this.current = null;
    return { ok: false, mode: 'alert-fallback', message: unavailableMessage };
  }
}
