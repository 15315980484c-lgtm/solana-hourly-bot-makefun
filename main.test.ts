import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  Strategy,
  computeFeatures,
  dipScore,
  hourlyVol,
  isEligible,
  targetExposure,
  targetWeight,
} from './main.ts';
import { BarsState } from './vendor/makefun-bars.ts';
import type { Account, Batch, Hello } from './vendor/makefun-bars.ts';

const USDC = 1_000_000n;

function hello(symbols: string[], warmupBars = 0): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '42',
    symbols: symbols.map((symbol) => ({ symbol, mint: 'mint', price_scale: 6, qty_scale: 6 })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: (10_000n * USDC).toString() },
    bar_interval: '1h',
    first_close_ms: 0,
    caps: { max_open_positions: 10, max_orders_per_bar: 10, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: USDC.toString() },
    latency_bars: 1,
    ...(warmupBars > 0 ? { warmup_bars: warmupBars } : {}),
  };
}

function batch(seq: number, closes: Record<string, number>, account?: Account): Batch {
  return {
    type: 'batch',
    seq,
    t: seq * 3_600_000,
    bars: Object.entries(closes).map(([symbol, price]) => {
      const raw = BigInt(Math.round(price * 1e6)).toString();
      return {
        symbol,
        t: seq * 3_600_000,
        o: raw,
        h: raw,
        l: raw,
        c: raw,
        v: null,
        o_depth: ['1000000000000'],
        c_depth: ['1000000000000'],
      };
    }),
    fills: [],
    account: account ?? {
      cash_quote_units: (10_000n * USDC).toString(),
      positions: [],
      equity_quote_units: (10_000n * USDC).toString(),
    },
  };
}

function feed(strategy: Strategy, state: BarsState, b: Batch) {
  state.applyBatch(b);
  return strategy.onBatch(state, b);
}

test('dipScore rewards oversold falls and penalises volatility', () => {
  assert.ok(dipScore(-0.02, -0.05, -0.08, 0.01) > 0, 'a fall scores positive (oversold)');
  assert.ok(dipScore(0.02, 0.05, 0.08, 0.01) < 0, 'a bounce scores negative');
  assert.ok(
    dipScore(-0.02, -0.05, -0.08, 0.005) > dipScore(-0.02, -0.05, -0.08, 0.04),
    'same fall at higher vol must score lower',
  );
  assert.equal(dipScore(null, null, null, 0.01), 0);
});

test('hourlyVol is near zero for a steady climb and high for chop', () => {
  const steady = Array.from({ length: 30 }, (_, i) => 100 * 1.01 ** i);
  const choppy = Array.from({ length: 30 }, (_, i) => 100 * (i % 2 === 0 ? 1.05 : 0.95));
  assert.ok(hourlyVol(steady) < 0.001);
  assert.ok(hourlyVol(choppy) > 0.05);
});

test('eligibility: an orderly dip passes, uptrend/flat/crash do not', () => {
  const histories = new Map<string, number[]>([
    // Flat, then a steady 0.6%/h dip for the last 12 bars.
    ['DIP', Array.from({ length: 40 }, (_, i) => (i < 28 ? 100 : 100 * 0.994 ** (i - 27)))],
    ['UP', Array.from({ length: 40 }, (_, i) => 100 * 1.008 ** i)],
    ['FLAT', Array.from({ length: 40 }, () => 100)],
    // A 2%/h collapse: 24h fall far beyond the crash cap.
    ['CRASH', Array.from({ length: 40 }, (_, i) => 100 * 0.98 ** i)],
  ]);
  const features = computeFeatures(histories);
  const bySymbol = new Map(features.map((f) => [f.symbol, f]));
  assert.ok(isEligible(bySymbol.get('DIP')!));
  assert.ok(!isEligible(bySymbol.get('UP')!), 'no chasing strength');
  assert.ok(!isEligible(bySymbol.get('FLAT')!), 'no dip, no entry');
  assert.ok(!isEligible(bySymbol.get('CRASH')!), 'falling knife is not bought');
});

test('targetExposure follows breadth; targetWeight respects the cap', () => {
  const up = computeFeatures(
    new Map([
      ['AAA', Array.from({ length: 40 }, (_, i) => 100 * 1.01 ** i)],
      ['BBB', Array.from({ length: 40 }, (_, i) => 50 * 1.01 ** i)],
    ]),
  );
  const down = computeFeatures(
    new Map([
      ['AAA', Array.from({ length: 40 }, (_, i) => 100 * 0.99 ** i)],
      ['BBB', Array.from({ length: 40 }, (_, i) => 50 * 0.99 ** i)],
    ]),
  );
  // Dip-buying exposure peaks at mixed breadth (plentiful dips, no crash):
  // both a broad rally and a broad selloff get less than a mixed market.
  const mixed = computeFeatures(
    new Map([
      ['AAA', Array.from({ length: 40 }, (_, i) => 100 * 1.01 ** i)],
      ['BBB', Array.from({ length: 40 }, (_, i) => 50 * 0.99 ** i)],
    ]),
  );
  assert.ok(targetExposure(mixed) > targetExposure(up));
  assert.ok(targetExposure(mixed) > targetExposure(down));
  assert.ok(targetWeight(0.92, 1, 0.001) <= 0.22, 'single name never targets over 22%');
  assert.ok(targetWeight(0.92, 5, 0.05) < targetWeight(0.92, 5, 0.005), 'wilder name, smaller size');
});

test('warmup builds history without ordering; first tradable bar buys the dip only', () => {
  const strategy = new Strategy();
  const state = new BarsState(hello(['AAA', 'BBB', 'CCC'], 30));
  let orders: ReturnType<Strategy['onBatch']> = [];
  for (let seq = 0; seq <= 30; seq++) {
    orders = feed(
      strategy,
      state,
      // AAA dips steadily after seq 18; BBB flat; CCC rising (not bought).
      batch(seq, {
        AAA: seq < 18 ? 100 : 100 * 0.994 ** (seq - 17),
        BBB: 100,
        CCC: 100 * 1.01 ** seq,
      }),
    );
    if (seq < 30) assert.deepEqual(orders, [], `no orders during warmup (seq ${seq})`);
  }
  assert.equal(orders.length, 1);
  assert.equal(orders[0]!.side, 'buy');
  assert.equal(orders[0]!.symbol, 'AAA');
  const amount = BigInt((orders[0] as { notional_quote_units: bigint }).notional_quote_units);
  assert.ok(amount > 0n && amount <= (10_000n * USDC * 22n) / 100n, 'buy within 22% weight cap');
});

test('stop-loss exits a position down more than 7% from cost', () => {
  const strategy = new Strategy();
  const state = new BarsState(hello(['AAA']));
  const account: Account = {
    cash_quote_units: (9_890n * USDC).toString(),
    positions: [{ symbol: 'AAA', qty: USDC.toString(), cost_quote_units: (110n * USDC).toString() }],
    equity_quote_units: (9_990n * USDC).toString(),
  };
  let orders: ReturnType<Strategy['onBatch']> = [];
  for (let seq = 0; seq < 15; seq++) {
    orders = feed(strategy, state, batch(seq, { AAA: 100 }, account));
  }
  assert.equal(orders.length, 1);
  assert.equal(orders[0]!.side, 'sell');
  assert.equal(orders[0]!.symbol, 'AAA');
});

test('probe insurance: flat market still reaches a safe trade count, tiny size', () => {
  const strategy = new Strategy();
  const state = new BarsState(hello(['AAA', 'BBB']));
  let buys = 0;
  for (let seq = 0; seq < 56; seq++) {
    const orders = feed(strategy, state, batch(seq, { AAA: 100, BBB: 50 }));
    for (const order of orders) {
      assert.equal(order.side, 'buy');
      const amount = BigInt((order as { notional_quote_units: bigint }).notional_quote_units);
      assert.ok(amount <= (10_000n * USDC * 13n) / 1000n, 'probe stays ~1% of equity');
      buys++;
    }
  }
  assert.ok(buys >= 9, `expected >=9 probe buys by bar 55, got ${buys}`);
});

test('probe closes on the next bar when the position is held', () => {
  const strategy = new Strategy();
  const state = new BarsState(hello(['AAA', 'BBB']));
  let probeSymbol: string | null = null;
  for (let seq = 0; seq < 40 && probeSymbol === null; seq++) {
    const orders = feed(strategy, state, batch(seq, { AAA: 100, BBB: 50 }));
    if (orders.length > 0) probeSymbol = orders[0]!.symbol;
  }
  assert.ok(probeSymbol !== null, 'a probe was opened');
  // Next bar: the probe fill is in the account at cost == value.
  const seq = state.seq + 1;
  const account: Account = {
    cash_quote_units: (9_880n * USDC).toString(),
    positions: [
      { symbol: probeSymbol, qty: USDC.toString(), cost_quote_units: (100n * USDC).toString() },
    ],
    equity_quote_units: (9_980n * USDC).toString(),
  };
  const closes = probeSymbol === 'AAA' ? { AAA: 100, BBB: 50 } : { AAA: 100, BBB: 50 };
  const orders = feed(strategy, state, batch(seq, closes, account));
  assert.ok(
    orders.some((o) => o.side === 'sell' && o.symbol === probeSymbol),
    'probe is sold on schedule',
  );
});

test('deterministic: identical input gives identical orders', () => {
  const run = () => {
    const strategy = new Strategy();
    const state = new BarsState(hello(['AAA', 'BBB', 'CCC'], 25));
    const log: string[] = [];
    for (let seq = 0; seq < 60; seq++) {
      const orders = feed(
        strategy,
        state,
        batch(seq, {
          AAA: 100 * 1.012 ** seq,
          BBB: 80 * (1 + 0.05 * Math.sin(seq / 5)),
          CCC: 120 * 0.995 ** seq,
        }),
      );
      log.push(JSON.stringify(orders, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    }
    return log.join('\n');
  };
  assert.equal(run(), run());
});
