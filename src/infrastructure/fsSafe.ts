/** File reads that treat a missing or malformed file as "nothing there". */
import { access, readFile } from 'node:fs/promises';
import { getOwn, isRecord } from '../domain/jsonGuards';

export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function readTextSafe(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

export async function readJsonRecord(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Copies of the entries of `value` that are themselves objects. */
export function recordEntries(value: unknown): Record<string, Record<string, unknown>> {
  const entries = isRecord(value) ? Object.entries(value) : [];
  return Object.fromEntries(
    entries.flatMap(([key, entry]) => (isRecord(entry) ? [[key, { ...entry }] as const] : [])),
  );
}

/** The object entries of `mcpServers` in an mcp.json file. */
export async function readMcpServers(path: string): Promise<Record<string, Record<string, unknown>>> {
  const root = await readJsonRecord(path);
  return recordEntries(root ? getOwn(root, 'mcpServers') : undefined);
}
