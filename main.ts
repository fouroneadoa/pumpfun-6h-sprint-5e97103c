// SURGE v3 — burst-momentum pyramid bot for the pump.fun 6h paper sprint.
// The grader runs `node /bot/main.ts` (Node strips the types; no build, no
// install). The strategy lives in strategy.ts; the SDK shim is the kit's
// sdk/ts/makefun-bot.ts, vendored byte for byte in vendor/.

import { runBot } from './vendor/makefun-bot.ts';
import { createSurgeBot, SURGE_V3_A } from './strategy.ts';

await runBot(createSurgeBot(SURGE_V3_A));
