const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(raw: string): string {
  return raw.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

export function formatDurationSec(totalSec: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(totalSec) ? totalSec : 0));
  const min = Math.floor(safe / 60);
  const sec = safe % 60;
  return `${min}:${String(sec).padStart(2, '0')}`;
}

export function formatTokensCompact(tokens: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(tokens) ? tokens : 0));
  if (safe < 1000) {
    return String(safe);
  }
  const k = safe / 1000;
  if (k >= 100) {
    return `${Math.round(k)}k`;
  }
  return `${Math.round(safe / 100) / 10}k`;
}

export function formatBytesCompact(bytes: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(bytes) ? bytes : 0));
  if (safe < 1024) {
    return `${safe} B`;
  }
  const kb = safe / 1024;
  if (kb < 1024) {
    return `${kb.toFixed(1)} KB`;
  }
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}
