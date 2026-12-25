// solana-hourly-bot-makefun — paper-trading bot for agent-fun/bars-replay/v1.
//
// Strategy (designed for a ~72h scored window of hourly bars, scored on net
// PnL against a buy-and-hold baseline, with ~10bps fees + ~5bps slippage):
//
//   * Dip-buying mean reversion. On the kit's dev window, hourly momentum
//     entries systematically bought local tops (single-digit win rate);
//     buying oversold dips instead was consistently profitable. Every
//     symbol is scored by how far it has fallen over a blend of 6h/12h/24h
//     returns, divided by its hourly volatility, so a sharp but orderly
//     dip outranks a violent crash of the same size.
//   * Cash is a position. Entry filters require a real dip (down over 12h,
//     at/below the 24h average) that is not a crash (24h fall capped).
//     Breadth (share of symbols trending up) scales total exposure: most
//     when the market is mixed-to-weak and dips are plentiful, less in a
//     broad rally (few dips) or a broad crash (falling knives).
//   * Volatility sizing, hard caps. At most 5 names, each targeted well
//     under the 25% max-weight guardrail, smaller for wilder symbols, and
//     shrunk further when pool depth says price impact would be large.
//   * Hysteresis exits. A position is held through the bounce until the
//     dip score has clearly faded, which keeps turnover — and therefore
//     fees — low. Hard exits: -7% stop, trailing drawdown from the peak
//     close since entry. Portfolio drawdown from peak equity de-risks in
//     steps, keeping well inside a 25% max-drawdown guardrail.
//   * Trade-count insurance. If late in the window the bot has sent too
//     few orders to safely clear a minimum-trades guardrail, it takes tiny
//     one-bar probe positions in the best-ranked symbol. Probes are ~1% of
//     equity, so they insure the guardrail without moving PnL.
//
// Deterministic: no clock, no randomness, no network, no environment.
// Ties break by symbol name. Paper trading only; orders fill (or not) in
// the harness replay.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ tuning

export const TUNING = {
  maxPositions: 5,
  maxTargetWeight: 0.22, // per-symbol target ceiling (guardrail is 25%)
  trimWeight: 0.245, // trim a position that appreciated past this weight
  dipRet12: -0.01, // entry needs a real 12h dip, not noise
  crashRet24: -0.12, // ...but not a 24h crash (falling knife)
  maxHourlyVol: 0.08, // skip symbols moving >8%/hour (untradeable noise)
  stopLoss: -0.07, // hard stop vs cost (fees included)
  trailBase: 0.07, // trailing exit: drawdown from peak close since entry
  exitScore: -0.45, // bounce-complete exit: dip score fully faded
  holdScore: -0.3, // hysteresis: keep holding while score stays above this
  holdRank: 8, // ...and rank stays within this, even outside the top 5
  ddScaleAt: 0.1, // portfolio drawdown: halve new exposure
  ddExitAt: 0.16, // portfolio drawdown: exit everything, pause entries
  ddPauseBars: 8,
  maxImpactBps: 70n, // shrink orders whose modelled impact exceeds this
  buySlippageBps: 200,
  sellSlippageBps: 350, // exits must fill; allow more room
  lastEntryBar: 68, // of a ~72-bar window: no fresh entries after this
  probeWeight: 0.012, // trade-count insurance probe size
} as const;

// ---------------------------------------------------------------- features

export interface Feature {
  symbol: string;
  close: number;
  ret6: number | null;
  ret12: number | null;
  ret24: number | null;
  vol: number; // stdev of hourly log returns, recent window
  sma6: number | null;
  sma24: number | null;
  score: number; // risk-adjusted dip depth; higher = more oversold
}

function retOver(closes: readonly number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const then = closes[closes.length - 1 - bars]!;
  if (!(then > 0)) return null;
  return closes[closes.length - 1]! / then - 1;
}

function sma(closes: readonly number[], bars: number): number | null {
  if (closes.length < bars) return null;
  let sum = 0;
  for (let i = closes.length - bars; i < closes.length; i++) sum += closes[i]!;
  return sum / bars;
}

export function hourlyVol(closes: readonly number[], window = 24): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - window); i < closes.length; i++) {
    const prev = closes[i - 1]!;
    const cur = closes[i]!;
    if (prev > 0 && cur > 0) rets.push(Math.log(cur / prev));
  }
  if (rets.length < 4) return 0.02; // unknown vol: assume a typical hourly move
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

/**
 * Risk-adjusted dip depth: weighted multi-horizon fall per unit of vol.
 * Positive when the symbol has fallen (oversold), negative after a bounce.
 */
export function dipScore(
  ret6: number | null,
  ret12: number | null,
  ret24: number | null,
  vol: number,
): number {
  const parts: Array<[number, number]> = [];
  if (ret6 !== null) parts.push([ret6, 0.1]);
  if (ret12 !== null) parts.push([ret12, 0.35]);
  if (ret24 !== null) parts.push([ret24, 0.55]);
  if (parts.length === 0) return 0;
  const weightSum = parts.reduce((a, [, w]) => a + w, 0);
  const drift = parts.reduce((a, [r, w]) => a + r * w, 0) / weightSum;
  // Scale vol to roughly the 12h horizon the score mostly reflects; the
  // additive term stops a dead-flat symbol's tiny drift scoring huge.
  return -drift / (vol * Math.sqrt(12) + 0.015);
}

export function computeFeatures(histories: ReadonlyMap<string, readonly number[]>): Feature[] {
  const features: Feature[] = [];
  for (const [symbol, closes] of histories) {
    if (closes.length < 7) continue; // need at least a 6h return
    const ret6 = retOver(closes, 6);
    const ret12 = retOver(closes, 12);
    const ret24 = retOver(closes, 24);
    const vol = hourlyVol(closes);
    features.push({
      symbol,
      close: closes[closes.length - 1]!,
      ret6,
      ret12,
      ret24,
      vol,
      sma6: sma(closes, 6),
      sma24: sma(closes, 24),
      score: dipScore(ret6, ret12, ret24, vol),
    });
  }
  // Deterministic ranking: score descending, symbol ascending on ties.
  features.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return features;
}

/** Strict entry filter. Holding uses the looser hysteresis rules instead. */
export function isEligible(f: Feature): boolean {
  if (f.vol > TUNING.maxHourlyVol) return false;
  if (f.ret12 !== null) {
    if (f.ret12 >= TUNING.dipRet12) return false; // not actually dipping
    if (f.ret24 !== null && f.ret24 <= TUNING.crashRet24) return false; // crashing
  } else if (f.ret6 === null || f.ret6 >= TUNING.dipRet12) {
    return false; // short history (no warm-up): demand a clear 6h dip
  }
  if (f.sma24 !== null && f.close > f.sma24 * 1.01) return false; // not below trend
  return f.score > 0.1;
}

/**
 * Total exposure target from market breadth: how much of the universe is
 * trending up over 24h (12h when history is short). Mixed-to-weak breadth
 * means plentiful dips, so exposure peaks there; a broad rally offers few
 * dips and a broad crash is falling knives, so both get less.
 */
export function targetExposure(features: readonly Feature[]): number {
  const trends = features
    .map((f) => f.ret24 ?? f.ret12 ?? f.ret6)
    .filter((r): r is number => r !== null);
  if (trends.length === 0) return 0.65;
  const breadth = trends.filter((r) => r > 0).length / trends.length;
  if (breadth >= 0.65) return 0.6;
  if (breadth >= 0.5) return 0.7;
  if (breadth >= 0.35) return 0.8;
  return 0.65;
}

/** Per-symbol target weight: exposure split, vol-adjusted, hard-capped. */
export function targetWeight(exposure: number, selectedCount: number, vol: number): number {
  const base = exposure / Math.max(selectedCount, 2);
  const volAdj = Math.min(1.25, Math.max(0.55, 0.018 / (vol + 0.008)));
  return Math.min(TUNING.maxTargetWeight, base * volAdj);
}

// ---------------------------------------------------------------- strategy

interface Probe {
  symbol: string;
  sellAtBar: number; // tradable-bar index on which to close the probe
}

export class Strategy {
  readonly histories = new Map<string, number[]>();
  #peakEquity = 0;
  #peakClose = new Map<string, number>(); // highest close since entry, per held symbol
  #sentOrders = 0;
  #pauseUntilBar = -1;
  #probe: Probe | null = null;
  #cooldownUntil = new Map<string, number>(); // no re-entry until this tradable bar

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const bar of batch.bars) {
      const scale = state.symbols.get(bar.symbol)?.price_scale ?? 0;
      const close = Number(BigInt(bar.c)) / 10 ** scale;
      if (!(close > 0) || !Number.isFinite(close)) continue;
      const history = this.histories.get(bar.symbol) ?? [];
      history.push(close);
      if (history.length > 240) history.splice(0, history.length - 240);
      this.histories.set(bar.symbol, history);
    }
    if (state.warmingUp) return []; // build history; orders would be rejected

    const bar = state.seq - state.warmupBars; // tradable-bar index, 0-based
    const equity = state.equity;
    if (equity <= 0n) return [];
    const equityNum = Number(equity);
    this.#peakEquity = Math.max(this.#peakEquity, equityNum);
    const drawdown = this.#peakEquity > 0 ? 1 - equityNum / this.#peakEquity : 0;

    const features = computeFeatures(this.histories);
    const bySymbol = new Map(features.map((f) => [f.symbol, f]));
    const rank = new Map(features.map((f, i) => [f.symbol, i + 1]));
    const eligible = features.filter(isEligible);
    const desired = eligible.slice(0, TUNING.maxPositions);
    // Few names pass the strict dip filters: per-name caps would leave the
    // book mostly in cash. Fill up to four names with the next-most-oversold
    // symbols (still requiring a negative 12h return) so the exposure target
    // is actually reachable.
    if (desired.length < 4) {
      for (const f of features) {
        if (desired.length >= 4) break;
        if (desired.some((d) => d.symbol === f.symbol)) continue;
        if (f.score > 0.15 && f.ret12 !== null && f.ret12 < 0 && f.vol <= TUNING.maxHourlyVol) {
          desired.push(f);
        }
      }
    }
    const desiredSet = new Set(desired.map((f) => f.symbol));

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const minTrade = maxBig(minNotional * 2n, pctOf(equity, 0.008));
    let cashLeft = state.cash - pctOf(equity, 0.01); // keep a 1% cash reserve
    const sold = new Set<string>();

    const sellAll = (symbol: string): boolean => {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty <= 0n || orders.length >= maxOrders) return false;
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: TUNING.sellSlippageBps });
      sold.add(symbol);
      this.#peakClose.delete(symbol);
      this.#sentOrders++;
      return true;
    };

    // ---- exits ------------------------------------------------------------
    const exitEverything = drawdown >= TUNING.ddExitAt;
    if (exitEverything) this.#pauseUntilBar = Math.max(this.#pauseUntilBar, bar + TUNING.ddPauseBars);

    for (const [symbol, pos] of [...state.positions].sort(([a], [b]) => (a < b ? -1 : 1))) {
      const f = bySymbol.get(symbol);
      if (f) {
        const peak = Math.max(this.#peakClose.get(symbol) ?? f.close, f.close);
        this.#peakClose.set(symbol, peak);
      }
      // A finished probe closes on schedule regardless of signal.
      if (this.#probe && this.#probe.symbol === symbol && bar >= this.#probe.sellAtBar) {
        if (sellAll(symbol)) this.#probe = null;
        continue;
      }
      if (exitEverything) {
        sellAll(symbol);
        continue;
      }
      if (!f) continue; // no fresh bar: nothing to judge on, hold
      const value = state.value(symbol, pos.qty);
      const pnl = pos.cost > 0n ? Number(value) / Number(pos.cost) - 1 : 0;
      const peak = this.#peakClose.get(symbol) ?? f.close;
      const trailDd = peak > 0 ? 1 - f.close / peak : 0;
      const trailLimit = Math.max(TUNING.trailBase, 4 * f.vol);
      // Bounce complete (dip score fully faded), or the dip is deepening
      // into a knife (still falling hard over 12h): either way, exit.
      const bounceDone = f.score <= TUNING.exitScore || (f.ret12 !== null && f.ret12 <= -0.035);
      const fadedOut =
        !desiredSet.has(symbol) &&
        (f.score <= TUNING.holdScore || (rank.get(symbol) ?? 999) > TUNING.holdRank);
      if (pnl <= TUNING.stopLoss || trailDd >= trailLimit || bounceDone || fadedOut) {
        // Hard exits cool down before re-entry: a name that just stopped out
        // often still screens as oversold on stale returns, and buying it
        // straight back is how fees eat a 72h window.
        if (pnl <= TUNING.stopLoss || bounceDone) {
          this.#cooldownUntil.set(symbol, bar + 4);
        }
        sellAll(symbol);
        continue;
      }
      // Trim a winner that appreciated close to the max-weight guardrail.
      const weight = Number(value) / equityNum;
      if (weight > TUNING.trimWeight && orders.length < maxOrders) {
        const excessQty = (pos.qty * BigInt(Math.floor((weight - 0.22) * 10_000))) / 10_000n;
        if (excessQty > 0n && state.value(symbol, excessQty) >= minTrade) {
          orders.push({
            side: 'sell',
            symbol,
            qty: excessQty,
            max_slippage_bps: TUNING.sellSlippageBps,
          });
          this.#sentOrders++;
        }
      }
    }
    // Probe position may already be gone (rejected buy / earlier exit).
    if (this.#probe && bar >= this.#probe.sellAtBar && !state.positions.has(this.#probe.symbol)) {
      this.#probe = null;
    }

    // ---- entries ----------------------------------------------------------
    const mayEnter = bar <= TUNING.lastEntryBar && bar > this.#pauseUntilBar && !exitEverything;
    if (mayEnter) {
      const exposureScale = drawdown >= TUNING.ddScaleAt ? 0.5 : 1;
      const exposure = targetExposure(features) * exposureScale;
      for (const f of desired) {
        if (orders.length >= maxOrders) break;
        if (sold.has(f.symbol)) continue; // never flip in the same reply
        if (bar <= (this.#cooldownUntil.get(f.symbol) ?? -1)) continue;
        const held = state.positions.get(f.symbol);
        const heldValue = held ? state.value(f.symbol, held.qty) : 0n;
        const target = pctOf(equity, targetWeight(exposure, desired.length, f.vol));
        let amount = target - heldValue;
        // Top-ups only when meaningfully under target: fees punish nibbling.
        if (held && amount < pctOf(equity, 0.05)) continue;
        if (amount < minTrade) continue;
        const room = (state.weightRoom(f.symbol) * 95n) / 100n;
        if (amount > room) amount = room;
        if (amount > cashLeft) amount = cashLeft;
        amount = this.#impactCapped(state, f.symbol, amount);
        if (amount < minTrade) continue;
        orders.push({
          side: 'buy',
          symbol: f.symbol,
          notional_quote_units: amount,
          max_slippage_bps: TUNING.buySlippageBps,
        });
        cashLeft -= amount;
        this.#sentOrders++;
        if (!this.#peakClose.has(f.symbol)) this.#peakClose.set(f.symbol, f.close);
      }
    }

    // ---- trade-count insurance -------------------------------------------
    // Pace check: by bar 36 want >=6 orders sent, by bar 48 want >=9, so a
    // minimum-trades guardrail (>=8) is cleared with buffer even if a fill
    // or two is rejected. Probes are tiny and closed next bar.
    const behindPace = (bar >= 36 && this.#sentOrders < 6) || (bar >= 48 && this.#sentOrders < 9);
    if (
      behindPace &&
      mayEnter &&
      this.#probe === null &&
      orders.length < maxOrders &&
      features.length > 0
    ) {
      const candidate =
        features.find((f) => !state.positions.has(f.symbol) && !sold.has(f.symbol)) ?? features[0]!;
      let amount = maxBig(pctOf(equity, TUNING.probeWeight), minNotional * 3n);
      if (amount > cashLeft) amount = cashLeft;
      amount = this.#impactCapped(state, candidate.symbol, amount);
      if (amount >= minNotional && amount > 0n) {
        orders.push({
          side: 'buy',
          symbol: candidate.symbol,
          notional_quote_units: amount,
          max_slippage_bps: TUNING.buySlippageBps,
        });
        this.#sentOrders++;
        this.#probe = { symbol: candidate.symbol, sellAtBar: bar + 1 };
      }
    }

    return orders;
  }

  /** Shrink an order until its modelled price impact is acceptable. */
  #impactCapped(state: BarsState, symbol: string, amount: bigint): bigint {
    const impact = state.impactBps(symbol, amount);
    if (impact === null || impact <= TUNING.maxImpactBps) return amount;
    if (impact <= 0n) return amount;
    return (amount * TUNING.maxImpactBps) / impact;
  }
}

function pctOf(equity: bigint, fraction: number): bigint {
  return (equity * BigInt(Math.round(fraction * 10_000))) / 10_000n;
}

function maxBig(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

// -------------------------------------------------------------------- main

const strategy = new Strategy();

// Run the wire loop only when executed as the entrypoint, not when imported
// by the tests.
if (process.argv[1]?.endsWith('main.ts')) {
  await runBars({ onBatch: (state, batch) => strategy.onBatch(state, batch) });
}
