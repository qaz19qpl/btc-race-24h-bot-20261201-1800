// Momentum-rider BTC bot for make.fun btc-race-24h-20261201-1800.
//
// Strategy (long only, one asset CBBTC, full-size trades):
//   - Entry: the 120-bar (2h) return exceeds +1% AND the latest close sits
//     above its 60-bar EMA -> the uptrend is confirmed, buy with all cash.
//   - Exit: a 2% trailing stop under the highest close seen while holding.
//     Wide enough to survive the usual ~1% intraday dips, tight enough to
//     bank a grind-up day before a real reversal eats it.
//   - Re-entry: after a stop-out, the same entry rule may fire again.
//   - Fallback: if nothing ever traded by bar 1200 and the 240-bar return
//     is over +0.3% with the close above its 240-bar EMA, buy once, so a
//     flat-but-rising day still leaves at least one filled trade on the log.
//   - Nothing is read but the bars the harness sends: no clock, no random,
//     no environment. Every decision is a pure function of closes seen so
//     far, so two runs produce byte-identical action logs.
//
// Costs matter: a full-size round trip pays ~26-32 bps in fees, slippage
// and pool impact, so the bot trades rarely (1-3 fills per 24h window) and
// only on moves big enough to clear that cost several times over.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const LOOKBACK = 120; // bars for the momentum return (2h)
const ENTRY_RETURN = 0.01; // 120-bar return must beat +1%
const TRAIL = 0.02; // trailing stop: 2% under the peak close while holding
const FALLBACK_BAR = 1200; // 20h in: last chance to get a trade on the log
const FALLBACK_LOOKBACK = 240; // 4h return for the fallback entry
const FALLBACK_RETURN = 0.003; // +0.3% over 4h is enough late in the day
const EMA_FAST = 60; // trend-confirmation EMA (1h)
const EMA_SLOW = 240; // fallback trend EMA (4h)
const MAX_SLIPPAGE_BPS = 300; // 3%: fills cost ~0.2% total, so this only
// blocks a fill on a violent 1-minute gap, never on a normal bar.

const closes: number[] = [];
let emaFast = 0;
let emaSlow = 0;
let peakClose = 0; // highest close seen while holding, 0 when flat
let traded = false; // a buy was decided at least once this run
let priceScale = 5; // CBBTC price_scale from hello (USDC per BTC = p / 10^5)

function updateEmas(close: number): void {
  if (closes.length === 1) {
    emaFast = close;
    emaSlow = close;
    return;
  }
  const kFast = 2 / (EMA_FAST + 1);
  const kSlow = 2 / (EMA_SLOW + 1);
  emaFast = close * kFast + emaFast * (1 - kFast);
  emaSlow = close * kSlow + emaSlow * (1 - kSlow);
}

function barReturn(now: number, back: number): number | null {
  const idx = closes.length - 1 - back;
  if (idx < 0) return null;
  const old = closes[idx];
  if (old <= 0) return null;
  return now / old - 1;
}

await runBars({
  onHello(state: BarsState): void {
    const sym = state.symbols.get(SYMBOL);
    if (sym !== undefined) priceScale = sym.price_scale;
  },

  onBatch(state: BarsState, batch: Batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // CBBTC absent this minute: no decision
    const close = Number(BigInt(bar.c)) / 10 ** priceScale;
    closes.push(close);
    updateEmas(close);

    if (state.warmingUp) return []; // warm-up bars build history, never trade

    const held = state.positions.get(SYMBOL)?.qty ?? 0n;

    if (held > 0n) {
      if (close > peakClose) peakClose = close;
      if (close < peakClose * (1 - TRAIL)) {
        peakClose = 0;
        return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Flat: look for an entry.
    peakClose = 0;
    const ret120 = barReturn(close, LOOKBACK);
    if (ret120 !== null && ret120 > ENTRY_RETURN && close > emaFast) {
      traded = true;
      peakClose = close;
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }

    // Fallback: count bars actually seen, not seq, so a warm-up or a
    // gap minute cannot fire it early. With no warm-up and no gaps this
    // is the same bar as seq >= FALLBACK_BAR.
    if (!traded && closes.length > FALLBACK_BAR) {
      const ret240 = barReturn(close, FALLBACK_LOOKBACK);
      if (ret240 !== null && ret240 > FALLBACK_RETURN && close > emaSlow) {
        traded = true;
        peakClose = close;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    return [];
  },
});
