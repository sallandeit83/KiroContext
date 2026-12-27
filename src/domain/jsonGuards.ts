/** Field access for untrusted JSON: only own properties count. */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getOwn<T = unknown>(obj: Record<string, unknown>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? (obj[key] as T) : undefined;
}

export function getString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = getOwn(obj, key);
  return typeof value === 'string' ? value : undefined;
}

export function getFiniteNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const value = getOwn(obj, key);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
