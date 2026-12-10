import { describe, expect, it } from 'vitest';
import {
  captureScrollPositions,
  restoreScrollPositions,
  type QueryableRoot,
  type ScrollableElement,
} from '../../src/webview/utils/scrollPreserver';

function makeRoot(elements: Record<string, ScrollableElement>): QueryableRoot {
  return {
    querySelector(selector: string): ScrollableElement | null {
      return Object.hasOwn(elements, selector) ? elements[selector]! : null;
    },
  };
}

describe('scrollPreserver', () => {
  it('captures and restores scrollTop and scrollLeft across full innerHTML re-renders', () => {
    const beforeEl: ScrollableElement = { scrollTop: 240, scrollLeft: 12 };
    const beforeRoot = makeRoot({ '.kc-preview-pre': beforeEl });

    const saved = captureScrollPositions(beforeRoot, ['.kc-preview-pre']);
    expect(saved.get('.kc-preview-pre')).toEqual({ scrollTop: 240, scrollLeft: 12 });

    const afterEl: ScrollableElement = { scrollTop: 0, scrollLeft: 0 };
    const afterRoot = makeRoot({ '.kc-preview-pre': afterEl });

    restoreScrollPositions(afterRoot, saved);
    expect(afterEl.scrollTop).toBe(240);
    expect(afterEl.scrollLeft).toBe(12);
  });

  it('skips missing or unscrolled elements safely without throwing', () => {
    const beforeRoot = makeRoot({ '.kc-preview-pre': { scrollTop: 0, scrollLeft: 0 } });
    const saved = captureScrollPositions(beforeRoot, ['.kc-preview-pre', '.kc-missing']);
    expect(saved.size).toBe(0);

    const afterRoot = makeRoot({});
    expect(() => restoreScrollPositions(afterRoot, saved)).not.toThrow();
  });
});
