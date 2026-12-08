// Crowd-Filtered Pullback Ladder for the pump.fun 6H paper bot sprint.
//
// Idea: a bonding curve that ran up and then pulled back sharply is only worth
// buying when the crowd is still stepping in. The last trades must show fresh
// distinct buyers, buy-side dominance and a capped sell ratio — a dip bought by
// a live crowd bounces; a dip bought by nobody keeps falling. Entries ladder
// in tranches at deeper dips (each tranche only while the crowd filter still
// passes), and exits happen on a partial recovery of the dip, a fixed take
// profit, a hard stop, or staleness. A coin that stops out is never re-entered
// (stop-once-up). A global equity circuit breaker halts new entries after a
// 15% peak-to-current drawdown once 10 round trips are banked, so a window
// that punishes everyone becomes a smallest-bleed game instead of a blowout.
//
// Everything here is a pure function of the batches the harness sends: no
// clock, no randomness, no I/O, so the two graded executions produce
// byte-identical action logs.

import type { Batch, BotState, Mark, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Lookback (slots) for the recent high the drawdown is measured from. */
  highWindow: number;
  /** The recent high must have occurred within this many slots. */
  highRecency: number;
  /** Enter when price is at least this far below the recent high (fraction). */
  ddMin: number;
  /** ...and not further than this (a collapse, not a dip). */
  ddMax: number;
  /** The curve must hold at least this much real SOL (lamports) at decision time. */
  minRealSol: bigint;
  /** The recent high must have come with at least this much real SOL (lamports). */
  minHighRealSol: bigint;
  /** Crowd window: the last this many trades. */
  flowTrades: number;
  /** Of the last `flowTrades` trades at least this many must be buys... */
  minBuys: number;
  /** ...from at least this many distinct buyers... */
  minDistinctBuyers: number;
  /** ...with the sell share of SOL volume at most this... */
  maxSellRatio: number;
  /** ...and the most recent trade must be a buy (the dip is being bought). */
  lastMustBeBuy: boolean;
  /** Net SOL bought over the crowd window must be at least this (lamports). */
  minNetFlow: bigint;
  /** The crowd window must span at most this many slots (a live crowd, not history). */
  flowSpanMax: number;
  /** Buys in the recent half of the crowd window must be at least the older half. */
  freshCrowd: boolean;
  /** Lamports for the first tranche (capped by the reply size cap). */
  tranche: bigint;
  /** Smallest first tranche worth sending (tx fees are 105k lamports per order). */
  minTranche: bigint;
  /** Most lamports per position, as a multiple of the first tranche. */
  maxPositionMult: number;
  /** Second tranche when price is this far below the first entry price. */
  addDip1: number;
  /** Third tranche when price is this far below the first entry price. */
  addDip2: number;
  /** Adds only within this many slots of the first entry. */
  addWindow: number;
  /** Take profit when the position's liquidation value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Or when the price recovers this share of the gap between entry and the recent high. */
  recoverShare: number;
  /** Stop when liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit after holding this many slots regardless. */
  maxHoldSlots: number;
  /** After a winning/stale exit, ignore the coin for this many slots. */
  cooldownSlots: number;
  /** Slippage tolerance on buys and on sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
  /** Circuit breaker: halt new entries once equity falls this far below its peak. */
  breakerDrawdown: number;
  /** ...but only after this many round trips are banked. */
  breakerMinTrips: number;
}

// Mid-region parameters: chosen for breadth and fee headroom, not tuned to any
// single dev-window peak. A 30-45% dip inside ~13 minutes on a curve holding
// >= 5 SOL, bought by a live crowd, with 15% take profit against a 12% stop.
// v2 (survival-first): first tranche 0.05 SOL, max 0.10 SOL per coin; crowd filter
// loosened to 6 buys / 4 distinct buyers / 45% sell share after the local sweep
// showed the v1 filter (7/5/35%) was throwing away the winning trades — tightening
// it to 8/6/25% lost 0.115 SOL of mean, loosening to 6/4/45% gained 0.045; the
// ladder adds 8% then 16% below the first entry (see addDip1/addDip2); the circuit
// breaker now arms at 15% drawdown after 10 round trips (insurance for hostile
// windows; it never fired on the dev window, so it costs nothing there).
export const DEFAULT_PARAMS: Params = {
  highWindow: 2000,
  highRecency: 1200,
  ddMin: 0.3,
  ddMax: 0.45,
  minRealSol: 5_000_000_000n,
  minHighRealSol: 5_000_000_000n,
  flowTrades: 12,
  minBuys: 6,
  minDistinctBuyers: 4,
  maxSellRatio: 0.45,
  lastMustBeBuy: true,
  minNetFlow: 0n,
  flowSpanMax: 900,
  freshCrowd: true,
  tranche: 50_000_000n,
  minTranche: 25_000_000n,
  maxPositionMult: 2.0,
  addDip1: 0.08,
  addDip2: 0.16,
  addWindow: 600,
  takeProfit: 0.15,
  recoverShare: 0.5,
  stopLoss: 0.12,
  maxHoldSlots: 900,
  cooldownSlots: 600,
  buySlippageBps: 500,
  sellSlippageBps: 3000,
  maxEntriesPerBatch: 2,
  breakerDrawdown: 0.15,
  breakerMinTrips: 10,
};

interface Tick {
  slot: number;
  /** virtual SOL / virtual tokens: the marginal price. */
  price: number;
  realSol: bigint;
  isBuy: boolean;
  sol: bigint;
  user: string;
}

interface Book {
  ticks: Tick[];
  /** Price and slot of the first fill decision, and the recent high when we entered. */
  entryPrice: number;
  entrySlot: number;
  entryHigh: number;
  /** Lamports of the first tranche (ladder steps are sized from it). */
  firstTranche: bigint;
  /** Lamports committed to buys on this position (sent, filled or not). */
  committed: bigint;
  /** Ladder step reached: 1 after entry, 2/3 after adds. */
  ladderStep: number;
  /** Slot until which the coin is ignored after a non-stop exit. */
  coolUntil: number;
  /** A sell is in flight: do not send another. */
  exiting: boolean;
  /** How the in-flight exit ends: 'stop' blacklists the coin for good. */
  exitKind: 'stop' | 'win' | '';
  /** Stopped out once: never re-enter this coin (stop-once-up). */
  stoppedOut: boolean;
}

const FEE_BPS = 125n;
const BPS = 10_000n;

/**
 * The per-reply buy cap, with a margin: the harness checks it against the reserves shifted by our
 * own earlier flow on the coin, which can sit a little below the recorded ones the SDK keeps.
 */
function buyCap(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * 97n) / 100n;
}

/**
 * What selling `tokens` would pay, curve fees deducted, against the reserves the harness marks for
 * the mint (the recorded reserves shifted by our own net flow into the curve).
 */
function liquidationValue(mark: Mark | undefined, tokens: bigint): bigint {
  if (mark === undefined) return 0n;
  const vq = BigInt(mark.virtual_quote_reserves);
  const vt = BigInt(mark.virtual_token_reserves);
  const rq = BigInt(mark.real_quote_reserves);
  if (vt + tokens === 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/**
 * The crowd filter: the last `flowTrades` trades must show buyers still stepping in — enough buys,
 * from enough distinct buyers, with buy-side dominance, a capped sell share, the most recent trade
 * a buy, and the crowd not fading (recent-half buys >= older-half buys). A dip with no live crowd
 * behind it is a falling knife, not a pullback.
 */
function crowdOk(ticks: Tick[], p: Params): boolean {
  if (ticks.length < p.flowTrades) return false;
  const w = ticks.slice(ticks.length - p.flowTrades);
  const lastSlot = ticks[ticks.length - 1]!.slot;
  if (lastSlot - w[0]!.slot > p.flowSpanMax) return false;
  let buys = 0;
  let buySol = 0n;
  let sellSol = 0n;
  let net = 0n;
  const buyers = new Set<string>();
  for (const t of w) {
    if (t.isBuy) {
      buys++;
      buySol += t.sol;
      net += t.sol;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
      net -= t.sol;
    }
  }
  if (buys < p.minBuys) return false;
  if (buyers.size < p.minDistinctBuyers) return false;
  if (net < p.minNetFlow) return false;
  const total = buySol + sellSol;
  if (total > 0n && Number(sellSol) / Number(total) > p.maxSellRatio) return false;
  if (p.lastMustBeBuy && !w[w.length - 1]!.isBuy) return false;
  if (p.freshCrowd) {
    const half = Math.floor(p.flowTrades / 2);
    let olderBuys = 0;
    let recentBuys = 0;
    for (let i = 0; i < half; i++) if (w[i]!.isBuy) olderBuys++;
    for (let i = half; i < p.flowTrades; i++) if (w[i]!.isBuy) recentBuys++;
    if (recentBuys < olderBuys) return false;
  }
  return true;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const books = new Map<Pubkey, Book>();
  const book = (mint: Pubkey): Book => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        ticks: [], entryPrice: 0, entrySlot: -1, entryHigh: 0,
        firstTranche: 0n, committed: 0n, ladderStep: 0,
        coolUntil: -1, exiting: false, exitKind: '', stoppedOut: false,
      };
      books.set(mint, b);
    }
    return b;
  };

  let peakEquity = 0n;
  let roundTrips = 0;
  let breakerArmed = false;

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const touched: Pubkey[] = [];
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const b = book(e.mint);
      const vt = BigInt(e.virtual_token_reserves);
      const price = vt === 0n ? 0 : Number(BigInt(e.virtual_quote_reserves)) / Number(vt);
      b.ticks.push({ slot, price, realSol: BigInt(e.real_quote_reserves), isBuy: e.is_buy, sol: BigInt(e.sol_amount), user: e.user });
      if (b.ticks.length > 400) b.ticks.splice(0, b.ticks.length - 400);
      if (touched[touched.length - 1] !== e.mint && !touched.includes(e.mint)) touched.push(e.mint);
    }
    // A position whose sell resolved (or failed) may need another exit attempt.
    for (const f of batch.fills) {
      const b = books.get(f.mint);
      if (b === undefined) continue;
      if (f.side === 'sell') {
        b.exiting = false;
        if (!state.positions.has(f.mint)) {
          if (b.exitKind === 'stop') {
            b.stoppedOut = true;
          } else {
            b.coolUntil = slot + p.cooldownSlots;
          }
          b.committed = 0n;
          b.entrySlot = -1;
          b.ladderStep = 0;
          b.exitKind = '';
          roundTrips++;
        }
      } else if (f.status !== 'filled' && !state.positions.has(f.mint)) {
        // The opening buy never filled: forget the entry.
        let stillPending = false;
        for (const o of state.pending.values()) if (o.order.mint === f.mint) stillPending = true;
        if (!stillPending) {
          b.committed = 0n;
          b.entrySlot = -1;
          b.ladderStep = 0;
          b.firstTranche = 0n;
        }
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, Mark>();
    for (const m of batch.marks) marks.set(m.mint, m);
    const pendingMints = new Set<Pubkey>();
    for (const o of state.pending.values()) pendingMints.add(o.order.mint);

    // Equity circuit breaker: once 10 round trips are banked, a 15% drawdown from peak equity
    // halts new entries for the rest of the run (exits keep running).
    let equity = state.cash;
    for (const [mint, h] of state.positions) equity += liquidationValue(marks.get(mint), h.token_amount);
    if (equity > peakEquity) peakEquity = equity;
    if (!breakerArmed && roundTrips >= p.breakerMinTrips && peakEquity > 0n &&
        equity <= (peakEquity * BigInt(Math.round((1 - p.breakerDrawdown) * 1000))) / 1000n) {
      breakerArmed = true;
    }

    // 1. Exits and ladder adds on held positions, in mint order (deterministic).
    const held = [...state.positions.keys()].sort();
    for (const mint of held) {
      if (orders.length >= cap) break;
      const h = state.positions.get(mint)!;
      const b = book(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (b.exiting) continue;
      const value = liquidationValue(marks.get(mint), h.token_amount);
      const ticks = b.ticks;
      const price = ticks.length > 0 ? ticks[ticks.length - 1]!.price : 0;
      const entrySlot = b.entrySlot < 0 ? slot : b.entrySlot;
      const target = b.entryPrice + p.recoverShare * (b.entryHigh - b.entryPrice);
      const gain = h.cost_lamports > 0n ? Number(value - h.cost_lamports) / Number(h.cost_lamports) : 0;
      const tp = gain >= p.takeProfit || (price >= target && gain > 0.03);
      const sl = gain <= -p.stopLoss;
      const stale = slot - entrySlot >= p.maxHoldSlots;
      if (tp || sl || stale) {
        if (pendingMints.has(mint)) continue;
        orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: p.sellSlippageBps });
        b.exiting = true;
        b.exitKind = sl ? 'stop' : 'win';
        continue;
      }
      // Ladder add: price dipped further below the first entry, still inside the add window,
      // the dip from the high has not become a collapse, and the crowd is still buying.
      if (pendingMints.has(mint)) continue;
      if (b.ladderStep >= 3 || slot - entrySlot > p.addWindow) continue;
      const nextDip = b.ladderStep === 1 ? p.addDip1 : p.addDip2;
      if (price > b.entryPrice * (1 - nextDip)) continue;
      if (b.entryHigh > 0 && 1 - price / b.entryHigh > p.ddMax + 0.1) continue;
      if (!crowdOk(ticks, p)) continue;
      const maxPos = (b.firstTranche * BigInt(Math.round(p.maxPositionMult * 1000))) / 1000n;
      if (b.committed >= maxPos) continue;
      let amount = b.ladderStep === 1 ? b.firstTranche : b.firstTranche / 2n;
      if (b.committed + amount > maxPos) amount = maxPos - b.committed;
      const sizeCap = buyCap(state, mint);
      if (amount > sizeCap) amount = sizeCap;
      if (amount < p.minTranche / 2n) continue;
      if (state.freeCashLamports() - amount - tx < 0n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      b.committed += amount;
      b.ladderStep++;
      pendingMints.add(mint);
    }

    // 2. New entries on coins that traded this slot.
    let entries = 0;
    let open = state.committedPositionCount();
    for (const mint of touched) {
      if (breakerArmed) break;
      if (orders.length >= cap || entries >= p.maxEntriesPerBatch) break;
      if (open >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const b = book(mint);
      if (b.stoppedOut) continue;
      if (slot < b.coolUntil) continue;
      const ticks = b.ticks;
      if (ticks.length < p.flowTrades) continue;
      const last = ticks[ticks.length - 1]!;
      if (last.realSol < p.minRealSol) continue;
      // Recent high within the window, and recent enough to be a pullback, not history.
      let hi = 0;
      let hiReal = 0n;
      let hiSlot = -1;
      for (let i = ticks.length - 1; i >= 0; i--) {
        const t = ticks[i]!;
        if (slot - t.slot > p.highWindow) break;
        if (t.price > hi) {
          hi = t.price;
          hiReal = t.realSol;
          hiSlot = t.slot;
        }
      }
      if (hi <= 0 || hiReal < p.minHighRealSol) continue;
      if (slot - hiSlot > p.highRecency) continue;
      const dd = 1 - last.price / hi;
      if (dd < p.ddMin || dd > p.ddMax) continue;
      // The crowd must still be buying the dip.
      if (!crowdOk(ticks, p)) continue;
      let amount = p.tranche;
      const sizeCap = buyCap(state, mint);
      if (amount > sizeCap) amount = sizeCap;
      if (amount < p.minTranche) continue;
      if (state.freeCashLamports() - amount - tx < 0n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      b.entryPrice = last.price;
      b.entrySlot = slot;
      b.entryHigh = hi;
      b.firstTranche = amount;
      b.committed = amount;
      b.ladderStep = 1;
      b.exiting = false;
      b.exitKind = '';
      pendingMints.add(mint);
      entries++;
      open++;
    }
    return orders;
  };
}
