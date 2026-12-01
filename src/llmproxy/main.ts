import { checkConfigOrExit } from '../config/check.js';
import { Config } from '../config/loader.js';
import { systemClock } from '../db/clock.js';
import { createPool } from '../db/pool.js';
import { log } from '../log.js';
import { buildLlmProxy, OPENROUTER_URL } from './service.js';

const config = new Config();
checkConfigOrExit(config);
const app = buildLlmProxy({
  db: createPool(),
  config,
  clock: systemClock,
  apiKey: process.env.OPENROUTER_API_KEY ?? '',
  upstreamUrl: process.env.LLM_UPSTREAM_URL || OPENROUTER_URL,
});
await app.listen({ host: '0.0.0.0', port: 8080 });
log.info({ port: 8080 }, 'llm-proxy listening');
