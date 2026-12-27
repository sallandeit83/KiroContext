import { watch, type FSWatcher } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { ParsedSessionEvent } from '../../domain/models/SessionSnapshot';
import type { SessionLogPort } from '../../domain/ports/SessionLogPort';
import { MessagesJsonlParser } from './MessagesJsonlParser';

export interface IncrementalReadResult {
  readonly events: ParsedSessionEvent[];
  readonly wasReset: boolean;
  readonly byteOffset: number;
}

export class KiroSessionWatcher implements SessionLogPort {
  private filePath: string | null = null;
  private metaFilePath: string | null = null;
  private byteOffset = 0;
  private lastMetaSignature: string | null = null;
  private readonly parser = new MessagesJsonlParser();
  private decoder = new StringDecoder('utf8');
  private fsWatcher: FSWatcher | null = null;
  private metaFsWatcher: FSWatcher | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private metaDebounceTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private checkingMeta = false;
  private readTail: Promise<unknown> = Promise.resolve();
  private generation = 0;

  attachSession(sessionDir: string): void {
    this.attach(join(sessionDir, 'messages.jsonl'), join(sessionDir, 'session.json'));
  }

  attach(filePath: string, metaFilePath?: string): void {
    this.stopWatching();
    this.generation += 1;
    this.filePath = filePath;
    this.metaFilePath = metaFilePath ?? null;
    this.byteOffset = 0;
    this.lastMetaSignature = null;
    this.parser.reset();
    this.decoder = new StringDecoder('utf8');
  }

  /** Calls `onChange` when the log may hold unread content; reading is left to the caller. */
  startWatching(
    onChange: () => void,
    debounceMs = 150,
    pollIntervalMs = 1000,
    onMetaChange?: () => void,
  ): void {
    this.stopWatching();
    if (!this.filePath) {
      return;
    }

    const triggerRead = () => {
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
      }
      this.debounceTimer = setTimeout(onChange, debounceMs);
    };

    try {
      this.fsWatcher = watch(this.filePath, () => {
        triggerRead();
      });
      this.fsWatcher.on('error', () => {
        // Ignore transient watch errors on Windows; poll timer acts as fallback
      });
    } catch {
      // File may not exist yet; poll timer will pick it up when created
    }

    if (this.metaFilePath && onMetaChange) {
      void this.captureInitialMetaSignature();
      const triggerMetaCheck = () => {
        if (this.metaDebounceTimer) {
          clearTimeout(this.metaDebounceTimer);
        }
        this.metaDebounceTimer = setTimeout(() => {
          void this.checkMetaChanged(onMetaChange);
        }, debounceMs);
      };

      try {
        this.metaFsWatcher = watch(this.metaFilePath, () => {
          triggerMetaCheck();
        });
        this.metaFsWatcher.on('error', () => {
          // Ignore transient watch errors on Windows; poll timer acts as fallback
        });
      } catch {
        // session.json may not exist yet; poll timer will pick it up
      }
    }

    this.pollTimer = setInterval(() => {
      void this.hasUnread().then((unread) => {
        if (unread) {
          onChange();
        }
      });
      if (this.metaFilePath && onMetaChange) {
        void this.checkMetaChanged(onMetaChange);
      }
    }, pollIntervalMs);
  }

  private async readMetaSignature(): Promise<string | null> {
    if (!this.metaFilePath) {
      return null;
    }
    try {
      const s = await stat(this.metaFilePath);
      return `${s.mtimeMs}:${s.size}`;
    } catch {
      return null;
    }
  }

  private async captureInitialMetaSignature(): Promise<void> {
    const sig = await this.readMetaSignature();
    if (sig !== null && this.lastMetaSignature === null) {
      this.lastMetaSignature = sig;
    }
  }

  private async checkMetaChanged(onMetaChange: () => void): Promise<void> {
    if (this.checkingMeta || !this.metaFilePath) {
      return;
    }
    this.checkingMeta = true;
    try {
      const sig = await this.readMetaSignature();
      if (sig === null) {
        return;
      }
      if (this.lastMetaSignature === null) {
        this.lastMetaSignature = sig;
        return;
      }
      if (sig !== this.lastMetaSignature) {
        this.lastMetaSignature = sig;
        onMetaChange();
      }
    } finally {
      this.checkingMeta = false;
    }
  }

  private async hasUnread(): Promise<boolean> {
    if (!this.filePath) {
      return false;
    }
    try {
      return (await stat(this.filePath)).size !== this.byteOffset;
    } catch {
      return false;
    }
  }

  /** Reads are serialized: overlapping calls would otherwise advance the offset twice. */
  readIncremental(): Promise<IncrementalReadResult> {
    const generation = this.generation;
    const run = this.readTail.then(() => this.readFrom(generation));
    this.readTail = run.catch(() => undefined);
    return run;
  }

  private async readFrom(generation: number): Promise<IncrementalReadResult> {
    // A read requested for a previously attached file must not touch the current offset
    const superseded = (): boolean => generation !== this.generation;
    const nothing = (): IncrementalReadResult => ({ events: [], wasReset: false, byteOffset: this.byteOffset });
    if (superseded() || !this.filePath) {
      return nothing();
    }

    let fileSize: number;
    try {
      const fileStat = await stat(this.filePath);
      fileSize = fileStat.size;
    } catch {
      return nothing();
    }
    if (superseded()) {
      return nothing();
    }

    let wasReset = false;
    if (fileSize < this.byteOffset) {
      wasReset = true;
      this.byteOffset = 0;
      this.parser.reset();
      this.decoder = new StringDecoder('utf8');
    }

    const bytesToRead = fileSize - this.byteOffset;
    if (bytesToRead <= 0) {
      return { events: [], wasReset, byteOffset: this.byteOffset };
    }

    const handle = await open(this.filePath, 'r');
    try {
      const buffer = Buffer.allocUnsafe(bytesToRead);
      let totalRead = 0;
      while (totalRead < bytesToRead) {
        const { bytesRead } = await handle.read(
          buffer,
          totalRead,
          bytesToRead - totalRead,
          this.byteOffset + totalRead,
        );
        if (bytesRead === 0) {
          break;
        }
        totalRead += bytesRead;
      }
      if (superseded()) {
        return nothing();
      }

      this.byteOffset += totalRead;
      const chunk = this.decoder.write(buffer.subarray(0, totalRead));
      const events = this.parser.feedChunk(chunk);
      return { events, wasReset, byteOffset: this.byteOffset };
    } finally {
      await handle.close();
    }
  }

  stopWatching(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.metaDebounceTimer) {
      clearTimeout(this.metaDebounceTimer);
      this.metaDebounceTimer = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.fsWatcher) {
      this.fsWatcher.close();
      this.fsWatcher = null;
    }
    if (this.metaFsWatcher) {
      this.metaFsWatcher.close();
      this.metaFsWatcher = null;
    }
  }

  dispose(): void {
    this.stopWatching();
    this.generation += 1;
    this.filePath = null;
    this.metaFilePath = null;
    this.byteOffset = 0;
    this.lastMetaSignature = null;
    this.parser.reset();
  }
}
