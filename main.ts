// stocks-race-24h-20261202-0400 entry: long-only core + momentum-tilt rebalance
// with an armed trailing stop.
//
// Why this shape (from the dev window, 1,440 1-minute bars):
//   - Buy-and-hold made +$1.96 on $1,000; the 24-bar momentum and EMA-cross
//     baselines lost -$36 and -$65: 1-minute trend-chasing churns, and a full
//     round trip costs ~42 bps while a typical 2-hour move is only 13-85 bps.
//   - The dev window was really two halves: a rally first (+$12.7 for a
//     buy-and-hold core) then a fade (-$13.6). A per-asset trailing stop armed
//     only after a real run (+1.5%) keeps most of the rally and skips the fade.
//   - The guardrail needs >= 20 trades on the race window, so the core is
//     rebalanced on a slow 90-bar cadence with a small momentum tilt; that adds
//     trades at ~$0.5-1 of extra fees instead of churning.
//   - Parameters sit on a flat plateau in offline checks (arm 1.0-2.0%,
//     trail 0.8-1.5%, rebalance every 60-120 bars all land within ~$1 of each
//     other on dev); nothing here is tuned to a boundary.
//
// Rules:
//   - Start: buy the four assets at 23.75% of equity each (95% invested).
//   - Every 90 bars: rebalance toward target weights 25% + clamp(5 * the
//     120-bar return, +/-5pp), normalised over held assets, capped at 50% of
//     equity per asset; only trade a leg of $3 or more.
//   - Trailing stop per asset: once the peak since entry is 1.5% above the
//     average entry price, sell the whole position if the close falls 1.0%
//     below that peak.
//   - Re-entry: a stopped-out asset is bought back (23.75% of equity) only
//     when its close makes a new high above the exit peak and its 120-bar
//     return is positive.
//   - All decisions are deterministic float64 / bigint arithmetic on bar
//     closes only; no clock, no environment, no randomness.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const TARGET_INV_BPS = 9500n; // 95% of equity invested, 5% cash buffer
const INITIAL_BPS = 2375n; // 23.75% of equity per asset at the start
const REBAL_EVERY = 90; // bars between tilt rebalances
const LOOKBACK = 120; // bars for the momentum tilt / re-entry filter
const TILT_PP = 0.05; // target weight moves at most +/-5 percentage points
const TILT_GAIN = 5.0; // tilt = clamp(TILT_GAIN * 120-bar return, +/-TILT_PP)
const MIN_TRADE_UNITS = 3_000_000n; // $3.00, the smallest rebalance leg
const MIN_NOTIONAL_UNITS = 1_000_000n; // $1.00, the harness minimum
const ARM = 0.015; // arm the trailing stop at +1.5% above average entry
const TRAIL = 0.01; // exit when the close is 1.0% below the peak since entry
const MAX_SLIPPAGE_BPS = 100; // 1% past the close the order was decided on
const INITIAL_WINDOW = 5; // tradable batches in which an initial buy is tried

interface SymState {
  closes: number[]; // last LOOKBACK + 1 closes, oldest first
  peak: number; // highest close since entry, 0 when flat
  exitPeak: number; // peak at the last full exit, 0 when never exited
  initialBought: boolean;
}

const syms = new Map<string, SymState>();

function st(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = { closes: [], peak: 0, exitPeak: 0, initialBought: false };
    syms.set(symbol, s);
  }
  return s;
}

/** Quantity of raw units worth `quoteUnits` at `priceRaw` (both bigint). */
function qtyForValue(state: BarsState, symbol: string, quoteUnits: bigint, priceRaw: bigint): bigint {
  const s = state.symbols.get(symbol);
  if (s === undefined || priceRaw <= 0n) return 0n;
  const q = state.hello.capital.quote_scale;
  return (quoteUnits * 10n ** BigInt(s.qty_scale + s.price_scale)) / (priceRaw * 10n ** BigInt(q));
}

/** Average entry price (raw units, float) of the held position, or null. */
function entryPrice(state: BarsState, symbol: string): number | null {
  const held = state.positions.get(symbol);
  if (held === undefined || held.qty === 0n) return null;
  const s = state.symbols.get(symbol);
  if (s === undefined) return null;
  const q = state.hello.capital.quote_scale;
  const raw = (held.cost * 10n ** BigInt(s.qty_scale + s.price_scale)) / (held.qty * 10n ** BigInt(q));
  return Number(raw);
}

/** 120-bar return of a symbol from its stored closes, or null without history. */
function ret120(s: SymState): number | null {
  if (s.closes.length < LOOKBACK + 1) return null;
  const now = s.closes[s.closes.length - 1];
  const then = s.closes[s.closes.length - 1 - LOOKBACK];
  if (then <= 0) return null;
  return now / then - 1;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      const s = st(bar.symbol);
      s.closes.push(Number(bar.c));
      if (s.closes.length > LOOKBACK + 1) s.closes.shift();
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    const sold = new Set<string>();
    const tradable = state.seq - state.warmupBars; // 0 on the first tradable batch

    // Track full exits so a stopped-out asset can re-enter on a new high.
    for (const [symbol, s] of syms) {
      const held = state.positions.get(symbol);
      if (held === undefined && s.peak > 0) {
        s.exitPeak = s.peak;
        s.peak = 0;
      }
    }

    // 1) Trailing stops, evaluated on this batch's closes.
    for (const symbol of state.hello.symbols) {
      const sym = symbol.symbol;
      if (!fresh.has(sym)) continue;
      const held = state.positions.get(sym);
      if (held === undefined) continue;
      const s = st(sym);
      const close = Number(state.close(sym));
      if (close <= 0) continue;
      if (close > s.peak) s.peak = close;
      const entry = entryPrice(state, sym);
      if (entry === null || entry <= 0) continue;
      if (s.peak / entry - 1 >= ARM && close <= s.peak * (1 - TRAIL)) {
        sells.push({ side: 'sell', symbol: sym, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sold.add(sym);
      }
    }

    // 2) Re-entries on a new high above the exit peak, with positive momentum.
    let cashLeft = state.cash;
    for (const symbol of state.hello.symbols) {
      const sym = symbol.symbol;
      if (!fresh.has(sym) || sold.has(sym)) continue;
      if (state.positions.has(sym)) continue;
      const s = st(sym);
      if (s.exitPeak <= 0) continue;
      const close = Number(state.close(sym));
      const r = ret120(s);
      if (r === null || r <= 0 || close <= s.exitPeak) continue;
      let spend = (INITIAL_BPS * state.equity) / 10000n;
      const room = state.weightRoom(sym);
      if (spend > room) spend = room;
      if (spend > cashLeft) spend = cashLeft;
      if (spend < MIN_NOTIONAL_UNITS) continue;
      buys.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= spend;
    }

    // 3) Initial buys: 23.75% of equity per asset, first few tradable batches.
    if (tradable < INITIAL_WINDOW) {
      for (const symbol of state.hello.symbols) {
        const sym = symbol.symbol;
        if (!fresh.has(sym)) continue;
        const s = st(sym);
        if (s.initialBought || state.positions.has(sym)) continue;
        let spend = (INITIAL_BPS * state.equity) / 10000n;
        const room = state.weightRoom(sym);
        if (spend > room) spend = room;
        if (spend > cashLeft) spend = cashLeft;
        if (spend < MIN_NOTIONAL_UNITS) continue;
        buys.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= spend;
        s.initialBought = true;
      }
    }

    // 4) Tilt rebalance every REBAL_EVERY bars, sells first in the reply.
    if ((tradable + 1) % REBAL_EVERY === 0) {
      const raw = new Map<string, number>();
      let tot = 0;
      for (const symbol of state.hello.symbols) {
        const sym = symbol.symbol;
        if (!fresh.has(sym) || sold.has(sym)) continue;
        const held = state.positions.get(sym);
        if (held === undefined) continue;
        const r = ret120(st(sym));
        let tilt = 0;
        if (r !== null) tilt = Math.max(-TILT_PP, Math.min(TILT_PP, TILT_GAIN * r));
        const w = 0.25 + tilt;
        raw.set(sym, w);
        tot += w;
      }
      if (tot > 0) {
        const rebalSells: SellInput[] = [];
        const rebalBuys: BuyInput[] = [];
        for (const symbol of state.hello.symbols) {
          const sym = symbol.symbol;
          const w = raw.get(sym);
          if (w === undefined) continue;
          const held = state.positions.get(sym);
          if (held === undefined) continue;
          const wScaled = BigInt(Math.round(w * 1e6));
          const totScaled = BigInt(Math.round(tot * 1e6));
          let tgt = (TARGET_INV_BPS * state.equity * wScaled) / (10000n * totScaled);
          const cap = (5000n * state.equity) / 10000n;
          if (tgt > cap) tgt = cap;
          const cur = state.value(sym, held.qty);
          const diff = tgt - cur;
          if (diff >= MIN_TRADE_UNITS) {
            let spend = diff;
            if (spend > cashLeft) spend = cashLeft;
            if (spend >= MIN_NOTIONAL_UNITS) {
              rebalBuys.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
              cashLeft -= spend;
            }
          } else if (diff <= -MIN_TRADE_UNITS) {
            const close = state.close(sym);
            if (close !== null) {
              const qty = qtyForValue(state, sym, -diff, close);
              if (qty > 0n && qty < held.qty && state.value(sym, qty) >= MIN_NOTIONAL_UNITS) {
                rebalSells.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
              }
            }
          }
        }
        sells.push(...rebalSells);
        buys.push(...rebalBuys);
      }
    }

    const orders: (SellInput | BuyInput)[] = [...sells, ...buys];
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
