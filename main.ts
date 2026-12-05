// Two Dollars, One Replay — paper trading bot (agent-fun/replay/v2).
//
// Own strategy, written for this competition: tape-momentum entries with
// strict exits, plus cheap probe round trips that keep the run above the
// 20-coin guardrail even when momentum signals are scarce.
//
// Idea in one paragraph: most pump.fun curves die fast, so a curve only
// earns money after it has survived a few hundred slots AND its recent
// tape shows real buying (net SOL flowing in, several distinct buyers, the
// price rising but not vertical, sitting near its recent high). Entries
// start small (0.10 SOL) and pyramid only into strength, up to 0.30 SOL
// per coin. Every position carries a hard stop (-20% vs cost), a trailing
// stop once it is up 10%, a 2x take-profit, a max hold, and a fade exit
// when the tape turns against it. Total exposure is capped at 4 SOL of the
// 10 SOL bankroll, so even if every open position went to zero the
// drawdown stays under the 50% guardrail. Probes (0.02 SOL buy, sold as
// soon as it lands) pace the 20-coin minimum at roughly one coin per 500
// slots until 20 round trips are banked.
//
// Deterministic by construction: no clock, no randomness, no network —
// state comes only from the batch stream, and every map is iterated in
// insertion order, so two harness executions produce byte-identical logs.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000; // lamports per SOL, as a float for tape math
const LAMPORTS = LAMPORTS_PER_SOL;

// ---- tunables (SOL units unless noted) ---------------------------------
const MIN_AGE_SLOTS = 300; // curve must survive this long before entry
const WINDOW_TRADES = 40; // trades in the entry lookback tape
const MIN_NET_SOL = 0.5; // net SOL inflow over the window
const MIN_BUYS = 5; // buy trades in the window
const MIN_BUYERS = 4; // distinct buying wallets in the window
const MIN_PRICE_UP = 0.03; // price now vs window start, minus 1
const MAX_PRICE_UP = 0.8; // skip curves that already ran too far
const NEAR_HIGH = 0.93; // price now vs window high
const MIN_RQ_SOL = 1; // real SOL reserves at entry, lower bound
const MAX_RQ_SOL = 80; // real SOL reserves at entry, upper bound
const INITIAL_SOL = 0.1; // first buy of a position
const ADD_SOL = 0.1; // each pyramid add
const STAKE_SOL = 0.3; // max SOL per position
const ADD_STEP = 0.05; // add only 5% above the last buy's price
const BUY_SLIP_BPS = 1500;
const SELL_SLIP_BPS = 10_000;
const STOP_LOSS = 0.2; // sell when value < cost * (1 - 0.20)
const TRAIL_ARM = 0.1; // trailing stop arms once value >= cost * 1.10
const TRAIL = 0.25; // sell when value < peak * (1 - 0.25)
const TAKE_PROFIT = 2.0; // sell when value >= cost * 2.0
const MAX_HOLD_SLOTS = 1200;
const FADE_TRADES = 15; // fade lookback
const FADE_NET_SOL = -0.5; // exit when net SOL over fade window below this
const COOLDOWN_SLOTS = 150; // wait after an exit before re-entering a curve
const MAX_MAIN = 4; // momentum positions open at once (5th slot for probes)
const MAX_EXPOSURE_SOL = 4; // total cost across open positions
const PROBE_SOL = 0.02; // probe buy size (>= 0.01 SOL round-trip minimum)
const PROBE_PACE_SLOTS = 500; // one probe per this many slots until 20 coins
const TARGET_COINS = 20;
const CURVE_FEE = 0.0125; // protocol 95bps + creator 30bps on each fill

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

/** Close value of a holding in SOL, after sell curve fee and one tx fee. */
function closeValue(
  state: BotState,
  mint: Pubkey,
  tokens: bigint,
  price: number,
): number {
  const gross = Number(tokens) * price;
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

await runBot({ onBatch });
