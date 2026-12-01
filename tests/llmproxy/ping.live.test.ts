import { describe, expect, it } from 'vitest';
import { llmPing } from '../../src/cli/commands/reports.js';
import { Config } from '../../src/config/loader.js';
import { systemClock } from '../../src/db/clock.js';
import { createPool } from '../../src/db/pool.js';
import { llmClient } from '../../src/llmproxy/client.js';

// (live): run on the server with LIVE=1, DATABASE_URL and LLM_PROXY_URL set, the business
// `demo` created and its business ceiling above 0.
const live = process.env.LIVE === '1';

describe.skipIf(!live)('countersign llm ping (live)', () => {
  it.each(['gpt-6-luna', 'haiku-5.5', 'deepseek-v4.1-flash'])(
    '%s returns text and a costed llm_calls row',
    async (model) => {
      const db = createPool();
      try {
        const deps = {
          db,
          config: new Config(),
          clock: systemClock,
          cp: undefined as never,
          llm: llmClient(),
        };
        const r = await llmPing(deps, 'demo', model);
        expect(r.response.length).toBeGreaterThan(0);
        const row = (
          await db.query(
            `select vendor, cost_musd from llm_calls where model = $1 order by created_at desc limit 1`,
            [model],
          )
        ).rows[0];
        expect(row.vendor).toBe(new Config().catalog().models[model].vendor);
        expect(Number(row.cost_musd)).toBeGreaterThan(0);
      } finally {
        await db.end();
      }
    },
  );
});
