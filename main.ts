// Spike rider entrypoint: run by the grader as `node /bot/main.ts` (Node 22 runs TS as-is).

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
