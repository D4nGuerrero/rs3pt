// Stale detection for live GE prices. Pure helpers so they can be unit tested.

/** Time (ms) of the newer of the last instant buy and last instant sell, or 0 if unknown. */
type TradeTime = number | string | null | undefined;
export function newestTradeTime(highTimeMs: TradeTime, lowTimeMs: TradeTime){
  return Math.max(Number(highTimeMs) || 0, Number(lowTimeMs) || 0);
}

/**
 * True when the item has live trades but the newest one is older than `staleMs`.
 * A missing trade time is not treated as stale (there is nothing to judge).
 */
export function isStaleTrade(highTimeMs: TradeTime, lowTimeMs: TradeTime, staleMs: number, nowMs: number = Date.now()){
  const t = newestTradeTime(highTimeMs, lowTimeMs);
  return !!t && nowMs - t > staleMs;
}
