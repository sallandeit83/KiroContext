import * as vscode from 'vscode';
import type {
  KeepaliveSendResult,
  KeepaliveTransportPort,
} from '../../domain/ports/KeepaliveTransportPort';

export class AlertClipboardFallbackTransport implements KeepaliveTransportPort {
  public readonly mode = 'alert-fallback' as const;
  public readonly label = '仅弹窗提醒';
  public readonly hint =
    '当前仅提供缓存即将过期时的弹窗提醒与一键复制短句，不会自动向对话发送消息';
  public readonly supportsAutoSend = false;

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async send(_sessionId: string, promptText: string): Promise<KeepaliveSendResult> {
    const copyAction = '一键复制续温短句';
    const choice = await vscode.window.showWarningMessage(
      'KiroContext：提示词缓存即将过期，建议立即发送续温短句以保持缓存温热。',
      copyAction,
      '暂不处理',
    );
    if (choice === copyAction) {
      await vscode.env.clipboard.writeText(promptText);
      void vscode.window.showInformationMessage('已复制续温短句到剪贴板，请粘贴至 Kiro 对话发送。');
    }
    return {
      ok: true,
      mode: this.mode,
      message: choice === copyAction ? '已弹出提醒并复制续温短句' : '已弹出续温强提醒',
    };
  }
}
