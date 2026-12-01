import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getAgent, getBusiness } from '../../src/db/entities.js';
import { buildMcpServer } from '../../src/tools/mcp-stdio.js';
import { startToolServer, type ToolServer } from '../../src/tools/server.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import { openCeilings, startProxy, type ProxyHarness } from '../helpers/llm.js';
import { BRIEF } from '../helpers/fanout.js';

describe('tools for the Engineer seat', () => {
  let d: TestDeps;
  let p: ProxyHarness;
  let server: ToolServer;
  let runId: string;
  let worktree: string;
  beforeEach(async () => {
    d = await makeDeps();
    p = await startProxy(d);
    await openCeilings(d);
    const b = await getBusiness(d.db, 'demo');
    const a = await getAgent(d.db, b.id, 'engineer');
    runId = (
      await d.db.query(
        `insert into runs (ticket_id, agent_id, status) values ('T-9', $1, 'running') returning id`,
        [a.id],
      )
    ).rows[0].id;
    worktree = mkdtempSync(join(tmpdir(), 'wt-'));
    server = await startToolServer({
      deps: { ...d, dataDir: mkdtempSync(join(tmpdir(), 'data-')), llm: p.llm },
      business: { id: b.id, slug: 'demo' },
      agent: 'engineer',
      runId,
      ticketId: 'T-9',
      ticketType: 'pull_request',
      worktree,
    });
  });
  afterEach(async () => {
    await server.close();
    await Promise.allSettled([...server.pending]);
    await p.stop();
    await d.testDb.drop();
  });

  async function client(token: string) {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await buildMcpServer(server.url, token).connect(a);
    const c = new Client({ name: 'test', version: '1.0.0' });
    await c.connect(b);
    return c;
  }
  const text = (r: Awaited<ReturnType<Client['callTool']>>) =>
    JSON.parse((r.content as { text: string }[])[0].text);

  it('a wrong token is refused; the sixth ask returns ask_limit', async () => {
    const bad = await client('nope');
    const refused = await bad.callTool({ name: 'find_utility', arguments: { query: 'csv' } });
    expect(refused.isError).toBe(true);
    expect(text(refused)).toEqual({ error: 'unauthorized' });

    const c = await client(server.token);
    const tools = await c.listTools();
    expect(tools.tools.map((t) => t.name)).toEqual([
      'find_utility',
      'call_utility',
      'note_candidate',
      'ask',
      'propose',
      'spawn_batch',
      'spawn_status',
    ]);
    p.fake.defaults.ask = { answer: 'Founders who invoice clients every week.' };
    for (let i = 0; i < 5; i++) {
      const r = await c.callTool({
        name: 'ask',
        arguments: { agent: 'growth', question: 'Who is the customer?' },
      });
      expect(text(r)).toEqual({ answer: 'Founders who invoice clients every week.' });
    }
    const sixth = await c.callTool({
      name: 'ask',
      arguments: { agent: 'growth', question: 'And?' },
    });
    expect(text(sixth)).toEqual({ error: 'ask_limit' });
    const asks = p.fake.requests.filter((r) => r.purpose === 'ask');
    expect(asks).toHaveLength(5);
    const prompt = (asks[0].body.messages as { content: string }[])[0].content;
    expect(prompt).toContain('# Growth charter');
    expect(prompt).toContain('<<<QUESTION\nWho is the customer?\nQUESTION>>>');
  });

  it('find_utility, note_candidate and propose go through the endpoint', async () => {
    const c = await client(server.token);
    expect(
      text(
        await c.callTool({
          name: 'note_candidate',
          arguments: { name: 'csv_join', summary: 'Joins two CSV files', path: 'scripts/join.ts' },
        }),
      ),
    ).toEqual({ ok: true });
    const found = text(
      await c.callTool({ name: 'find_utility', arguments: { query: 'join csv files' } }),
    );
    expect(found[0]).toMatchObject({ name: 'csv_join', status: 'candidate' });
    expect(
      (await d.db.query('select checkpoint from runs where id = $1', [runId])).rows[0].checkpoint
        .mcp,
    ).toEqual({ find_utility: 1 });
    const prop = text(
      await c.callTool({
        name: 'propose',
        arguments: {
          title: 'Add a cache',
          impact: 'Faster pages',
          cost_usd: 0,
          recurring: false,
          reversible: true,
          visibility: 'internal',
          action_types: [],
          measure: 'p95 load time',
          undo: 'Remove the cache',
          stop_rule: 'Stop if errors rise',
        },
      }),
    );
    expect(prop).toMatchObject({ status: 'approved' });
    expect((await d.db.query('select actor from proposals')).rows[0].actor).toBe('engineer');
  });

  it('spawn_batch refuses personal data, runs in the background, and spawn_status writes the batch to .fanout/', async () => {
    const c = await client(server.token);
    const pd = await c.callTool({
      name: 'spawn_batch',
      arguments: { brief: BRIEF, items: [{ item_key: 'a', input: { who: 'jo@somewhere.org' } }] },
    });
    expect(text(pd)).toEqual({ error: 'personal_data' });

    p.fake.respond = (r) => {
      const prompt = (r.body.messages as { content: string }[])[0].content;
      if (r.purpose === 'worker') return { purpose: 'worker', content: { answer: 'ok' } };
      if (r.purpose === 'l2' && prompt.includes('<<<OUTPUTS'))
        return { purpose: 'l2', content: { verdict: 'pass', reasons: [] } };
      if (r.purpose === 'l2')
        return {
          purpose: 'l2',
          content: {
            per_item: [...prompt.matchAll(/^item (\S+)$/gm)].map((m) => ({
              item_key: m[1],
              ok: true,
              reason: '',
            })),
          },
        };
      return undefined;
    };
    const items = Array.from({ length: 12 }, (_, i) => ({ item_key: `i${i}`, input: { n: i } }));
    const { spawn_run_id } = text(
      await c.callTool({ name: 'spawn_batch', arguments: { brief: BRIEF, items } }),
    );
    expect(spawn_run_id).toMatch(/^[0-9a-f-]{36}$/);
    await Promise.all([...server.pending]);
    const st = text(await c.callTool({ name: 'spawn_status', arguments: { spawn_run_id } }));
    expect(st).toMatchObject({
      phase: 'accepted',
      counts: { ok: 12 },
      path: `.fanout/${spawn_run_id}.jsonl`,
    });
    expect(readFileSync(join(worktree, st.path), 'utf8').trim().split('\n')).toHaveLength(12);
    // the default worker list was used, with no checks
    expect(p.fake.requests.find((r) => r.purpose === 'worker')!.body.model).toBe(
      'deepseek/deepseek-v4.1-flash-1017',
    );
  });
});
