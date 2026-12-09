// Pump.fun 6H Paper Bot Sprint — early-entry runner bot (see strategy.ts).
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
