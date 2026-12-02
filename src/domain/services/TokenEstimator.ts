const CJK_REGEX = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g;

export function countCjkChars(text: string): number {
  if (!text) {
    return 0;
  }
  const matches = text.match(CJK_REGEX);
  return matches ? matches.length : 0;
}

export function estimateTokensFromCounts(totalChars: number, cjkChars = 0): number {
  if (totalChars <= 0) {
    return 0;
  }
  const safeCjk = Math.min(totalChars, Math.max(0, cjkChars));
  const nonCjk = totalChars - safeCjk;
  return Math.round(safeCjk * 0.7 + nonCjk * 0.25);
}
