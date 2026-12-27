/** In-memory stand-in for the `vscode` module (aliased in vitest.config.ts). */
import { join } from 'node:path';

export interface Recorded {
  posted: { type: string; payload: any }[];
  executed: unknown[][];
  popups: string[];
  clipboard: string[];
  statusTexts: string[];
  openedDocuments: string[];
}

interface Host {
  settings: Record<string, unknown>;
  workspaceFolders: { uri: { fsPath: string } }[];
  availableCommands: string[];
  popupChoice: ((text: string, actions: string[]) => Promise<string | undefined>) | null;
  configListeners: ((e: { affectsConfiguration(s: string): boolean }) => void)[];
  provider: { resolveWebviewView(view: unknown): void } | null;
}

export const recorded: Recorded = emptyRecorded();
export const host: Host = emptyHost();

function emptyRecorded(): Recorded {
  return { posted: [], executed: [], popups: [], clipboard: [], statusTexts: [], openedDocuments: [] };
}

function emptyHost(): Host {
  return {
    settings: {},
    workspaceFolders: [],
    availableCommands: ['kiroAgent.sessions.sendPrompt'],
    popupChoice: null,
    configListeners: [],
    provider: null,
  };
}

export function resetFakeVscode(): void {
  Object.assign(recorded, emptyRecorded());
  Object.assign(host, emptyHost());
}

const disposable = { dispose(): void {} };

async function popup(text: string, ...actions: string[]): Promise<string | undefined> {
  recorded.popups.push(text);
  return host.popupChoice?.(text, actions);
}

export const window = {
  createStatusBarItem() {
    let text = '';
    return {
      set text(value: string) {
        text = value;
        recorded.statusTexts.push(value);
      },
      get text() {
        return text;
      },
      tooltip: '',
      command: '',
      backgroundColor: undefined,
      show(): void {},
      dispose(): void {},
    };
  },
  registerWebviewViewProvider(_type: string, provider: Host['provider']) {
    host.provider = provider;
    return disposable;
  },
  showWarningMessage: popup,
  showInformationMessage: popup,
  async showTextDocument(): Promise<void> {},
};

export const commands = {
  registerCommand: () => disposable,
  async getCommands(): Promise<string[]> {
    return host.availableCommands;
  },
  async executeCommand(...args: unknown[]): Promise<void> {
    recorded.executed.push(args);
  },
};

export const workspace = {
  get workspaceFolders() {
    return host.workspaceFolders;
  },
  getConfiguration: () => ({
    get: (key: string, fallback: unknown) => (key in host.settings ? host.settings[key] : fallback),
  }),
  onDidChangeConfiguration(listener: Host['configListeners'][number]) {
    host.configListeners.push(listener);
    return disposable;
  },
  onDidChangeWorkspaceFolders: () => disposable,
  async openTextDocument(uri: { fsPath: string }) {
    recorded.openedDocuments.push(uri.fsPath);
    return {};
  },
};

export const env = {
  clipboard: {
    async writeText(text: string): Promise<void> {
      recorded.clipboard.push(text);
    },
  },
};

export const Uri = {
  file: (fsPath: string) => ({ fsPath }),
  joinPath: (base: { fsPath: string }, ...parts: string[]) => ({ fsPath: join(base.fsPath, ...parts) }),
};

export const StatusBarAlignment = { Left: 1, Right: 2 };

export class ThemeColor {
  constructor(public readonly id: string) {}
}
