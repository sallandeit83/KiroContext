export interface ScrollableElement {
  scrollTop: number;
  scrollLeft: number;
}

export interface QueryableRoot {
  querySelector(selector: string): ScrollableElement | null;
}

export interface ScrollPosition {
  readonly scrollTop: number;
  readonly scrollLeft: number;
}

export function captureScrollPositions(
  root: QueryableRoot,
  selectors: readonly string[],
): Map<string, ScrollPosition> {
  const saved = new Map<string, ScrollPosition>();
  for (const selector of selectors) {
    const el = root.querySelector(selector);
    if (el && (el.scrollTop > 0 || el.scrollLeft > 0)) {
      saved.set(selector, {
        scrollTop: el.scrollTop,
        scrollLeft: el.scrollLeft,
      });
    }
  }
  return saved;
}

export function restoreScrollPositions(
  root: QueryableRoot,
  saved: ReadonlyMap<string, ScrollPosition>,
): void {
  for (const [selector, pos] of saved.entries()) {
    const el = root.querySelector(selector);
    if (el) {
      el.scrollTop = pos.scrollTop;
      el.scrollLeft = pos.scrollLeft;
    }
  }
}
