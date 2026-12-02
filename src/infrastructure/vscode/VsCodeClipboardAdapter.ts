import * as vscode from 'vscode';
import type { ClipboardPort } from '../../domain/ports/ClipboardPort';

export class VsCodeClipboardAdapter implements ClipboardPort {
  async writeText(text: string): Promise<void> {
    await vscode.env.clipboard.writeText(text);
  }
}
