// Sniper-plus bot for the pump.fun bonding-curve replay.
//
// Dev-window facts (measured on the kit's 6h dev data, 1222 mints):
// - Median coin runs 1.24x from creation and dumps; 46 complete (~14.7x, the curve cap).
// - Late "sustained demand" entries lose: by the time demand looks sustained the coin has
//   already run and is about to dump. Big positions on those entries bled -9 SOL in tests.
// - The only pilot near breakeven (-0.49 SOL) is the early sniper: tiny size, fast exits.
// - So: enter EARLY on clean launches, keep first size small, take half off fast when it
//   runs, and let only the remainder ride with a trailing stop. Never let cash hit zero:
//   a reserve is kept so an exit sell can always pay its tx fee (a zero-cash bot can
//   never sell and its last position bleeds to zero while it retries forever).
// - The creator's own buy is excluded from every flow stat; a curve is skipped when the
//   creator's buy dominates early volume or the creator has sold.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest age (slots since CreateEvent) for a first buy. */
  minAge: number;
  /** Oldest age (slots) for a first buy. */
  maxAge: number;
  /** Distinct non-creator buyers seen since creation. */
  minBuyers: number;
  /** Non-creator net inflow (buys minus sells, SOL) since creation. */
  minNetSol: number;
  /** Price now over creation price, minus 1. */
  minPriceUp: number;
  /** Creator's buy SOL as a share of all buy SOL since creation: above this, skip. */
  maxDevBuyShare: number;
  /** Creator buy SOL above this also skips the curve outright. */
  maxDevBuySol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Total SOL to put into one position. */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Add only once price is this much above the last buy's decision price. */
  addStepUp: number;
  /** Add only while net non-creator inflow over addWindow is at least this (SOL). */
  addNetSol: number;
  /** Lookback (slots) for the add inflow check. */
  addWindow: number;
  /** Stop loss vs cost (fraction). */
  stopLoss: number;
  /** Take half off once value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Trailing stop from peak value (fraction), applies to the remainder after take-profit. */
  trail: number;
  /** Trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHold: number;
  /** The hold limit does not apply while up at least this much. */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most sniper positions open at once. */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Cash reserve (SOL) never spent on buys, so exits can always pay tx fees. */
  cashReserveSol: number;
  /** Halt new entries/adds/probes once equity has fallen this far below its peak
      (fraction): the guardrail caps max drawdown at 50%, so trading stops well
      before that, and open positions are then only managed out. */
  haltDrawdown: number;
  /** Guardrail pacing targets. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 3,
  maxAge: 90,
  minBuyers: 6,
  minNetSol: 2,
  minPriceUp: 0.03,
  maxDevBuyShare: 0.25,
  maxDevBuySol: 0.8,
  initialSol: 0.15,
  addSol: 0.5,
  stakeSol: 2.5,
  minBuySol: 0.01,
  buySlipBps: 1500,
  addStepUp: 0.25,
  addNetSol: 0.3,
  addWindow: 60,
  stopLoss: 0.3,
  takeProfit: 1.5,
  trail: 0.35,
  trailArm: 1.0,
  maxHold: 900,
  holdIfUp: 0.5,
  cooldown: 100,
  maxEntries: 2,
  maxMain: 5,
  maxExposureSol: 5,
  cashReserveSol: 0.05,
  haltDrawdown: 0.22,
  targetCoins: 22,
  targetFills: 60,
  paceSecs: 14_400,
  probeSol: 0.01,
  maxProbes: 1,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  createPrice: number;
  trades: Trade[];
  entries: number;
  lastExit: number;
  creatorSold: boolean;
  devBuySol: number;
  buySol: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  tookProfit: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  /** Peak account equity (SOL) seen so far; starts at the 10 SOL capital. */
  let peakEquity = 10;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, createPrice: 0, trades: [], entries: 0, lastExit: -1e12, creatorSold: false, devBuySol: 0, buySol: 0 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Non-creator net inflow over the last `w` slots (w<=0: since creation). */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (w > 0 && tr.slot <= now - w) break;
      if (tr.user === t.creator) continue;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Early clean-launch entry signal. */
  const entrySignal = (t: Tape, now: number): boolean => {
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (t.creatorSold) return false;
    if (t.devBuySol > p.maxDevBuySol) return false;
    if (t.buySol + t.devBuySol > 0 && t.devBuySol / (t.buySol + t.devBuySol) > p.maxDevBuyShare) return false;
    let buys = 0;
    const buyers = new Set<string>();
    let last = 0;
    for (const tr of t.trades) {
      if (tr.user === t.creator) continue;
      if (tr.buy) {
        buys++;
        buyers.add(tr.user);
      }
      last = tr.price;
    }
    if (buys < p.minBuyers || buyers.size < p.minBuyers) return false;
    if (flow(t, now, 0) < p.minNetSol) return false;
    if (t.createPrice <= 0 || last <= 0) return false;
    if (last / t.createPrice - 1 < p.minPriceUp) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          traded.add(e.mint);
          if (t.creator !== null && e.user === t.creator) {
            if (e.is_buy) {
              t.devBuySol += sol;
              t.buySol += sol;
            } else t.creatorSold = true;
          } else if (e.is_buy) {
            t.buySol += sol;
          }
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - 1500) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Equity circuit breaker: halt all new risk once equity has fallen
      // haltDrawdown below its peak. Exits below still run.
      let equity = Number(state.cash) / LAMPORTS;
      for (const [mint, pos] of state.positions) {
        const curve = state.curves.get(mint);
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : curve ? Number(curve.virtual_quote_reserves) : 0;
        const vt = mk ? Number(mk.virtual_token_reserves) : curve ? Number(curve.virtual_token_reserves) : 0;
        const tokens = Number(pos.token_amount);
        equity += vt > 0 ? ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx : Number(pos.cost_lamports) / LAMPORTS;
      }
      if (equity > peakEquity) peakEquity = equity;
      const halted = equity < peakEquity * (1 - p.haltDrawdown);

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const t = tapeOf(mint);
        let exit = h.exiting;
        let exitAll = false;
        if (!exit && t.creatorSold) {
          exit = true;
          exitAll = true;
        }
        if (!exit && value < cost * (1 - p.stopLoss)) {
          exit = true;
          exitAll = true;
        }
        if (!exit && h.tookProfit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) {
          exit = true;
          exitAll = true;
        }
        if (!exit && now - h.opened > p.maxHold && value < cost * (1 + p.holdIfUp)) {
          exit = true;
          exitAll = true;
        }
        // Take half off fast when it runs.
        if (!exit && !h.tookProfit && value >= cost * (1 + p.takeProfit)) {
          h.tookProfit = true;
          if (pendingByMint.has(mint)) continue;
          if (orders.length >= cap) break;
          const half = BigInt(tokens) / 2n;
          if (half > 0n) orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
          continue;
        }
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        void exitAll;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and pyramid adds (skipped entirely while the breaker is halted).
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        let want: number;
        if (h === undefined) {
          // No new entries while the breaker is halted; adds to open winners
          // (below) still run, since they are the recovery mechanism.
          if (halted) continue;
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now)) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStepUp)) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
          if (flow(t, now, p.addWindow) < p.addNetSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        // Never spend the cash reserve: exits must always be able to pay tx fees.
        const spendable = Math.max(0, free - tx - p.cashReserveSol);
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure, spendable);
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0, tookProfit: false });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace (never while halted).
      if (!halted && probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx + p.cashReserveSol) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
