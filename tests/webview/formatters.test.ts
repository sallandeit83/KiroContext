import { describe, expect, it } from 'vitest';
import {
  escapeHtml,
  formatBytesCompact,
  formatDurationSec,
  formatTokensCompact,
} from '../../src/webview/utils/formatters';

describe('Webview formatters and HTML escaping', () => {
  it('escapes all HTML special characters to prevent XSS in webview rendering', () => {
    const raw = `<script>alert("xss" & 'test')</script>`;
    expect(escapeHtml(raw)).toBe('&lt;script&gt;alert(&quot;xss&quot; &amp; &#39;test&#39;)&lt;/script&gt;');
  });

  it('formats durations, token counts, and byte sizes compactly', () => {
    expect(formatDurationSec(0)).toBe('0:00');
    expect(formatDurationSec(65)).toBe('1:05');
    expect(formatDurationSec(308)).toBe('5:08');

    expect(formatTokensCompact(850)).toBe('850');
    expect(formatTokensCompact(12_450)).toBe('12.5k');
    expect(formatTokensCompact(120_000)).toBe('120k');

    expect(formatBytesCompact(512)).toBe('512 B');
    expect(formatBytesCompact(15_360)).toBe('15.0 KB');
    expect(formatBytesCompact(1_572_864)).toBe('1.5 MB');
  });
});
