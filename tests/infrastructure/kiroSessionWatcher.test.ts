import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KiroSessionWatcher } from '../../src/infrastructure/kiro/KiroSessionWatcher';

describe('KiroSessionWatcher', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('incrementally reads appended lines and resets cleanly when file is truncated', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kiro-watcher-'));
    tempDirs.push(dir);
    const filePath = join(dir, 'messages.jsonl');

    const line1 = `${JSON.stringify({ id: '1', timestamp: '2026-12-01T10:00:00.000Z', payload: { type: 'user', content: 'first' } })}\n`;
    const line2 = `${JSON.stringify({ id: '2', timestamp: '2026-12-01T10:00:05.000Z', payload: { type: 'assistant', operationType: 'Say', content: 'second' } })}\n`;
    const shortReset = `${JSON.stringify({ id: '3', timestamp: '2026-12-01T10:01:00.000Z', payload: { type: 'user', content: 'new' } })}\n`;

    writeFileSync(filePath, line1, 'utf8');
    const watcher = new KiroSessionWatcher();
    watcher.attach(filePath);

    const first = await watcher.readIncremental();
    expect(first.wasReset).toBe(false);
    expect(first.events).toHaveLength(1);
    expect(first.events[0]?.type).toBe('user');

    // No new data -> empty delta
    const empty = await watcher.readIncremental();
    expect(empty.events).toHaveLength(0);

    // Append second line -> only new line returned
    appendFileSync(filePath, line2, 'utf8');
    const second = await watcher.readIncremental();
    expect(second.wasReset).toBe(false);
    expect(second.events).toHaveLength(1);
    expect(second.events[0]).toMatchObject({ type: 'assistant', content: 'second' });

    // Truncate file to smaller size -> auto-reset and re-read from offset 0
    writeFileSync(filePath, shortReset, 'utf8');
    const afterReset = await watcher.readIncremental();
    expect(afterReset.wasReset).toBe(true);
    expect(afterReset.events).toHaveLength(1);
    expect(afterReset.events[0]).toMatchObject({ type: 'user', content: 'new' });

    watcher.dispose();
  });

  it('notifies onMetaChange when session.json changes even without messages.jsonl updates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kiro-watcher-meta-'));
    tempDirs.push(dir);
    const messagesPath = join(dir, 'messages.jsonl');
    const metaPath = join(dir, 'session.json');

    writeFileSync(messagesPath, '', 'utf8');
    writeFileSync(
      metaPath,
      JSON.stringify({ id: 'sess_1', title: 'New Session', modelId: 'claude-opus-5.5' }),
      'utf8',
    );

    const watcher = new KiroSessionWatcher();
    watcher.attach(messagesPath, metaPath);

    let metaChanges = 0;
    watcher.startWatching(
      () => {},
      30,
      80,
      () => {
        metaChanges += 1;
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 60));
    writeFileSync(
      metaPath,
      JSON.stringify({
        id: 'sess_1',
        title: 'Renamed Session',
        modelId: 'claude-sonnet-5.5',
      }),
      'utf8',
    );

    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(metaChanges).toBeGreaterThanOrEqual(1);

    watcher.dispose();
  });

  it('does not double-advance the offset when two reads overlap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kiro-watcher-race-'));
    tempDirs.push(dir);
    const filePath = join(dir, 'messages.jsonl');
    const line = (text: string) =>
      `${JSON.stringify({ timestamp: '2026-12-01T10:00:00.000Z', payload: { type: 'user', content: text } })}\n`;
    writeFileSync(filePath, line('m1') + line('m2'), 'utf8');
    const watcher = new KiroSessionWatcher();
    watcher.attach(filePath);

    const [a, b] = await Promise.all([watcher.readIncremental(), watcher.readIncremental()]);
    appendFileSync(filePath, line('m3') + line('m4') + line('m5'), 'utf8');
    const next = await watcher.readIncremental();

    expect([...a.events, ...b.events]).toHaveLength(2);
    expect(next.events.map((e) => (e.type === 'user' ? e.content : ''))).toEqual(['m3', 'm4', 'm5']);
    watcher.dispose();
  });

  it('discards an in-flight read when another file is attached before it finishes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kiro-watcher-switch-'));
    tempDirs.push(dir);
    const line = (text: string) =>
      `${JSON.stringify({ timestamp: '2026-12-01T10:00:00.000Z', payload: { type: 'user', content: text } })}\n`;
    const oldPath = join(dir, 'old.jsonl');
    const newPath = join(dir, 'new.jsonl');
    writeFileSync(oldPath, line('old-1') + line('old-2') + line('old-3'), 'utf8');
    writeFileSync(newPath, line('new-1'), 'utf8');
    const watcher = new KiroSessionWatcher();
    watcher.attach(oldPath);

    const stale = watcher.readIncremental();
    watcher.attach(newPath);
    const fresh = await watcher.readIncremental();

    expect((await stale).events).toHaveLength(0);
    expect(fresh.events.map((e) => (e.type === 'user' ? e.content : ''))).toEqual(['new-1']);
    watcher.dispose();
  });
  it('polls for unread content when file events are unavailable, and stays quiet otherwise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kiro-watcher-poll-'));
    tempDirs.push(dir);
    const filePath = join(dir, 'messages.jsonl');
    const watcher = new KiroSessionWatcher();
    watcher.attach(filePath);
    let signals = 0;
    // The file does not exist yet, so no file watcher can be registered
    watcher.startWatching(() => (signals += 1), 20, 40);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(signals).toBe(0);

    writeFileSync(filePath, '{"payload":{"type":"user","content":"late"}}\n', 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(signals).toBeGreaterThan(0);

    await watcher.readIncremental();
    const afterRead = signals;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(signals).toBeLessThanOrEqual(afterRead + 1);
    watcher.dispose();
  });
});
