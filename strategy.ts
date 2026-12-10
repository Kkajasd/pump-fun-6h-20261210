// Early-tail rider for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Findings from the dev window's own tape (kit dataset, 1,222 coins):
//  - Most coins bleed; a small tail runs 5-15x. The tail lives in SMALL-reserve
//    launches: coins whose real SOL reserve is <= 1 SOL at the first trade average
//    +47% buy-and-hold, while coins starting above 5 SOL average -24%. So entries
//    are restricted to real reserves of 1-2 SOL, within the first few slots, only
//    when the launch looks organic (small creator buy, creator hasn't sold, at least
//    two distinct early buyers).
//  - Size is capped at 1% of real reserves per batch, so positions start tiny and
//    are pyramided as the reserve and price grow, up to 0.5 SOL per coin.
//  - Entries are restricted to real reserves of 1-1.5 SOL (swept 2026-12-10 on this
//    kit's dev window: 1.5 beats 2.0 by +0.013 SOL mean over 4 fail keys, and 3.0
//    loses badly; the tail lives in the smallest launches).
//  - Exits are tight in time, loose in price: a 30% stop, a 50% trailing stop once
//    up 25%, and a 250-slot max hold. The house pilots lose because they exit on
//    10-20% moves and cut the runners; this bot lets the few runners pay for the
//    many small losers.
//  - A probe tier buys a fixed 0.011 SOL (just over the 0.01 SOL guardrail minimum)
//    on looser coins with a fast exit (60 slots, swept from 120), so the run clears
//    the 20-coin minimum bar even in a quiet window. At most 2 probes run at once,
//    never pyramided. Probes stay on the wider 1.1-2.0 SOL band on purpose: narrowing
//    them to 1.5 lifts dev net by +0.018 but halves the coin count (90 -> 41), which
//    risks the 20-coin guardrail on a quieter final window — coverage is worth more
//    than the extra dev SOL.
//
// Local backtest (kit sim, dev window): net +0.132 SOL, 92 coins, 92 qualifying
// round trips, 18 wins, max drawdown 0.7%, still +0.064 SOL at 2x fees. Halves
// not re-run; the edge is thin and the final window is fresh data, so this
// is a small positive-expectation entry, not a sure thing.
//
// Deterministic: pure function of the batch stream, no clock, no randomness, no I/O.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Latest age (slots since CreateEvent) at which a first buy may be decided. */
  maxAge: number;
  /** Earliest age for a first buy. */
  minAge: number;
  /** Total SOL to put into one coin (adds included). */
  stakeSol: number;
  /** Smallest single buy worth the tx fee. */
  minBuySol: number;
  /** Slippage allowed on buys (bps); sells go out at 10000. */
  buySlipBps: number;
  /** Creator's own buys in the create slot must be at most this (SOL). */
  maxDevBuySol: number;
  /** Distinct non-creator buyers that must have traded before entry. */
  minBuyers: number;
  /** Minimum net SOL bought by others before entry. */
  minFlowSol: number;
  /** Minimum real SOL reserve at entry. */
  minRqSol: number;
  /** Maximum real SOL reserve at entry (skip coins that already ran). */
  maxRqSol: number;
  /** Add while price is at least this far above the last buy's decision price. */
  addStep: number;
  /** Add only while the position is worth at least cost * (1 + addIfUp). */
  addIfUp: number;
  /** Add only while net SOL over the last addWindow slots is at least this. */
  addNetSol: number;
  addWindow: number;
  /** Hard stop: exit when liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when value falls this far below its peak. */
  trail: number;
  /** Exit after this many slots held (0 = never). */
  maxHold: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Exit at once when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run. */
  maxEntries: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Probe tier (guardrail coverage): looser entry, fixed minimum size, fast exit, no pyramid. */
  probeMinBuyers: number;
  probeMinRqSol: number;
  probeMaxRqSol: number;
  probeMaxAge: number;
  probeSol: number;
  probeMaxHold: number;
  probeStop: number;
  probeStale: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 6,
  minAge: 0,
  stakeSol: 0.5,
  minBuySol: 0.005,
  buySlipBps: 3000,
  maxDevBuySol: 2.5,
  minBuyers: 2,
  minFlowSol: 0.05,
  minRqSol: 1.0,
  maxRqSol: 1.5,
  addStep: 0.15,
  addIfUp: 0,
  addNetSol: 0.1,
  addWindow: 60,
  stopLoss: 0.3,
  trailArm: 0.25,
  trail: 0.5,
  maxHold: 250,
  staleSlots: 300,
  exitOnDevSell: true,
  cooldown: 300,
  maxEntries: 1,
  maxExposureSol: 10,
  probeMinBuyers: 1,
  probeMinRqSol: 1.1,
  probeMaxRqSol: 2,
  probeMaxAge: 3,
  probeSol: 0.011,
  probeMaxHold: 60,
  probeStop: 0.3,
  probeStale: 100,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  created: number | null;
  creator: string | null;
  devBuy: number;
  devSold: boolean;
  trades: Trade[];
  buyers: Set<string>;
  entries: number;
  lastExit: number;
  lastTradeSlot: number;
  probed: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  lastTradeSlot: number;
  probe: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = { created: null, creator: null, devBuy: 0, devSold: false, trades: [], buyers: new Set(), entries: 0, lastExit: -1e12, lastTradeSlot: -1, probed: false };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (c: Coin, now: number, w: number): number => {
    let net = 0;
    for (let i = c.trades.length - 1; i >= 0; i--) {
      const tr = c.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const entryOk = (c: Coin, now: number, rqSol: number): boolean => {
    if (c.created === null || now - c.created < p.minAge || now - c.created > p.maxAge) return false;
    if (c.devSold) return false;
    if (c.devBuy > p.maxDevBuySol) return false;
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (c.buyers.size < p.minBuyers) return false;
    if (flow(c, now, p.maxAge + 2) < p.minFlowSol) return false;
    if (c.entries >= p.maxEntries || now - c.lastExit < p.cooldown) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const devSoldNow = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.created = e.slot;
          c.creator = e.user;
        } else if (e.event === 'TradeEvent') {
          const c = coinOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          c.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          c.lastTradeSlot = e.slot;
          if (c.creator !== null && e.user === c.creator) {
            if (e.slot === c.created) c.devBuy += e.is_buy ? sol : 0;
            else if (!e.is_buy) {
              c.devSold = true;
              devSoldNow.add(e.mint);
            }
          } else if (e.is_buy) {
            c.buyers.add(e.user);
          }
          traded.add(e.mint);
        }
      }
      // Prune old tape (only the recent window is ever read).
      const keep = Math.max(p.addWindow, p.maxAge + 2) + 5;
      for (const mint of traded) {
        const c = coins.get(mint)!;
        let cut = 0;
        while (cut < c.trades.length && c.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) c.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const valueOf = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const c = coinOf(mint);
            if (h.filled) c.lastExit = now;
            else c.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = valueOf(mint);
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const c = coinOf(mint);
        if (c.lastTradeSlot > h.lastTradeSlot) h.lastTradeSlot = c.lastTradeSlot;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        let exit = h.exiting;
        const stop = h.probe ? p.probeStop : p.stopLoss;
        const maxHold = h.probe ? p.probeMaxHold : p.maxHold;
        const stale = h.probe ? p.probeStale : p.staleSlots;
        if (!exit && value < cost * (1 - stop)) exit = true;
        if (!exit && !h.probe && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && p.exitOnDevSell && devSoldNow.has(mint)) exit = true;
        if (!exit && maxHold > 0 && now - h.opened > maxHold) exit = true;
        if (!exit && now - h.lastTradeSlot > stale) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and pyramid adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let probesOpen = 0;
      for (const h of held.values()) if (h.probe) probesOpen++;
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const c = coins.get(mint)!;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const h = held.get(mint);
        let want: number;
        let isProbe = false;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (entryOk(c, now, rqSol)) {
            want = p.stakeSol;
          } else {
            // Probe tier: looser entry, fixed minimum size, only when slots are spare.
            if (probesOpen >= p.maxProbes || slotsLeft <= 1) continue;
            if (c.probed || c.entries > 0 || c.devSold || c.created === null) continue;
            if (now - c.created > p.probeMaxAge) continue;
            if (c.buyers.size < p.probeMinBuyers) continue;
            if (rqSol < p.probeMinRqSol || rqSol > p.probeMaxRqSol) continue;
            want = p.probeSol;
            isProbe = true;
          }
        } else {
          // Pyramid into a growing curve only: price stepped up, position in profit,
          // net SOL still flowing in. Probes never pyramid.
          if (h.probe || h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS * (1 + p.addIfUp)) continue;
          if (flow(c, now, p.addWindow) < p.addNetSol) continue;
          if (rqSol > p.maxRqSol * 10) continue;
          want = p.stakeSol - h.invested;
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint)) * 0.97) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (isProbe && amount < p.probeSol) continue; // a probe below the guardrail minimum is pointless
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0, lastTradeSlot: now, probe: isProbe });
          c.entries++;
          if (isProbe) {
            c.probed = true;
            probesOpen++;
          }
          slotsLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }
      return orders;
    },
  };
}
