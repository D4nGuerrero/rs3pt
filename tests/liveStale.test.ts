import { describe, expect, it } from 'vitest';
import { isStaleTrade, newestTradeTime } from '../src/liveStale';

const DAY = 86_400_000;
const STALE = 7 * DAY;
const now = Date.UTC(2026, 11, 9, 12, 0, 0);
const secs = (ms: number) => Math.floor(ms / 1000) * 1000;

describe('live price staleness', () => {
  it('uses the newer of the instant buy and instant sell', () => {
    expect(newestTradeTime(now - 100 * DAY, now - 58 * DAY)).toBe(now - 58 * DAY);
    expect(newestTradeTime(now - 2 * DAY, now - 9 * DAY)).toBe(now - 2 * DAY);
  });

  it('is stale when the newest trade is older than 7 days', () => {
    // Christmas cracker-like: buy 100d ago, sell 58d ago -> stale
    expect(isStaleTrade(now - 100 * DAY, now - 58 * DAY, STALE, now)).toBe(true);
  });

  it('is not stale when either side traded within 7 days', () => {
    expect(isStaleTrade(now - 30 * DAY, now - 2 * DAY, STALE, now)).toBe(false);
    expect(isStaleTrade(secs(now - 6 * DAY), 0, STALE, now)).toBe(false);
  });

  it('treats exactly 7 days as not stale (older than 7 days only)', () => {
    expect(isStaleTrade(now - 7 * DAY, now - 7 * DAY, STALE, now)).toBe(false);
    expect(isStaleTrade(now - 7 * DAY - 1000, 0, STALE, now)).toBe(true);
  });

  it('is not stale when there are no trade times', () => {
    expect(isStaleTrade(0, 0, STALE, now)).toBe(false);
    expect(isStaleTrade(undefined, null, STALE, now)).toBe(false);
  });
});
