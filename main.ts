// Trend-gated cross-sectional momentum bot for make.fun's
// "Tiny Bot, Easy $2: Beat Buy-and-Hold on Solana" (bars-replay/v1).
//
// Idea: buy-and-hold loses whenever the market falls, and the final window is
// three unseen days of hourly bars. So hold only what is actually trending up,
// rotate into the strongest names, and sit in cash otherwise.
//
//   - Trend filter: a symbol is in an uptrend when its 6-bar EMA sits above its
//     24-bar EMA and its latest close sits above the 24-bar EMA.
//   - Momentum rank: trailing 24-bar return (close now / close 24 bars ago).
//   - Target: the top TOP_N uptrending symbols by 24-bar return, held at most
//     TOP_N at a time, equal weight, each capped at 25% of equity.
//   - Rebalance every REBALANCE_BARS bars; exits are checked every bar, so a
//     name that breaks trend, or closes STOP_BPS below its trailing 24-bar
//     high, is sold at once instead of waiting for the next rebalance.
//   - Sells go out on one bar and buys on the next: a sell's proceeds never
//     fund a buy of the same reply, so entries wait for the cash to land.
//
// Everything is a pure function of the bars seen so far: no clock, no
// environment, no randomness, so two runs produce byte-identical action logs.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

/** Fast EMA span, in bars. */
const FAST_BARS = 4;
/** Slow EMA span and momentum lookback, in bars. */
const SLOW_BARS = 12;
/** Most symbols held at once (25% weight cap each, so at most fully invested). */
const TOP_N = 4;
/** Bars between rebalances. */
const REBALANCE_BARS = 6;
/** Trailing stop: sell when a close sits this far below its 24-bar high, in bps. */
const STOP_BPS = 600;
/** Slippage guard on every order, in bps. */
const MAX_SLIPPAGE_BPS = 500;

/** Each symbol's latest close per batch so far (null before its first bar). */
const closes = new Map<string, (bigint | null)[]>();
/** The next rebalance bar; set from hello (warm-up bars count as history). */
let nextRebalance = SLOW_BARS;
/** Symbols to buy on this batch, chosen on the bar before it (whose sells filled). */
let entering: string[] | null = null;

/** How many symbols the bot holds at most. */
const slots = (state: BarsState): number =>
  Math.min(TOP_N, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);

/** EMA of the last `upto + 1` closes ending at batch `upto`, as a float; null without history. */
function ema(symbol: string, span: number, upto: number): number | null {
  const series = closes.get(symbol);
  if (series === undefined) return null;
  const k = 2 / (span + 1);
  let value: number | null = null;
  for (let i = 0; i <= upto; i++) {
    const c = series[i];
    if (c === null || c === undefined) continue;
    const price = Number(c);
    value = value === null ? price : price * k + value * (1 - k);
  }
  return value;
}

/** True when the symbol is in an uptrend as of batch `seq`. */
function inUptrend(state: BarsState, symbol: string, seq: number): boolean {
  const fast = ema(symbol, FAST_BARS, seq);
  const slow = ema(symbol, SLOW_BARS, seq);
  const close = state.close(symbol);
  if (fast === null || slow === null || close === null) return false;
  return fast > slow && Number(close) > slow;
}

/** Trailing 24-bar return as of batch `seq`, or null without both closes. */
function momentum(symbol: string, seq: number): number | null {
  const series = closes.get(symbol);
  if (series === undefined) return null;
  const now = series[seq];
  const then = series[seq - SLOW_BARS];
  if (now === null || now === undefined || then === null || then === undefined || then === 0n) return null;
  return Number(now) / Number(then) - 1;
}

/** True when the symbol tripped its trailing stop as of batch `seq`. */
function stoppedOut(symbol: string, seq: number): boolean {
  const series = closes.get(symbol);
  if (series === undefined) return false;
  let high: bigint | null = null;
  for (let i = Math.max(0, seq - SLOW_BARS); i <= seq; i++) {
    const c = series[i];
    if (c !== null && c !== undefined && (high === null || c > high)) high = c;
  }
  const close = series[seq];
  if (high === null || close === null || close === undefined) return false;
  // close < high * (1 - STOP_BPS / 10000), in exact integer math.
  return close * 10_000n < high * BigInt(10_000 - STOP_BPS);
}

/** The target set as of batch `seq`: top slots by 24-bar return among uptrending names. */
function target(state: BarsState, seq: number): string[] {
  const ranked: { symbol: string; ret: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (!inUptrend(state, symbol, seq)) continue;
    const ret = momentum(symbol, seq);
    if (ret === null || ret <= 0) continue;
    ranked.push({ symbol, ret });
  }
  // Best return first; Array.prototype.sort is stable, so ties keep universe order.
  ranked.sort((a, b) => (a.ret > b.ret ? -1 : a.ret < b.ret ? 1 : 0));
  return ranked.slice(0, slots(state)).map((x) => x.symbol);
}

/** Buy orders for the symbols of `symbols` not already held, cash split evenly. */
function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = slots(state) - state.positions.size;
  const coming = symbols
    .filter((s) => !state.positions.has(s) && state.close(s) !== null)
    .slice(0, room > 0 ? room : 0);
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(coming.length);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol): BuyInput => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS }));
}

/** Sell orders for every held symbol outside `keep`. */
function sells(state: BarsState, keep: readonly string[]): OrderInput[] {
  return [...state.positions]
    .filter(([symbol]) => !keep.includes(symbol))
    .map(([symbol, p]): OrderInput => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(SLOW_BARS, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      series.push(state.close(symbol));
      closes.set(symbol, series);
    }
    if (state.warmingUp) return [];
    // Entries chosen on the previous bar, whose sells have now filled.
    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    // Exits are checked every bar: a broken trend or a tripped stop sells now.
    const keep = target(state, batch.seq);
    const exitOrders = sells(state, keep);
    // Also sell any held name that stopped out even if it still ranks in target.
    const stopOrders: OrderInput[] = [...state.positions]
      .filter(([symbol]) => keep.includes(symbol) && stoppedOut(symbol, batch.seq))
      .map(([symbol, p]): OrderInput => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }));
    const allSells = [...exitOrders, ...stopOrders];
    if (allSells.length > 0) {
      // Re-buy only target names not held at all: a name just sold for tripping
      // its stop stays out until a later rebalance reconsiders it.
      entering = keep.filter((s) => !state.positions.has(s));
      return allSells;
    }
    if (batch.seq < nextRebalance) return [];
    nextRebalance = batch.seq + REBALANCE_BARS;
    return buys(state, keep);
  },
});
