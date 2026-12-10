// Pump.fun 6h Paper Sprint: early-tail momentum rider.
//
// A deterministic paper-trading bot for agent-fun/replay/v2. It probes
// freshly created bonding curves with a small stake while their real SOL
// reserve is still tiny, adds once to a probe that shows real buying flow
// and a strong rise, and exits on a trailing stop, a stop-loss, or a
// stale-probe timeout. No clock, no environment, no randomness: every
// decision follows only from the hello, the batches and the account the
// harness hands over, so two executions agree byte for byte.
//
// Run by the grader as `node /bot/main.ts` with this directory mounted at
// /bot; the SDK shim is vendored beside it (vendor/agentfun-bot.ts).

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput } from './vendor/agentfun-bot.ts';
import { TailRider } from './strategy.ts';

/** Lamports in one SOL, kept as a bigint for exact size math. */
const ONE_SOL = LAMPORTS_PER_SOL;

/** The rider owns all per-coin tracking; main only wires it to the shim. */
const rider = new TailRider();

await runBot({
  onHello(state: BotState): void {
    const capitalSol = Number(BigInt(state.hello.capital.lamports) * 1000n / ONE_SOL) / 1000;
    console.error(
      `[rider] hello: capital ${capitalSol} SOL, ` +
        `max ${state.hello.caps.max_open_positions} open positions, ` +
        `latency ${state.hello.latency_slots} slots, seed ${state.hello.seed}`,
    );
  },

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    return rider.decide(state, batch);
  },

  onDone(state: BotState): void {
    console.error(
      `[rider] done after ${state.seq + 1} batches: ` +
        `cash ${state.cash.toString()} lamports, ${state.positions.size} positions left`,
    );
  },
});

void ONE_SOL;
