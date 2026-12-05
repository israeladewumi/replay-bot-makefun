// Entry point for the replay bot. The grader runs `node /bot/main.ts`;
// runBot reads the hello message and each batch from stdin, keeps the
// account state current, and writes one reply of orders per batch.
// The strategy itself lives in strategy.ts; this file only wires it up.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
