export interface OdometerToken {
  key: string;
  kind: 'digit' | 'static';
  text: string;
  digit?: number;
}

/**
 * Splits a formatted numeric string into place-stable tokens (right-to-left for integer digits,
 * left-to-right for fractional digits) so digit reels preserve column identity across value changes.
 */
export function tokenizeOdometerText(text: string): OdometerToken[] {
  const dotIdx = text.indexOf('.');
  const intEnd = dotIdx >= 0 ? dotIdx : text.length;
  const intDigits: number[] = [];
  for (let i = 0; i < intEnd; i++) {
    if (text[i] >= '0' && text[i] <= '9') intDigits.push(i);
  }
  const intRankByPos = new Map<number, number>();
  for (let k = 0; k < intDigits.length; k++) {
    intRankByPos.set(intDigits[intDigits.length - 1 - k], k);
  }

  let fracRank = 0;
  let staticRank = 0;
  const tokens: OdometerToken[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch >= '0' && ch <= '9') {
      const digit = ch.charCodeAt(0) - 48;
      if (i < intEnd) {
        tokens.push({ key: `int-${intRankByPos.get(i)}`, kind: 'digit', text: ch, digit });
      } else {
        tokens.push({ key: `frac-${fracRank++}`, kind: 'digit', text: ch, digit });
      }
    } else if (i === dotIdx) {
      tokens.push({ key: 'dot', kind: 'static', text: ch });
    } else {
      tokens.push({ key: `st-${staticRank++}-${ch}`, kind: 'static', text: ch });
    }
  }
  return tokens;
}

/**
 * Live vertical rolling numeric display inspired by antigravity-usage-monitor.
 * Renders the 0-9 reel via CSS `::before` so DOM textContent, copy/paste, and screen readers
 * always observe the exact raw string.
 */
export function OdometerText({ value, className }: { value: string; className?: string }) {
  if (!value || !/\d/.test(value)) {
    return className ? <span class={className}>{value}</span> : <>{value}</>;
  }
  const tokens = tokenizeOdometerText(value);
  return <span class={className ? `od-text ${className}` : 'od-text'} data-od-active="1">
    {tokens.map(tok => tok.kind === 'digit' ? (
      <span key={tok.key} class="od-digit" data-digit={tok.digit}>
        <span class="od-sr">{tok.text}</span>
        <span class="od-reel" aria-hidden="true" style={{ '--od-val': String(tok.digit) } as Record<string, string>} />
      </span>
    ) : (
      <span key={tok.key} class="od-static">{tok.text}</span>
    ))}
  </span>;
}
