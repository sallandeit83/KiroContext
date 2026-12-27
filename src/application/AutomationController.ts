/** Keepalive and auto-continue together, including which of the two may act. */
import type { ParsedSessionEvent } from '../domain/models/SessionSnapshot';
import { resolveLiveActivityPhase, type TurnMetric } from '../domain/models/TurnMetric';
import type { KeepaliveTransportPort } from '../domain/ports/KeepaliveTransportPort';
import { AutoRetryPolicy } from '../domain/services/AutoRetryPolicy';
import { InterruptionDetector } from '../domain/services/InterruptionDetector';
import { KeepalivePolicy } from '../domain/services/KeepalivePolicy';
import { AutoRetryCoordinator, type AutoRetryTickResult } from './AutoRetryCoordinator';
import { AutoSendChannel } from './AutoSendChannel';
import { KeepaliveCoordinator, type KeepaliveTickResult } from './KeepaliveCoordinator';
import type { SessionMonitorState } from './MonitorActiveSessionUseCase';
import { warningNotice, type Notice } from './Notice';

export interface AutomationSettings {
  readonly keepaliveLeadSec: number;
  readonly keepaliveMaxCount: number;
  readonly keepalivePromptText: string;
  readonly autoRetryMaxCount: number;
  readonly autoRetryDelaySec: number;
  readonly autoRetryPromptText: string;
}

export interface AutomationTransports {
  /** Priority order. */
  readonly auto: readonly KeepaliveTransportPort[];
  readonly alert: KeepaliveTransportPort;
}

export interface AutomationTickInput {
  readonly sessionId: string;
  readonly sessionStatus: string;
  readonly monitor: SessionMonitorState;
  readonly nowMs: number;
}

export class AutomationController {
  readonly keepalive: KeepaliveCoordinator;
  readonly autoRetry: AutoRetryCoordinator;
  private readonly channel: AutoSendChannel;
  private readonly interruptionDetector = new InterruptionDetector();

  constructor(
    private settings: AutomationSettings,
    transports: AutomationTransports,
  ) {
    this.channel = new AutoSendChannel(transports.auto);
    this.keepalive = new KeepaliveCoordinator(
      new KeepalivePolicy({ maxCount: settings.keepaliveMaxCount, leadSec: settings.keepaliveLeadSec }),
      this.channel,
      transports.alert,
    );
    this.autoRetry = new AutoRetryCoordinator(
      new AutoRetryPolicy({
        maxRetries: settings.autoRetryMaxCount,
        delaySec: settings.autoRetryDelaySec,
        defaultEnabled: true,
      }),
      this.channel,
    );
  }

  get prompts(): { readonly keepalive: string; readonly autoRetry: string } {
    return { keepalive: this.settings.keepalivePromptText, autoRetry: this.settings.autoRetryPromptText };
  }

  /** Applies changed settings; counts, switches and an in-flight send survive. */
  reconfigure(settings: AutomationSettings, autoTransports: AutomationTransports['auto']): void {
    this.settings = settings;
    this.channel.use(autoTransports);
    this.keepalive.updateConfig({
      leadSec: settings.keepaliveLeadSec,
      maxCount: settings.keepaliveMaxCount,
    });
    this.autoRetry.updateConfig({
      maxRetries: settings.autoRetryMaxCount,
      delaySec: settings.autoRetryDelaySec,
    });
  }

  probe(): Promise<void> {
    return this.channel.probe();
  }

  /** `eventCount` arms auto-continue after the history, so old errors never trigger it. */
  onSessionAttached(sessionId: string | null, eventCount = 0): void {
    this.keepalive.onSessionChanged(sessionId);
    this.autoRetry.onSessionAttached(sessionId, eventCount);
  }

  /** Feeds newly evaluated session data to the circuit breakers and the retry scheduler. */
  observe(turns: readonly TurnMetric[], events: readonly ParsedSessionEvent[]): Notice[] {
    const notices: Notice[] = [];

    const outcome = this.keepalive.observeTurns(turns);
    if (outcome.circuitJustTripped) {
      notices.push(warningNotice('error', outcome.tripReason ?? '续温后仍观测到冷失效，断路器已熔断停用'));
    }

    const retry = this.autoRetry.observeState(
      this.interruptionDetector.detect(events),
      Date.now(),
    );
    if (retry.circuitJustTripped) {
      notices.push(warningNotice('error', retry.tripReason ?? '检测到不可重试错误，异常自动继续已熔断停用'));
    } else if (retry.limitReachedNow) {
      notices.push(warningNotice('warn', retry.pauseReason ?? '连续重试已达上限，已自动暂停'));
    } else if (retry.scheduledNow) {
      const pending = this.autoRetry.getSnapshot().pendingRetry;
      if (pending) {
        notices.push({
          level: 'warn',
          text: `检测到 ${pending.errorLabel}，将在 ${pending.delaySec}s 后自动发送 ${this.settings.autoRetryPromptText}`,
        });
      }
    }

    return notices;
  }

  /**
   * One-second heartbeat. Returns true when something was sent or shown.
   * Auto-continue takes priority over cache keepalive, and neither interrupts a running turn.
   */
  async tick(input: AutomationTickInput, notify: (notice: Notice) => void): Promise<boolean> {
    const { monitor, sessionId, nowMs } = input;
    const activity = monitor.cacheReport.llmActivity;
    if (resolveLiveActivityPhase(activity.phase, activity.lastActivityAtMs, nowMs) !== 'idle') {
      return false;
    }

    const retry = await this.autoRetry.tick({
      sessionId,
      promptText: this.settings.autoRetryPromptText,
      nowMs,
      livePhase: 'idle',
      sessionStatus: input.sessionStatus,
    });
    if (retry.triggered && retry.sendResult) {
      notify(this.describeRetry(retry));
      return true;
    }

    // Mutual exclusion: never send keepalive "OK" while session is failed or awaiting auto-retry
    const retryState = this.autoRetry.getSnapshot();
    const anchorMs = activity.effectiveLastLlmAtMs;
    if (
      retryState.pendingRetry !== null ||
      retryState.activeInterruption !== null ||
      input.sessionStatus === 'failed' ||
      this.autoRetry.isSending ||
      anchorMs === null
    ) {
      return false;
    }

    const result = await this.keepalive.tick({
      sessionId,
      remainingTtlSec: monitor.ttlWindow.remainingSecAt(anchorMs, nowMs),
      lastLlmAtMs: anchorMs,
      promptText: this.settings.keepalivePromptText,
    });
    void result.alertDone?.then((res) => {
      notify({ level: res.ok ? 'info' : 'error', text: res.ok ? res.message : `过期提醒失败：${res.message}` });
    });
    const keepaliveNotice = this.describeKeepalive(result);
    if (keepaliveNotice) {
      notify(keepaliveNotice);
    }
    return result.alertTriggered || result.autoTriggered;
  }

  private describeRetry(retry: AutoRetryTickResult): Notice {
    const state = this.autoRetry.getSnapshot();
    if (retry.sendResult!.ok) {
      const attempt = retry.attemptNumber ?? state.consecutiveRetries;
      return {
        level: 'info',
        text: `已自动发送 ${this.settings.autoRetryPromptText}（连续第 ${attempt}/${state.maxRetries} 次）`,
      };
    }
    if (retry.circuitJustTripped) {
      return warningNotice('error', state.tripReason ?? '异常自动继续通道连续失败，已熔断停用');
    }
    return { level: 'warn', text: retry.sendResult!.message };
  }

  private describeKeepalive(result: KeepaliveTickResult): Notice | null {
    if (!result.autoTriggered || !result.autoResult) {
      return null;
    }
    if (result.circuitJustTripped) {
      const reason = this.keepalive.getSnapshot().tripReason;
      return warningNotice('error', reason ?? '连续续温失败，断路器已熔断停用');
    }
    if (result.autoResult.ok) {
      if (!result.maxReachedNow) {
        return { level: 'info', text: result.autoResult.message };
      }
      return {
        level: 'warn',
        text: '已自动发送续温短句；本会话已达续温次数上限，已自动暂停',
        popup: {
          kind: 'information',
          text: 'KiroContext：已达到本会话最大续温次数上限，自动保活已自动停用。',
        },
      };
    }
    return { level: 'warn', text: result.autoResult.message };
  }
}
