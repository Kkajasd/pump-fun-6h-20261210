// Early-tail rider: a deterministic paper-trading bot for the pump.fun 6H replay
// (agent-fun/replay/v2). Strategy in strategy.ts; the SDK shim is the kit's own,
// vendored byte for byte.

import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
