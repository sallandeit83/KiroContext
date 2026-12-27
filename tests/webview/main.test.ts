/** Wiring of the sidebar controls to host messages, on a minimal DOM. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class FakeElement {
  value = '';
  checked = false;
  textContent = '';
  private html = '';
  readonly listeners: Record<string, ((event: any) => void)[]> = {};

  constructor(
    readonly id: string,
    readonly tagName: string,
    private readonly onHtml?: (html: string) => void,
  ) {}

  set innerHTML(html: string) {
    this.html = html;
    this.onHtml?.(html);
  }
  get innerHTML(): string {
    return this.html;
  }
  addEventListener(type: string, listener: (event: any) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }
  closest(selector: string): FakeElement | null {
    return selector === 'button' && this.tagName !== 'BUTTON' ? null : this;
  }
  querySelector(): null {
    return null;
  }
}

let elements: Map<string, FakeElement>;
let root: FakeElement;
let posted: any[];
let receive: (event: { data: unknown }) => void;
let intervals: (() => void)[];

beforeEach(async () => {
  vi.useFakeTimers();
  elements = new Map();
  posted = [];
  intervals = [];
  root = new FakeElement('app', 'DIV', (html) => {
    elements = new Map();
    for (const [, tag, id] of html.matchAll(/<(button|input|select|div)\b[^>]*?\sid="([^"]+)"/g)) {
      elements.set(id!, new FakeElement(id!, tag!.toUpperCase()));
    }
  });
  vi.stubGlobal('document', {
    activeElement: null,
    getElementById: (id: string) => (id === 'app' ? root : (elements.get(id) ?? null)),
  });
  vi.stubGlobal('window', {
    addEventListener: (_type: string, listener: typeof receive) => (receive = listener),
    setInterval: (fn: () => void) => intervals.push(fn),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: number) => clearTimeout(id),
  });
  vi.stubGlobal('acquireVsCodeApi', () => ({ postMessage: (m: unknown) => posted.push(m) }));
  vi.resetModules();
  await import('../../src/webview/main');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function viewModel(hasSession = true): unknown {
  return {
    hasSession,
    selectionMode: 'auto',
    sessions: [{ id: 'sess_b', shortId: 'sess_b', title: 'B', modelDisplay: 'M' }],
    activeSession: hasSession ? { id: 'sess_a', shortId: 'sess_a', title: 'A', modelDisplay: 'M' } : undefined,
    contextPct: 0,
    recentTurns: [],
    keepalive: {
      enabled: false, expiryAlertEnabled: false, triggeredCount: 0, maxCount: 2, leadSec: 40,
      circuitTripped: false, tripReason: null, autoSendSupported: true,
      transportLabel: '', transportHint: '', promptText: 'ok',
    },
    autoRetry: {
      enabled: true, consecutiveRetries: 0, maxRetries: 3, totalSessionRetries: 0, sessionHardLimit: 20,
      delaySec: 5, circuitTripped: false, tripReason: null, pauseReason: null, activeInterruption: null,
      pendingRetry: { errorLabel: 'net', message: 'm', attemptNumber: 1, scheduledAtMs: Date.now() + 5000 },
      autoSendSupported: true, promptText: 'continue',
    },
    handoff: { primaryMode: 'cold', modifiedFileCount: 0, recentUserCount: 0, hasAssistantConclusion: false, coldMaxChars: 2500 },
    mcpStatus: {
      pluginPath: 'p', pluginInstalled: true, steeringInstalled: true,
      fast: { name: 'fast', status: 'enabled', scope: 'user' },
      context: { name: 'context', status: 'enabled', scope: 'user' },
    },
  };
}

function fire(id: string, type: 'click' | 'change' | 'input', props: Partial<FakeElement> = {}): void {
  const element = elements.get(id);
  if (!element) throw new Error(`no element #${id}`);
  Object.assign(element, props);
  const event = { target: element, currentTarget: element };
  element.listeners[type]?.forEach((listener) => listener(event));
  root.listeners[type]?.forEach((listener) => listener(event));
}

describe('webview wiring', () => {
  it('announces itself once ready', () => {
    expect(posted).toEqual([{ type: 'ready' }]);
  });

  it('turns every control into exactly one host message', () => {
    receive({ data: { type: 'state', payload: viewModel() } });
    receive({ data: { type: 'state', payload: viewModel() } }); // re-render must not double-bind
    posted.length = 0;

    fire('kc-refresh', 'click');
    fire('kc-copy-session-id', 'click');
    fire('kc-session-select', 'change', { value: 'sess_b' });
    fire('kc-ka-toggle', 'change', { checked: true });
    fire('kc-alert-toggle', 'change', { checked: true });
    fire('kc-ka-lead', 'change', { value: '60' });
    fire('kc-ka-max', 'change', { value: '4' });
    fire('kc-ar-toggle', 'change', { checked: false });
    fire('kc-ar-max', 'change', { value: '8' });
    fire('kc-ar-cancel', 'click');
    fire('kc-copy-warm', 'click');
    fire('kc-warm-path', 'input', { value: '  doc/h.md ' });
    fire('kc-copy-warm', 'click');
    fire('kc-copy-cold', 'click');
    fire('kc-toggle-preview', 'click');
    fire('kc-mcp-configure', 'click');
    fire('kc-mcp-steering', 'click');

    expect(posted).toEqual([
      { type: 'refresh' },
      { type: 'copySessionId' },
      { type: 'selectSession', sessionId: 'sess_b' },
      { type: 'toggleKeepalive', enabled: true },
      { type: 'toggleExpiryAlert', enabled: true },
      { type: 'updateKeepaliveConfig', leadSec: 60 },
      { type: 'updateKeepaliveConfig', maxCount: 4 },
      { type: 'toggleAutoRetry', enabled: false },
      { type: 'updateAutoRetryConfig', maxRetries: 8 },
      { type: 'cancelAutoRetryPending' },
      { type: 'copyWarmHandoff', outputPath: undefined },
      { type: 'copyWarmHandoff', outputPath: 'doc/h.md' },
      { type: 'copyColdHandoff' },
      { type: 'requestColdPreview' },
      { type: 'configureMcp' },
      { type: 'openSteering' },
    ]);
  });

  it('keeps the controls working in the empty view', () => {
    receive({ data: { type: 'state', payload: viewModel(false) } });
    posted.length = 0;

    fire('kc-refresh', 'click');
    fire('kc-mcp-configure', 'click');

    expect(posted).toEqual([{ type: 'refresh' }, { type: 'configureMcp' }]);
  });

  it('shows the preview and a toast, then removes the toast', () => {
    receive({ data: { type: 'state', payload: viewModel() } });
    receive({ data: { type: 'handoffPreview', payload: { prompt: '<preview>', charCount: 9 } } });
    receive({ data: { type: 'toast', payload: { level: 'warn', text: 'hello' } } });
    expect(root.innerHTML).toContain('&lt;preview&gt;');
    expect(root.innerHTML).toContain('kc-toast-warn');

    vi.advanceTimersByTime(3500);
    expect(root.innerHTML).not.toContain('kc-toast-warn');
    expect(root.innerHTML).toContain('&lt;preview&gt;');
  });
});
