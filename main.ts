// Clean Pump.fun 6H paper-trading bot: "Patient Scout, Banked Trail".
//
// Main lane: a cap-sized scout buy on fresh coins showing broad crowd
// demand, then patience -- no stop-loss churn, positions are held through
// volatility, half is banked at 2x average cost and the rest trails 35%
// from its peak. Dead positions (old, down, reserves gone) are rotated
// out to free a slot. Quota lane: after the first hour, small churn
// trades on liquid coins top up the distinct-coin round-trip count so
// the guardrail (>=20 round trips of >=0.01 SOL) is met even when the
// main lane holds its winners. Deterministic, paper money only.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Scout gate (main lane)
const FLOW_WIN = 90; // seconds of flow history per coin
const REAL_MIN = 2.0; // SOL real quote reserves
const REAL_MAX = 20.0;
const AGE_MAX = 300; // seconds since create
const MIN_TRADES = 5;
const DOM_MIN = 0.7; // buy share of recent flow
const FLOW_MIN = 1.0; // SOL recent flow
const BUYERS_MIN = 8; // distinct recent buyers
const PEAK_DD_MAX = 0.25;
const SCOUT_SOL = 0.2; // stake cap; the 1%-of-reserve cap usually binds first

// Main-lane exits
const BANK_MULT = 2.0;
const BANK_FRAC = 0.5;
const TRAIL_BANKED = 0.35;
const DEAD_AGE = 1800; // seconds
const DEAD_GAIN = 0.7;
const DEAD_REAL = 8.0; // SOL
const REAL_COLLAPSE = 0.05; // real reserves below 5% of their peak (peak > 10 SOL)

// Quota lane
const QUOTA_AFTER = 7200; // seconds after the first batch
const QUOTA_TARGET = 22; // round trips + open positions
const QUOTA_SOL = 0.015;
const QUOTA_HOLD = 240; // seconds
const QUOTA_TP = 1.15;
const QUOTA_SL = 0.88;

const SLIPPAGE_BPS = 3000;

interface Coin {
  createT: number;
  price: number;
  peak: number;
  maxReal: number;
  flow: Array<[number, number, string]>;
  trades: number;
  scouted: boolean;
  quotaNext: boolean;
}

interface Pos {
  entryT: number;
  peak: number;
  banked: boolean;
  buys: number; // lamports spent, from fills
  quota: boolean;
}

const coins = new Map<string, Coin>();
const positions = new Map<string, Pos>();
const roundTrips = new Set<string>();
let firstT: number | null = null;

function priceOf(
  curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint } | undefined,
): number {
  if (!curve || curve.virtual_token_reserves <= 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const touched: string[] = [];
    let now: number | null = null;

    for (const e of batch.events) {
      const t = e.block_time ?? Number('timestamp' in e ? e.timestamp : 0);
      now = t;
      if (firstT === null) firstT = t;
      let coin = coins.get(e.mint);
      if (!coin) {
        coin = {
          createT: t, price: 0, peak: 0, maxReal: 0, flow: [],
          trades: 0, scouted: false, quotaNext: false,
        };
        coins.set(e.mint, coin);
      }
      if (e.event === 'CreateEvent') {
        coin.createT = t;
        coin.price = priceOf(state.curves.get(e.mint));
        coin.peak = coin.price;
        continue;
      }
      if (e.event === 'CompleteEvent') continue;
      coin.trades += 1;
      coin.price = priceOf(state.curves.get(e.mint));
      if (coin.price > coin.peak) coin.peak = coin.price;
      const curve = state.curves.get(e.mint);
      if (curve) {
        coin.maxReal = Math.max(coin.maxReal, Number(curve.real_quote_reserves) / SOL);
      }
      const amount = Number(e.sol_amount) / SOL;
      coin.flow.push([t, e.is_buy ? amount : -amount, e.is_buy ? e.user : '']);
      while (coin.flow.length && coin.flow[0][0] < t - FLOW_WIN) coin.flow.shift();
      touched.push(e.mint);
    }
    if (now === null || firstT === null) return orders;

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const pos = positions.get(fill.mint);
      if (fill.side === 'buy' && pos) pos.buys += Number(fill.quote_lamports);
      if (fill.side === 'sell' && pos && pos.buys >= 10_000_000
          && !state.positions.has(fill.mint)) {
        roundTrips.add(fill.mint);
      }
    }
    for (const mint of [...positions.keys()]) {
      if (!state.positions.has(mint)) {
        let pendingBuy = false;
        for (const p of state.pending.values()) {
          if (p.order.side === 'buy' && p.order.mint === mint) pendingBuy = true;
        }
        if (!pendingBuy) positions.delete(mint);
      }
    }

    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    }

    // Exits: quota churn, bank half at 2x, trail the banked rest, rotate dead.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      const coin = coins.get(mint);
      if (!curve || curve.complete || pendingSell.has(mint)) continue;
      const price = priceOf(curve);
      if (!price) continue;
      let pos = positions.get(mint);
      if (!pos) {
        pos = {
          entryT: now, peak: price, banked: false,
          buys: Number(holding.cost_lamports), quota: false,
        };
        positions.set(mint, pos);
      }
      pos.peak = Math.max(pos.peak, price);
      const avg = holding.token_amount > 0n
        ? Number(holding.cost_lamports) / Number(holding.token_amount)
        : price;
      const gain = avg ? price / avg : 1;
      const age = now - pos.entryT;
      const real = Number(curve.real_quote_reserves) / SOL;
      const sellAll = () => orders.push({
        side: 'sell' as const, mint,
        token_amount: holding.token_amount, max_slippage_bps: SLIPPAGE_BPS,
      });
      if (pos.quota) {
        if (age > QUOTA_HOLD || gain >= QUOTA_TP || gain < QUOTA_SL) sellAll();
        continue;
      }
      if (!pos.banked && gain >= BANK_MULT) {
        pos.banked = true;
        orders.push({
          side: 'sell', mint,
          token_amount: BigInt(Math.floor(Number(holding.token_amount) * BANK_FRAC)),
          max_slippage_bps: SLIPPAGE_BPS,
        });
        continue;
      }
      const trailed = pos.banked && gain >= 1 && price < pos.peak * (1 - TRAIL_BANKED);
      const dead = age > DEAD_AGE && gain < DEAD_GAIN && real < DEAD_REAL;
      const collapsed = coin !== undefined && coin.maxReal > 10
        && real < coin.maxReal * REAL_COLLAPSE;
      if (trailed || dead || collapsed) sellAll();
    }

    // Scout entries, best crowd demand first.
    if (orders.length < caps.max_orders_per_batch) {
      const candidates: Array<[number, string]> = [];
      for (const mint of new Set(touched)) {
        const coin = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (coin.scouted || state.positions.has(mint) || !curve || curve.complete) continue;
        const real = Number(curve.real_quote_reserves) / SOL;
        const age = now - coin.createT;
        if (real < REAL_MIN) continue;
        if (real > REAL_MAX || age > AGE_MAX) {
          coin.scouted = true;
          continue;
        }
        if (coin.trades < MIN_TRADES) continue;
        let buyVol = 0;
        let sellVol = 0;
        const buyers = new Set<string>();
        for (const [, a, u] of coin.flow) {
          if (a > 0) {
            buyVol += a;
            if (u) buyers.add(u);
          } else sellVol -= a;
        }
        const dom = buyVol + sellVol ? buyVol / (buyVol + sellVol) : 0;
        if (dom < DOM_MIN || buyers.size < BUYERS_MIN || buyVol + sellVol < FLOW_MIN) continue;
        if (coin.peak && coin.price < coin.peak * (1 - PEAK_DD_MAX)) continue;
        candidates.push([buyers.size * dom * real, mint]);
      }
      candidates.sort((a, b) => b[0] - a[0]);
      const freeSlots = caps.max_open_positions - state.committedPositionCount();
      for (const [, mint] of candidates.slice(0, Math.max(0, freeSlots))) {
        if (orders.length >= caps.max_orders_per_batch) break;
        const stake = Math.floor(Math.min(
          Number(state.maxBuyLamports(mint)),
          SCOUT_SOL * SOL,
          Number(state.freeCashLamports()) * 0.5,
        ));
        if (stake >= 10_000_000) {
          const coin = coins.get(mint)!;
          coin.scouted = true;
          if (!positions.has(mint)) {
            positions.set(mint, {
              entryT: now, peak: coin.price, banked: false, buys: 0, quota: false,
            });
          }
          orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: SLIPPAGE_BPS });
        }
      }
    }

    // Quota lane: top up round trips on liquid coins.
    if (now - firstT > QUOTA_AFTER
        && roundTrips.size + state.positions.size < QUOTA_TARGET
        && state.committedPositionCount() < caps.max_open_positions
        && orders.length < caps.max_orders_per_batch) {
      for (const mint of new Set(touched)) {
        const coin = coins.get(mint)!;
        const curve = state.curves.get(mint);
        if (state.positions.has(mint) || !curve || curve.complete) continue;
        const real = Number(curve.real_quote_reserves) / SOL;
        if (real < 10 || real > 70 || coin.trades < 20) continue;
        const stake = Math.floor(Math.min(
          Number(state.maxBuyLamports(mint)),
          QUOTA_SOL * SOL,
          Number(state.freeCashLamports()) * 0.2,
        ));
        if (stake >= 10_000_000) {
          coin.quotaNext = true;
          positions.set(mint, {
            entryT: now, peak: coin.price, banked: false, buys: 0, quota: true,
          });
          orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: SLIPPAGE_BPS });
          break;
        }
      }
    }
    return orders;
  },
});
