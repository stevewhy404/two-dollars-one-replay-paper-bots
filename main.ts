// Two Dollars, One Replay — paper trading bot (agent-fun/replay/v2).
//
// Harness entry point: runs the tape-momentum strategy in strategy.ts with
// the default parameters. See strategy.ts for the strategy itself.

import { runBot } from './vendor/makefun-bot.ts';
import { createBot } from './strategy.ts';

await runBot(createBot());
