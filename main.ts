import { BPS, runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const HORIZONS = [12, 24, 48];
const PERIOD = 8;
const LEADERS = 4;
const STARTER_BPS = 50;
const MAX_BPS = 2400;
const RISK = 0.001; // Target hourly volatility contribution of one position at full breadth.

const history = new Map<string, number[]>();
const peaks = new Map<string, number>();
const exiting = new Set<string>();
const starters = new Set<string>();
let highWater = 0n;
let halted = false;

type Signal = { symbol: string; score: number; fast: number; vol: number; aboveMean: boolean; horizons: number };
const min = (a: bigint, b: bigint) => a < b ? a : b;
const byName = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

// Prices are logs. The scale of a symbol cancels out of each return.
function signal(symbol: string, prices: number[]): Signal | null {
  const end = prices.length - 1;
  if (end < 12) return null;
  const price = prices[end];
  const n = Math.min(24, end);
  let squares = 0;
  let mean = 0;
  for (let i = end; i > end - n; i--) {
    squares += (prices[i] - prices[i - 1]) ** 2;
    if (i > end - 12) mean += prices[i] / 12;
  }
  const vol = Math.max(0.003, Math.sqrt(squares / n));
  const available = HORIZONS.filter(h => end >= h);
  let sum = 0;
  for (const h of available) sum += (price - prices[end - h]) / (vol * Math.sqrt(h));
  return {
    symbol, score: sum / available.length, fast: price - prices[end - 12],
    vol, aboveMean: price > mean, horizons: available.length,
  };
}

function observe(state: BarsState, batch: Batch): Signal[] {
  const fresh = new Set(batch.bars.map(b => b.symbol));
  const signals: Signal[] = [];
  for (const fill of batch.fills) {
    if (fill.status !== 'filled' || fill.side !== 'buy') continue;
    if (batch.seq <= 12) starters.add(fill.symbol);
    if (!peaks.has(fill.symbol)) peaks.set(fill.symbol, Math.log(Number(fill.price)));
  }
  for (const symbol of state.symbols.keys()) {
    const close = state.close(symbol);
    if (close === null) continue;
    // Carry forward through gaps to preserve elapsed hours, but rank only fresh quotes.
    const prices = history.get(symbol) ?? [];
    const price = Math.log(Number(close));
    prices.push(price);
    if (prices.length > 49) prices.shift();
    history.set(symbol, prices);
    const s = signal(symbol, prices);
    if (s && fresh.has(symbol)) signals.push(s);

    if (!state.positions.has(symbol)) {
      peaks.delete(symbol);
      exiting.delete(symbol);
      continue;
    }
    const peak = Math.max(peaks.get(symbol) ?? price, price);
    peaks.set(symbol, peak);
    const trail = s ? Math.max(0.025, Math.min(0.08, 4 * s.vol)) : 0.025;
    if (peak - price >= trail || (s && s.score < 0 && s.fast < 0)) exiting.add(symbol);
  }
  return signals;
}

// Desired weights in basis points. Leave unused risk in cash in weak markets.
function targets(signals: Signal[]): Map<string, number> {
  const rising = signals.filter(s => s.fast > 0 && s.aboveMean && s.score > 0);
  const breadth = Math.min(1, rising.length / 5);
  const leaders = rising.filter(s => s.score >= 0.75 && !exiting.has(s.symbol))
    .sort((a, b) => b.score - a.score || byName(a.symbol, b.symbol))
    .slice(0, LEADERS);
  const weights = new Map<string, number>();
  for (const s of leaders) {
    const confidence = breadth * s.horizons / HORIZONS.length;
    const bps = Math.floor(10_000 * RISK * confidence ** 2 / s.vol);
    weights.set(s.symbol, Math.min(MAX_BPS, bps));
  }
  return weights;
}

// Before the first 12-hour return, take limited exposure to positive hourly moves.
// Reserve places for filled buys only. A refused entry can be replaced next hour.
function openingTargets(batch: Batch): Map<string, number> {
  const green = batch.bars.filter(b => !starters.has(b.symbol) && BigInt(b.c) > BigInt(b.o))
    .sort((a, b) => Number(b.c) / Number(b.o) - Number(a.c) / Number(a.o) || byName(a.symbol, b.symbol));
  return new Map(green.slice(0, LEADERS - starters.size).map(b => [b.symbol, STARTER_BPS]));
}

await runBars({
  onBatch(state, batch) {
    const signals = observe(state, batch);
    if (state.warmingUp) return [];
    if (state.equity > highWater) highWater = state.equity;
    if (state.equity * 100n <= highWater * 85n) halted = true;

    const first = Math.max(12, state.warmupBars);
    const rebalance = batch.seq >= first && (batch.seq - first) % PERIOD === 0;
    const weights = batch.seq < first ? openingTargets(batch) : targets(signals);
    const { caps, fees } = state.hello;
    const minimum = BigInt(fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    const targetValue = (bps: number) => state.equity * BigInt(Math.min(bps, caps.max_weight_bps)) / BPS;
    // Ignore small resizing trades once the initial positions have been reviewed.
    const band = batch.seq === first ? minimum : state.equity / 20n;

    for (const [symbol, pos] of state.positions) {
      if (halted || (rebalance && !weights.has(symbol))) exiting.add(symbol);
      if (orders.length >= caps.max_orders_per_bar) break;
      if (exiting.has(symbol)) {
        // Keep retrying until the account confirms the exit, even after a missing open.
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 10_000 });
      } else if (rebalance) {
        const value = state.value(symbol, pos.qty);
        const excess = value - targetValue(weights.get(symbol)!);
        if (excess >= band && excess >= minimum && value > 0n) {
          const qty = pos.qty * excess / value;
          if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 10_000 });
        }
      }
    }
    if (halted || (!rebalance && batch.seq >= first)) return orders;

    // Sales settle next bar. Spend only cash already in the reported account.
    let cash = state.cash;
    let slots = caps.max_open_positions - state.positions.size;
    for (const [symbol, bps] of weights) {
      if (orders.length >= caps.max_orders_per_bar) break;
      const pos = state.positions.get(symbol);
      if (exiting.has(symbol) || (!pos && slots <= 0)) continue;
      const gap = targetValue(bps) - state.value(symbol, pos?.qty ?? 0n);
      const spend = min(cash, min(gap, state.weightRoom(symbol)));
      if (spend <= 0n || spend < minimum || (pos && spend < band)) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: 150 });
      cash -= spend;
      if (!pos) slots--;
    }
    return orders;
  },
});
