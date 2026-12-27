import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { isRecord } from '../../domain/jsonGuards';
import type { HostToWebviewMessage, WebviewToHostMessage } from './WebviewProtocol';

export class KiroContextViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'kiroContext.sidebar';
  private view: vscode.WebviewView | null = null;
  private latestStateMessage: HostToWebviewMessage | null = null;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onMessage: (msg: WebviewToHostMessage) => void,
  ) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')],
    };
    webviewView.webview.html = this.buildHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((raw: unknown) => {
      if (isRecord(raw) && Object.hasOwn(raw, 'type')) {
        this.onMessage(raw as WebviewToHostMessage);
      }
    });

    webviewView.onDidDispose(() => {
      if (this.view === webviewView) {
        this.view = null;
      }
    });

    if (this.latestStateMessage) {
      void webviewView.webview.postMessage(this.latestStateMessage);
    }
  }

  postMessage(message: HostToWebviewMessage): void {
    if (message.type === 'state') {
      this.latestStateMessage = message;
    }
    if (this.view) {
      void this.view.webview.postMessage(message);
    }
  }

  reveal(): void {
    if (this.view) {
      this.view.show?.(true);
    } else {
      void vscode.commands.executeCommand('kiroContext.sidebar.focus');
    }
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('base64');
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.css'));
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.js'));

    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>KiroContext</title>
</head>
<body>
  <div id="app" class="kc-root">
    <div class="kc-empty">正在加载 Kiro 会话状态…</div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}
