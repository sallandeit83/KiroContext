/** Something the user should be told; the host decides how to show it. */
export interface Notice {
  readonly level: 'info' | 'warn' | 'error';
  readonly text: string;
  readonly popup?: { readonly kind: 'warning' | 'information'; readonly text: string };
}

/** A notice shown both in the sidebar and as an IDE warning popup. */
export function warningNotice(level: Notice['level'], text: string): Notice {
  return { level, text, popup: { kind: 'warning', text: `KiroContext：${text}` } };
}
