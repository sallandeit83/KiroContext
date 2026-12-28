import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import * as vscode from 'vscode';
import type { ExtensionInstallerPort } from '../../domain/ports/UpdatePort';

export class VsCodeExtensionInstaller implements ExtensionInstallerPort {
  async installVsix(vsixPath: string): Promise<void> {
    await vscode.commands.executeCommand(
      'workbench.extensions.installExtension',
      vscode.Uri.file(vsixPath),
    );
  }

  async verifySha256(filePath: string, expectedHex: string): Promise<boolean> {
    const hash = createHash('sha256');
    await new Promise<void>((resolve, reject) => {
      const stream = createReadStream(filePath);
      stream.on('data', (chunk) => hash.update(chunk));
      stream.on('end', () => resolve());
      stream.on('error', reject);
    });
    return hash.digest('hex').toLowerCase() === expectedHex.trim().toLowerCase();
  }

  async cleanupFile(filePath: string): Promise<void> {
    await unlink(filePath);
  }
}
