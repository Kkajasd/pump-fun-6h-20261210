// Early-tail momentum rider: the strategy behind main.ts.
//
// Idea: most fresh pump.fun curves die fast, but the few that catch real
// buying in their first minutes run hard. This rider only fishes in that
// early tail — a coin is probed while its real SOL reserve is still at
// most MAX_RQ_SOL — with a small fixed stake, adds once when the probe is
// confirmed by flow and price, and gets out on a trailing stop, a
// stop-loss, or a stale-probe timeout. Everything is decided from the
// harness state with exact bigint ratio math; there is no clock, no
// environment read and no randomness, so two runs agree byte for byte.
//
// Tuned values measured on this kit's dev window: maxRqSol 1.5 SOL and a
// 60-slot probe hold. The remaining thresholds are plain round numbers
// chosen to keep every round trip meaningful (at least 0.01 SOL) while
// capping the loss any single coin can inflict.

import type { Batch, BotState, OrderInput } from './vendor/agentfun-bot.ts';

/** One SOL in lamports, as a bigint. */
const SOL = 1_000_000_000n;

/** Probe only while a coin's real SOL reserve is at most this (early tail). */
const MAX_RQ_LAMPORTS = (SOL * 3n) / 2n;

/** Stake of one probe (0.012 SOL) and the smallest buy worth sending. */
const PROBE_LAMPORTS = 12_000_000n;
const MIN_BUY_LAMPORTS = 10_000_000n;

/** A probe that never earns an add is closed after this many slots. */
const PROBE_MAX_HOLD_SLOTS = 60;
/** An added (confirmed) position may run at most this many slots. */
const ADDED_MAX_HOLD_SLOTS = 300;
/** Only coins created within this many slots are probe candidates.
 * A coin that takes longer than this to reach a probeable size got there
 * on a slow grind, not a crowd rush, and is skipped. */
const PROBE_AGE_SLOTS = 14;
/** A probe needs at least this many distinct buyers behind it already. */
const MIN_PROBE_BUYERS = 3;
/** A probe needs the price already up this far (bps) from its birth: 5%.
 * (At a 1.5 SOL real reserve the virtual price has only moved ~8%, so a
 * higher bar would wait until the early tail has already passed.) */
const PROBE_MOMENTUM_BPS = 500;

/** Sell when the price falls this far (bps) below its peak: 10%.
 * Gains in this window evaporate fast, so the trail must bite early and
 * bank whatever a probe has made. */
const TRAIL_BPS = 1000;
/** Sell when the price falls this far (bps) below the entry: 25%. */
const STOP_BPS = 2500;
/** Add when the price rises this far (bps) above the entry: 30%. */
const ADD_STEP_BPS = 3000;
/** Bank half the position when it rises this far (bps) above entry: 15%.
 * Runners here peak inside the probe window and then fade, so gains are
 * taken while they are on the table instead of waiting for the timeout. */
const TAKE_PROFIT_BPS = 1500;

/** An add needs at least this much buy flow (0.1 SOL) since creation. */
const MIN_FLOW_LAMPORTS = SOL / 10n;
/** ... from at least this many distinct buyers. */
const MIN_BUYERS = 3;
/** At most one add per coin. */
const MAX_ADDS = 1;

const MAX_SLIPPAGE_BUY_BPS = 1000;
const MAX_SLIPPAGE_SELL_BPS = 2000;
const BPS_DEN = 10_000n;

/** True when price aQ/aT is at or below refQ/refT reduced by dropBps. */
function atOrBelowBy(aQ: bigint, aT: bigint, refQ: bigint, refT: bigint, dropBps: number): boolean {
  return aQ * refT * BPS_DEN <= refQ * aT * (BPS_DEN - BigInt(dropBps));
}

/** True when price aQ/aT is at or above refQ/refT raised by riseBps. */
function atOrAboveBy(aQ: bigint, aT: bigint, refQ: bigint, refT: bigint, riseBps: number): boolean {
  return aQ * refT * BPS_DEN >= refQ * aT * (BPS_DEN + BigInt(riseBps));
}

/** Everything the rider remembers about one coin. */
interface CoinRecord {
  mint: string;
  firstSlot: number;
  buyFlow: bigint;
  sellFlow: bigint;
  buyTrades: number;
  sellTrades: number;
  buyers: Set<string>;
  peakQ: bigint;
  peakT: bigint;
  hasPeak: boolean;
  /** Virtual reserves when the coin was first seen: its birth price. */
  birthQ: bigint;
  birthT: bigint;
  hasBirth: boolean;
  adds: number;
  /** True once half the position has been banked at the take-profit line. */
  tookProfit: boolean;
  probed: boolean;
  held: boolean;
  exited: boolean;
}

/** A fresh, empty record for a mint first seen at `slot`. */
function newRecord(mint: string, slot: number): CoinRecord {
  return {
    mint,
    firstSlot: slot,
    buyFlow: 0n,
    sellFlow: 0n,
    buyTrades: 0,
    sellTrades: 0,
    buyers: new Set<string>(),
    peakQ: 0n,
    peakT: 1n,
    hasPeak: false,
    birthQ: 0n,
    birthT: 1n,
    hasBirth: false,
    adds: 0,
    tookProfit: false,
    probed: false,
    held: false,
    exited: false,
  };
}

/** The rider: per-coin books plus the per-batch decision. */
export class TailRider {
  private readonly coins = new Map<string, CoinRecord>();

  /** Fold one batch's events into the books, then decide the orders. */
  decide(state: BotState, batch: Batch): OrderInput[] {
    this.foldEvents(batch);
    this.refreshHoldings(state);
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();

    // 1. Exits first: a coin leaving frees a slot for a fresh probe.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (this.hasPendingSell(state, mint)) continue;
      const record = this.coins.get(mint);
      if (record === undefined) continue;
      const priceQ = curve.virtual_quote_reserves;
      const priceT = curve.virtual_token_reserves;
      if (priceT <= 0n) continue;
      const age = batch.slot - record.firstSlot;
      const entryQ = holding.cost_lamports;
      const entryT = holding.token_amount;
      const staleProbe = record.adds === 0 && age > PROBE_MAX_HOLD_SLOTS;
      const staleAdded = record.adds > 0 && age > ADDED_MAX_HOLD_SLOTS;
      const stopped = atOrBelowBy(priceQ, priceT, entryQ, entryT, STOP_BPS);
      const trailed =
        record.hasPeak && atOrBelowBy(priceQ, priceT, record.peakQ, record.peakT, TRAIL_BPS);
      if (staleProbe || staleAdded || stopped || trailed) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: MAX_SLIPPAGE_SELL_BPS,
        });
      }
    }

    // 2. Take profit: bank half of a probe that has risen clear of its
    // entry, once per coin. The rest keeps riding under the exit rules.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (this.exiting(orders, mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (this.hasPendingSell(state, mint)) continue;
      const record = this.coins.get(mint);
      if (record === undefined || record.tookProfit) continue;
      const priceQ = curve.virtual_quote_reserves;
      const priceT = curve.virtual_token_reserves;
      if (priceT <= 0n) continue;
      if (!atOrAboveBy(priceQ, priceT, holding.cost_lamports, holding.token_amount, TAKE_PROFIT_BPS)) {
        continue;
      }
      const half = holding.token_amount / 2n;
      if (half <= 0n) continue;
      orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: MAX_SLIPPAGE_SELL_BPS });
      record.tookProfit = true;
    }

    // 3. Adds: a held probe that rose and keeps attracting buyers gets one top-up.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (this.exiting(orders, mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const record = this.coins.get(mint);
      if (record === undefined || record.adds >= MAX_ADDS) continue;
      const priceQ = curve.virtual_quote_reserves;
      const priceT = curve.virtual_token_reserves;
      if (priceT <= 0n) continue;
      const entryQ = holding.cost_lamports;
      const entryT = holding.token_amount;
      const confirmed =
        atOrAboveBy(priceQ, priceT, entryQ, entryT, ADD_STEP_BPS) &&
        record.buyFlow >= MIN_FLOW_LAMPORTS &&
        record.buyers.size >= MIN_BUYERS;
      if (!confirmed) continue;
      const cap = state.maxBuyLamports(mint);
      const size = cap < PROBE_LAMPORTS ? cap : PROBE_LAMPORTS;
      if (size < MIN_BUY_LAMPORTS || free < size + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: MAX_SLIPPAGE_BUY_BPS });
      free -= size + tx;
      record.adds += 1;
    }

    // 4. Probes: fresh coins, still in the early tail, in first-seen order.
    // Scanning the books (not just this batch's CreateEvents) also catches
    // a coin whose size cap only grows large enough a few slots after its
    // creation, while it is still young and its real reserve still small.
    for (const record of this.coins.values()) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (slots <= 0) break;
      if (record.probed || record.exited) continue;
      const mint = record.mint;
      if (state.positions.has(mint) || this.hasPendingBuy(state, mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const age = batch.slot - record.firstSlot;
      if (age > PROBE_AGE_SLOTS) continue;
      if (curve.real_quote_reserves > MAX_RQ_LAMPORTS) continue;
      // Momentum filter: only ride a coin that is already climbing from
      // its birth price; a coin that reached this reserve level flat or
      // fading has no early buyers left to carry it.
      if (
        !record.hasBirth ||
        !atOrAboveBy(
          curve.virtual_quote_reserves,
          curve.virtual_token_reserves,
          record.birthQ,
          record.birthT,
          PROBE_MOMENTUM_BPS,
        )
      ) {
        continue;
      }
      // Crowd filter: the climb must be spread over several distinct
      // buyers, not one wallet pumping its own curve.
      if (record.buyers.size < MIN_PROBE_BUYERS) continue;
      // Dominance filter: buys must clearly outweigh sells so far; a coin
      // that reached this reserve level on churn is already being exited
      // by the same hands that pushed it up.
      if (record.sellFlow > 0n && record.buyFlow < record.sellFlow * 3n) continue;
      const cap = state.maxBuyLamports(mint);
      const size = cap < PROBE_LAMPORTS ? cap : PROBE_LAMPORTS;
      if (size < MIN_BUY_LAMPORTS || free < size + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: MAX_SLIPPAGE_BUY_BPS });
      free -= size + tx;
      slots -= 1;
      record.probed = true;
    }

    return orders;
  }

  /** Fold this batch's events into the per-coin flow books. */
  private foldEvents(batch: Batch): void {
    for (const event of batch.events) {
      let record = this.coins.get(event.mint);
      if (record === undefined) {
        record = newRecord(event.mint, batch.slot);
        this.coins.set(event.mint, record);
      }
      // The first reserves ever seen for the coin are its birth price: the
      // reference every later momentum comparison is measured against.
      if (!record.hasBirth && event.event !== 'CompleteEvent') {
        const tokenReserves = BigInt(event.virtual_token_reserves);
        if (tokenReserves > 0n) {
          record.birthQ = BigInt(event.virtual_quote_reserves);
          record.birthT = tokenReserves;
          record.hasBirth = true;
        }
      }
      if (event.event === 'TradeEvent') {
        const amount = BigInt(event.sol_amount);
        if (event.is_buy) {
          record.buyFlow += amount;
          record.buyTrades += 1;
          record.buyers.add(event.user);
        } else {
          record.sellFlow += amount;
          record.sellTrades += 1;
        }
      }
    }
  }

  /**
   * Sync holdings with the account: track each held coin's peak price and
   * mark coins whose position vanished (sold, completed or flattened) as
   * exited, so the rider never re-probes a coin it already left.
   */
  private refreshHoldings(state: BotState): void {
    for (const record of this.coins.values()) {
      const holding = state.positions.get(record.mint);
      if (holding !== undefined) {
        record.held = true;
        const curve = state.curves.get(record.mint);
        if (curve !== undefined && curve.virtual_token_reserves > 0n) {
          const q = curve.virtual_quote_reserves;
          const t = curve.virtual_token_reserves;
          if (!record.hasPeak || q * record.peakT > record.peakQ * t) {
            record.peakQ = q;
            record.peakT = t;
            record.hasPeak = true;
          }
        }
      } else if (record.held && !this.hasPendingSell(state, record.mint)) {
        record.held = false;
        record.exited = true;
      }
    }
  }

  /** True when a sell for `mint` is already waiting for its fill. */
  private hasPendingSell(state: BotState, mint: string): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint && pending.order.side === 'sell') return true;
    }
    return false;
  }

  /** True when a buy for `mint` is already waiting for its fill. */
  private hasPendingBuy(state: BotState, mint: string): boolean {
    for (const pending of state.pending.values()) {
      if (pending.order.mint === mint && pending.order.side === 'buy') return true;
    }
    return false;
  }

  /** True when `orders` already carries a sell for `mint` this batch. */
  private exiting(orders: readonly OrderInput[], mint: string): boolean {
    for (const order of orders) {
      if (order.mint === mint && order.side === 'sell') return true;
    }
    return false;
  }
}
