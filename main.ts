import { BPS, runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 12;
const SLOW_SPAN = 48;
const MACRO_SPAN = 144;
const ATR_SPAN = 20;

const MIN_ATR_PCT = 0.0005;
const ENTRY_MOM_BARS = 6;
const ENTRY_MOM_MIN = 0.0012;
const TREND_EXIT_BUFFER = 0.0018;
const MIN_HOLD_BARS = 12;
const HARD_STOP_PCT = 0.020;
const TRAIL_STOP_PCT = 0.016;
const COOLDOWN_BARS = 12;
const MAX_IMPACT_BPS = 40;
const MAX_SLIPPAGE_BPS = 100;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function makeEma(span: number): Ema {
  return { span, warm: [], value: null };
}

function updateEma(ema: Ema, x: number): number | null {
  if (ema.value !== null) {
    ema.value += (2 / (ema.span + 1)) * (x - ema.value);
    return ema.value;
  }
  ema.warm.push(x);
  if (ema.warm.length === ema.span) {
    let sum = 0;
    for (const v of ema.warm) sum += v;
    ema.value = sum / ema.span;
  }
  return ema.value;
}

const fastEma = makeEma(FAST_SPAN);
const slowEma = makeEma(SLOW_SPAN);
const macroEma = makeEma(MACRO_SPAN);
const atrEma = makeEma(ATR_SPAN);

const closes: number[] = [];
let prevClose: number | null = null;
let entryPrice: number | null = null;
let entryBar = 0;
let peakSinceEntry = 0;
let cooldown = 0;
let barCount = 0;

function onBar(bar: Bar): { fast: number | null; slow: number | null; macro: number | null; atr: number | null; close: number } {
  const h = Number(bar.h);
  const l = Number(bar.l);
  const c = Number(bar.c);
  const tr = prevClose === null ? h - l : Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose));
  prevClose = c;
  closes.push(c);
  if (closes.length > 64) closes.shift();

  const fast = updateEma(fastEma, c);
  const slow = updateEma(slowEma, c);
  const macro = updateEma(macroEma, c);
  const atr = updateEma(atrEma, tr);
  return { fast, slow, macro, atr, close: c };
}

function decide(state: BarsState, bar: Bar): OrderInput[] {
  barCount++;
  if (cooldown > 0) cooldown--;

  const { fast, slow, macro, atr, close } = onBar(bar);
  if (state.warmingUp || fast === null || slow === null || macro === null || atr === null) {
    return [];
  }

  const held = state.positions.get(SYMBOL);
  const { caps, fees } = state.hello;

  if (held !== undefined && held.qty > 0n) {
    if (entryPrice === null) {
      entryPrice = close;
      entryBar = barCount;
      peakSinceEntry = close;
    } else if (close > peakSinceEntry) {
      peakSinceEntry = close;
    }

    const heldBars = barCount - entryBar;
    const hitHardStop = close <= entryPrice * (1 - HARD_STOP_PCT);
    const hitTrailStop = close <= peakSinceEntry * (1 - TRAIL_STOP_PCT);
    const trendBroken = heldBars >= MIN_HOLD_BARS && fast < slow * (1 - TREND_EXIT_BUFFER) && close < slow;

    if (hitHardStop || hitTrailStop || trendBroken) {
      if (hitHardStop || hitTrailStop) cooldown = COOLDOWN_BARS;
      entryPrice = null;
      peakSinceEntry = 0;
      const sell: SellInput = {
        side: 'sell',
        symbol: SYMBOL,
        qty: held.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      };
      return [sell];
    }
    return [];
  }

  entryPrice = null;
  peakSinceEntry = 0;

  if (cooldown > 0 || closes.length <= ENTRY_MOM_BARS) return [];
  const pastClose = closes[closes.length - 1 - ENTRY_MOM_BARS];
  const mom = pastClose > 0 ? (close - pastClose) / pastClose : 0;
  const atrPct = close > 0 ? atr / close : 0;

  const trendUp = fast > slow && close > macro && close > fast;
  const strongMove = mom >= ENTRY_MOM_MIN && atrPct >= MIN_ATR_PCT;

  if (!trendUp || !strongMove) return [];

  const maxByWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const targetCash = (state.cash * 9950n) / BPS;
  let notional = targetCash < maxByWeight ? targetCash : maxByWeight;
  const depth = state.depthAt(SYMBOL);
  if (depth > 0n && state.impactBps(SYMBOL, notional) > MAX_IMPACT_BPS) {
    const capped = (depth * BigInt(MAX_IMPACT_BPS)) / BPS;
    if (capped < notional) notional = capped;
  }
  if (notional < BigInt(fees.min_notional_quote_units)) return [];

  entryPrice = close;
  entryBar = barCount;
  peakSinceEntry = close;
  const buy: BuyInput = {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: notional,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
  return [buy];
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      if (bar.symbol === SYMBOL) {
        return decide(state, bar);
      }
    }
    return [];
  },
});
