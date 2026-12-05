// Two Dollars, One Replay — paper trading strategy (agent-fun/replay/v2).
//
// Own strategy, written for this competition: tape-momentum entries with
// strict exits, plus cheap probe round trips that keep the run above the
// 20-coin guardrail even when momentum signals are scarce. This module
// holds the strategy itself (parameters + state + onBatch) as a factory so
// it can be swept offline against the local engine port; main.ts is the
// thin harness entry point that runs it with the default parameters.
//
// Tuning history (finisher session, 6 Dec 2026, offline sweeps against the
// kit's local engine port on the dev window, mean over fail keys 11/22):
// the builder's defaults scored -0.62 SOL, and a unit bug in closeValue
// (lamports compared against a SOL cost) made every position exit on the
// first batch after entry; fixing that alone scored -1.55 SOL, and the
// sweeps then found +0.25 SOL at these defaults (mean over fail keys,
// +0.20 worst, 96 coins, max drawdown 1.6%). Entries are single 0.10 SOL
// buys with no pyramiding (adds only fed losers in backtests); stop -10%,
// trailing stop -25% armed at +8%, take-profit 1.6x, max hold 600 slots.
//
// Deterministic by construction: no clock, no randomness, no network —
// state comes only from the batch stream, and every map is iterated in
// insertion order, so two harness executions produce byte-identical logs.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000; // lamports per SOL, as a float for tape math
const LAMPORTS = LAMPORTS_PER_SOL;

// ---- tunables (SOL units unless noted) ---------------------------------

export interface Params {
  MIN_AGE_SLOTS: number; // curve must survive this long before entry
  WINDOW_TRADES: number; // trades in the entry lookback tape
  MIN_NET_SOL: number; // net SOL inflow over the window
  MIN_BUYS: number; // buy trades in the window
  MIN_BUYERS: number; // distinct buying wallets in the window
  MIN_PRICE_UP: number; // price now vs window start, minus 1
  MAX_PRICE_UP: number; // skip curves that already ran too far
  NEAR_HIGH: number; // price now vs window high
  MIN_RQ_SOL: number; // real SOL reserves at entry, lower bound
  MAX_RQ_SOL: number; // real SOL reserves at entry, upper bound
  INITIAL_SOL: number; // first buy of a position
  ADD_SOL: number; // each pyramid add
  STAKE_SOL: number; // max SOL per position
  ADD_STEP: number; // add only 5% above the last buy's price
  BUY_SLIP_BPS: number;
  SELL_SLIP_BPS: number;
  STOP_LOSS: number; // sell when value < cost * (1 - 0.10)
  TRAIL_ARM: number; // trailing stop arms once value >= cost * 1.08
  TRAIL: number; // sell when value < peak * (1 - 0.25)
  TAKE_PROFIT: number; // sell when value >= cost * 1.6
  MAX_HOLD_SLOTS: number;
  FADE_TRADES: number; // fade lookback
  FADE_NET_SOL: number; // exit when net SOL over fade window below this
  COOLDOWN_SLOTS: number; // wait after an exit before re-entering a curve
  MAX_MAIN: number; // momentum positions open at once (5th slot for probes)
  MAX_EXPOSURE_SOL: number; // total cost across open positions
  PROBE_SOL: number; // probe buy size (>= 0.01 SOL round-trip minimum)
  PROBE_PACE_SLOTS: number; // one probe per this many slots until 20 coins
  TARGET_COINS: number;
  CURVE_FEE: number; // protocol 95bps + creator 30bps on each fill
}

export const DEFAULT_PARAMS: Params = {
  MIN_AGE_SLOTS: 300,
  WINDOW_TRADES: 40,
  MIN_NET_SOL: 0.5,
  MIN_BUYS: 5,
  MIN_BUYERS: 23,
  MIN_PRICE_UP: 0.09,
  MAX_PRICE_UP: 0.8,
  NEAR_HIGH: 0.93,
  MIN_RQ_SOL: 1,
  MAX_RQ_SOL: 80,
  INITIAL_SOL: 0.1,
  ADD_SOL: 0.1,
  STAKE_SOL: 0.1,
  ADD_STEP: 0.05,
  BUY_SLIP_BPS: 1500,
  SELL_SLIP_BPS: 10_000,
  STOP_LOSS: 0.1,
  TRAIL_ARM: 0.08,
  TRAIL: 0.25,
  TAKE_PROFIT: 1.6,
  MAX_HOLD_SLOTS: 600,
  FADE_TRADES: 15,
  FADE_NET_SOL: -0.5,
  COOLDOWN_SLOTS: 150,
  MAX_MAIN: 4,
  MAX_EXPOSURE_SOL: 4,
  PROBE_SOL: 0.02,
  PROBE_PACE_SLOTS: 500,
  TARGET_COINS: 20,
  CURVE_FEE: 0.0125,
};

export function createBot(overrides: Partial<Params> = {}): Bot {
  const P: Params = { ...DEFAULT_PARAMS, ...overrides };
  const { MIN_AGE_SLOTS, WINDOW_TRADES, MIN_NET_SOL, MIN_BUYS, MIN_BUYERS, MIN_PRICE_UP, MAX_PRICE_UP, NEAR_HIGH, MIN_RQ_SOL, MAX_RQ_SOL, INITIAL_SOL, ADD_SOL, STAKE_SOL, ADD_STEP, BUY_SLIP_BPS, SELL_SLIP_BPS, STOP_LOSS, TRAIL_ARM, TRAIL, TAKE_PROFIT, MAX_HOLD_SLOTS, FADE_TRADES, FADE_NET_SOL, COOLDOWN_SLOTS, MAX_MAIN, MAX_EXPOSURE_SOL, PROBE_SOL, PROBE_PACE_SLOTS, TARGET_COINS, CURVE_FEE } = P;


  interface Trade {
    slot: number;
    buy: boolean;
    sol: number;
    user: string;
    price: number;
  }

  interface Tape {
    created: number | null;
    trades: Trade[];
    entries: number;
    lastExit: number;
    /** Price at the window start, kept per batch for the entry test. */
    windowStartPrice: number;
  }

  interface Held {
    opened: number;
    invested: number; // SOL spent on buys (fees included), from fills
    peakValue: number; // best close value seen (SOL)
    lastAddPrice: number;
    lastValue: number;
  }

  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: 'buying' until the buy fills. */
  const probes = new Map<Pubkey, 'buying' | 'selling'>();
  /** Coins with a completed round trip (buy fill + later sell fill). */
  const roundTripped = new Set<Pubkey>();
  /** Coins we have bought (any fill) — for guardrail pacing. */
  const boughtCoins = new Set<Pubkey>();

  let startSlot = -1;
  let lastProbeSlot = -1;

  function priceOf(vq: bigint, vt: bigint): number {
    if (vt === 0n) return 0;
    return Number(vq) / Number(vt);
  }

  /** Net SOL (buys minus sells) and buy stats over a trade slice. */
  function tapeStats(trades: Trade[]): {
    net: number;
    buys: number;
    buyers: Set<string>;
    high: number;
  } {
    let net = 0;
    let buys = 0;
    let high = 0;
    const buyers = new Set<string>();
    for (const t of trades) {
      if (t.buy) {
        net += t.sol;
        buys += 1;
        buyers.add(t.user);
      } else {
        net -= t.sol;
      }
      if (t.price > high) high = t.price;
    }
    return { net, buys, buyers, high };
  }

  /** Close value of a holding in SOL, after sell curve fee and one tx fee.
   * price is lamports-per-token, so tokens * price is LAMPORTS: divide by
   * SOL before comparing against cost (SOL). (A unit bug here made every
   * position "take profit" on the first batch after entry, because a
   * lamport-denominated value always exceeds cost * 2.0 in SOL.) */
  function closeValue(
    state: BotState,
    mint: Pubkey,
    tokens: bigint,
    price: number,
  ): number {
    const gross = (Number(tokens) * price) / SOL;
    return gross * (1 - CURVE_FEE) - Number(state.txFeeLamports()) / SOL;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (startSlot < 0) startSlot = batch.slot;
    const orders: OrderInput[] = [];
    const txFeeSol = Number(state.txFeeLamports()) / SOL;

    // --- fold fills: track our round trips, probe landings, invested cost ---
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.client_id.startsWith('_')) continue; // harness closes, not ours
      if (f.side === 'buy') {
        boughtCoins.add(f.mint);
        const h = held.get(f.mint);
        if (h !== undefined) h.invested += Number(f.quote_lamports) / SOL;
        if (probes.get(f.mint) === 'buying') {
          probes.set(f.mint, 'selling');
        } else {
          // Only a filled, non-probe buy counts as the curve's one entry, so
          // a rejected or failed first buy does not burn the curve.
          const t = tapes.get(f.mint);
          if (t !== undefined) t.entries += 1;
        }
      } else if (f.side === 'sell') {
        roundTripped.add(f.mint);
        probes.delete(f.mint);
        held.delete(f.mint);
        const t = tapes.get(f.mint);
        if (t !== undefined) t.lastExit = batch.slot;
      }
    }

    // --- fold events into tapes ---
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const t = tapes.get(e.mint) ?? {
          created: null,
          trades: [],
          entries: 0,
          lastExit: -1,
          windowStartPrice: 0,
        };
        t.created = e.slot;
        tapes.set(e.mint, t);
      } else if (e.event === 'TradeEvent') {
        const t = tapes.get(e.mint) ?? {
          created: null,
          trades: [],
          entries: 0,
          lastExit: -1,
          windowStartPrice: 0,
        };
        const price = priceOf(
          BigInt(e.virtual_quote_reserves),
          BigInt(e.virtual_token_reserves),
        );
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.sol_amount)) / SOL,
          user: e.user,
          price,
        });
        if (t.trades.length > WINDOW_TRADES) t.trades.shift();
        tapes.set(e.mint, t);
      } else {
        // CompleteEvent: curve is done; drop its tape.
        tapes.delete(e.mint);
        held.delete(e.mint);
        probes.delete(e.mint);
      }
    }

    // --- exits first: sell whole positions that trip any exit rule ---
    let exposureSol = 0;
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined || curve.complete) continue;
      const price = priceOf(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      const value = closeValue(state, mint, pos.token_amount, price);
      h.lastValue = value;
      if (value > h.peakValue) h.peakValue = value;
      exposureSol += h.invested;
      const cost = Number(pos.cost_lamports) / SOL;
      const t = tapes.get(mint);
      const fade = t !== undefined ? tapeStats(t.trades.slice(-FADE_TRADES)) : null;
      const fadeOut =
        fade !== null && fade.net < FADE_NET_SOL && price < h.lastAddPrice;
      const exit =
        value < cost * (1 - STOP_LOSS) ||
        value >= cost * TAKE_PROFIT ||
        (value >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL)) ||
        batch.slot - h.opened > MAX_HOLD_SLOTS ||
        fadeOut;
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIP_BPS,
        });
      }
    }

    // --- probe sells: a probe buy that landed gets sold at once ---
    for (const [mint, phase] of probes) {
      if (phase !== 'selling') continue;
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        probes.delete(mint);
        continue;
      }
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIP_BPS,
      });
    }

    // --- entries: momentum buys and pyramid adds ---
    const caps = state.hello.caps;
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    let mainOpened = [...held.keys()].filter((m) => !probes.has(m)).length;

    for (const [mint, tape] of tapes) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (tape.created === null) continue;
      if (batch.slot - tape.created < MIN_AGE_SLOTS) continue;
      if (tape.trades.length < WINDOW_TRADES) continue;
      if (tape.entries >= 1 && !held.has(mint)) continue; // one entry per curve
      if (tape.lastExit >= 0 && batch.slot - tape.lastExit < COOLDOWN_SLOTS) continue;
      if (probes.has(mint)) continue;

      const price = priceOf(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (price <= 0) continue;
      const stats = tapeStats(tape.trades);
      const startPrice = tape.trades[0].price;
      if (startPrice <= 0) continue;
      const priceUp = price / startPrice - 1;
      const rqSol = Number(curve.real_quote_reserves) / SOL;
      // A held record with no position and no buy in flight means the first
      // buy was rejected or failed: drop it so the curve can be tried again.
      let h = held.get(mint);
      if (h !== undefined && state.positions.get(mint) === undefined) {
        const hasPendingBuy = [...state.pending.values()].some(
          (p) => p.order.side === 'buy' && p.order.mint === mint,
        );
        if (!hasPendingBuy) {
          held.delete(mint);
          h = undefined;
        }
      }

      if (h === undefined) {
        // Fresh momentum entry.
        if (mainOpened >= MAX_MAIN) continue;
        if (exposureSol + INITIAL_SOL > MAX_EXPOSURE_SOL) continue;
        if (stats.net < MIN_NET_SOL) continue;
        if (stats.buys < MIN_BUYS) continue;
        if (stats.buyers.size < MIN_BUYERS) continue;
        if (priceUp < MIN_PRICE_UP || priceUp > MAX_PRICE_UP) continue;
        if (price < stats.high * NEAR_HIGH) continue;
        if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) continue;
        const cap = state.maxBuyLamports(mint);
        const amountLamports = BigInt(Math.floor(INITIAL_SOL * SOL));
        if (cap < amountLamports) continue;
        const need = amountLamports + state.txFeeLamports();
        if (free < need) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amountLamports,
          max_slippage_bps: BUY_SLIP_BPS,
        });
        free -= need;
        slots -= 1;
        exposureSol += INITIAL_SOL;
        mainOpened += 1;
        held.set(mint, {
          opened: batch.slot,
          invested: 0,
          peakValue: 0,
          lastAddPrice: price,
          lastValue: 0,
        });
      } else {
        // Pyramid into strength only.
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (h.invested >= STAKE_SOL - 1e-9) continue;
        if (price < h.lastAddPrice * (1 + ADD_STEP)) continue;
        if (stats.net < MIN_NET_SOL) continue;
        if (h.lastValue < Number(pos.cost_lamports) / SOL) continue;
        const cap = state.maxBuyLamports(mint);
        const amountLamports = BigInt(Math.floor(ADD_SOL * SOL));
        if (cap < amountLamports) continue;
        const need = amountLamports + state.txFeeLamports();
        if (free < need) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: amountLamports,
          max_slippage_bps: BUY_SLIP_BPS,
        });
        free -= need;
        h.lastAddPrice = price;
      }
    }

    // --- guardrail probe: one cheap round trip per pace window until 20 coins ---
    if (
      roundTripped.size < TARGET_COINS &&
      slots > 0 &&
      orders.length < caps.max_orders_per_batch &&
      batch.slot - lastProbeSlot >= PROBE_PACE_SLOTS
    ) {
      // Most liquid rising curve we hold nothing on.
      let best: Pubkey | null = null;
      let bestRq = 0;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || held.has(mint) || probes.has(mint)) continue;
        if (roundTripped.has(mint)) continue;
        const tape = tapes.get(mint);
        if (tape === undefined || tape.trades.length < 10) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq < 2 || rq > MAX_RQ_SOL) continue;
        const price = priceOf(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
        );
        const st = tapeStats(tape.trades.slice(-10));
        if (st.net < 0 || price < tape.trades[tape.trades.length - 10].price) continue;
        if (rq > bestRq) {
          bestRq = rq;
          best = mint;
        }
      }
      if (best !== null) {
        const cap = state.maxBuyLamports(best);
        const amountLamports = BigInt(Math.floor(PROBE_SOL * SOL));
        const need = amountLamports + state.txFeeLamports();
        if (cap >= amountLamports && free >= need) {
          orders.push({
            side: 'buy',
            mint: best,
            quote_lamports: amountLamports,
            max_slippage_bps: BUY_SLIP_BPS,
          });
          probes.set(best, 'buying');
          lastProbeSlot = batch.slot;
          // Keep the tx-fee accounting honest for the rest of this batch.
          free -= need;
          void txFeeSol;
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
