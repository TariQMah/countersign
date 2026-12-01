import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getAgent, getBusiness } from '../../src/db/entities.js';
import { runJob } from '../../src/scheduler/runner.js';
import {
  auditNoSearch,
  callUtility,
  findUtility,
  noteCandidate,
  warehouseIndex,
} from '../../src/warehouse/index.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

const card = (name: string, summary: string, tags: string[] = []) => ({
  name,
  version: '1.0.0',
  kind: 'script',
  summary,
  tags,
  side_effects: 'none',
  owner_agent: 'engineer',
  team: 'build',
  inputs: { type: 'object', properties: { rows: { type: 'array' } }, required: ['rows'] },
  outputs: { type: 'object' },
  example: { input: { rows: [] }, output: {} },
});

async function addUtility(d: TestDeps, c: ReturnType<typeof card>, status = 'trial') {
  const r = await d.db.query(
    `insert into utilities (name, version, kind, status, side_effects, card, owner_agent, team_slug)
     values ($1, '1.0.0', 'script', $2, 'none', $3::jsonb, 'engineer', 'build') returning id`,
    [c.name, status, JSON.stringify(c)],
  );
  return r.rows[0].id as string;
}

/** A root with built utilities written as plain JavaScript. */
function rootWith(utilities: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'warehouse-'));
  for (const [name, js] of Object.entries(utilities)) {
    const dir = join(root, 'dist', 'warehouse', 'utilities', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'run.js'), js);
  }
  return root;
}

const ECHO = `let t='';process.stdin.on('data',c=>t+=c).on('end',()=>process.stdout.write(JSON.stringify({rows:JSON.parse(t).rows.length,env:Object.keys(process.env),cwd:process.cwd()})));`;
const HANG = `setInterval(()=>{},1000);`;

describe('warehouse', () => {
  let d: TestDeps;
  beforeEach(async () => {
    d = await makeDeps();
  });
  afterEach(async () => d.testDb.drop());

  it('the one matching card is first, at most 7 are returned, and the result is small', async () => {
    await addUtility(
      d,
      card('csv_dedupe', 'Removes duplicate rows from CSV data', ['csv', 'dedupe']),
    );
    const others = [
      ['json_merge', 'Merges two JSON objects deeply', ['json']],
      ['rows_sort', 'Sorts rows by a column', ['rows', 'sort']],
      ['csv_split', 'Splits a CSV file into chunks', ['csv']],
      ['date_parse', 'Parses dates in many formats', ['dates']],
      ['url_clean', 'Removes tracking parameters from URLs', ['urls']],
      ['text_trim', 'Trims whitespace from every line', ['text']],
      ['rows_from_csv', 'Reads rows from CSV text', ['csv', 'rows']],
      ['slug_make', 'Makes a URL slug from a title', ['slug']],
      ['dup_finder', 'Finds duplicate files by hash', ['duplicate', 'files']],
    ] as const;
    for (const [n, s, t] of others) await addUtility(d, card(n, s, [...t]));
    const r = await findUtility(d, 'remove duplicate rows from csv', 'demo');
    expect(r[0].name).toBe('csv_dedupe');
    expect(r[0]).toEqual({
      name: 'csv_dedupe',
      version: '1.0.0',
      status: 'trial',
      summary: 'Removes duplicate rows from CSV data',
      input_names: ['rows'],
    });
    expect(r.length).toBeLessThanOrEqual(7);
    expect(JSON.stringify(r).length).toBeLessThanOrEqual(2800);
  });

  it('counts find_utility calls in the run checkpoint', async () => {
    const b = await getBusiness(d.db, 'demo');
    const a = await getAgent(d.db, b.id, 'engineer');
    const run = (
      await d.db.query(
        `insert into runs (ticket_id, agent_id, status) values ('t', $1, 'running') returning id`,
        [a.id],
      )
    ).rows[0].id;
    await findUtility(d, 'anything', 'demo', run);
    await findUtility(d, 'anything', 'demo', run);
    expect(
      (await d.db.query('select checkpoint from runs where id = $1', [run])).rows[0].checkpoint,
    ).toEqual({ mcp: { find_utility: 2 } });
  });

  it('bad_input; a utility past the limit leaves a failed call row; a quarantined one is not_callable', async () => {
    const root = rootWith({ echo_rows: ECHO, hang_rows: HANG, old_rows: ECHO });
    const echo = await addUtility(d, card('echo_rows', 'Counts rows'));
    await addUtility(d, card('hang_rows', 'Never ends'));
    await addUtility(d, card('old_rows', 'Quarantined'), 'quarantined');
    const ctx = { business: 'demo', actor: 'engineer', root, timeoutSeconds: 1 };

    await expect(callUtility(d, 'echo_rows', { nope: 1 }, ctx)).rejects.toMatchObject({
      code: 'bad_input',
    });
    const out = (await callUtility(d, 'echo_rows', { rows: [1, 2, 3] }, ctx)) as {
      rows: number;
      env: string[];
      cwd: string;
    };
    expect(out.rows).toBe(3);
    expect(out.env).toEqual(['PATH']);
    expect(out.cwd).not.toBe(process.cwd());
    await expect(callUtility(d, 'hang_rows', { rows: [] }, ctx)).rejects.toMatchObject({
      code: 'timeout',
    });
    await expect(callUtility(d, 'old_rows', { rows: [] }, ctx)).rejects.toMatchObject({
      code: 'not_callable',
    });
    const calls = (
      await d.db.query(
        `select u.name, c.ok from utility_calls c join utilities u on u.id = c.utility_id order by c.created_at`,
      )
    ).rows;
    expect(calls).toEqual([
      { name: 'echo_rows', ok: true },
      { name: 'hang_rows', ok: false },
    ]);
    const u = (await d.db.query('select use_count, ok_streak from utilities where id = $1', [echo]))
      .rows[0];
    expect(u).toEqual({ use_count: 1, ok_streak: 1 });
  });

  it('20 calls of which 5 fail, then warehouse:health: quarantined and one Fix or remove ticket', async () => {
    const id = await addUtility(d, card('flaky_rows', 'Sometimes fails'));
    const b = await getBusiness(d.db, 'demo');
    for (let i = 0; i < 20; i++)
      await d.db.query(
        `insert into utility_calls (utility_id, version, business_id, actor, ok, duration_ms, created_at)
         values ($1, '1.0.0', $2, 'engineer', $3, 10, now() + $4 * interval '1 second')`,
        [id, b.id, i >= 5, i],
      );
    await runJob({ ...d, dataDir: '/tmp' }, 'warehouse:health');
    await runJob({ ...d, dataDir: '/tmp' }, 'warehouse:health');
    expect(
      (await d.db.query('select status from utilities where id = $1', [id])).rows[0].status,
    ).toBe('quarantined');
    const t = [...d.cp.tickets.values()].filter(
      (x) => x.title === 'Fix or remove utility flaky_rows',
    );
    expect(t).toHaveLength(1);
    expect(t[0].body).toContain('repo: platform');
  });

  it('warehouse:health promotes a steady trial utility and archives an unused one', async () => {
    const a = await addUtility(d, card('steady_rows', 'Steady'));
    await d.db.query('update utilities set ok_streak = 30, last_used_at = $2 where id = $1', [
      a,
      d.clock(),
    ]);
    const b = await addUtility(d, card('unused_rows', 'Unused'));
    await d.db.query(`update utilities set created_at = $2 where id = $1`, [
      b,
      new Date('2026-08-01'),
    ]);
    await runJob({ ...d, dataDir: '/tmp' }, 'warehouse:health');
    const st = (await d.db.query('select name, status from utilities order by name')).rows;
    expect(st).toEqual([
      { name: 'steady_rows', status: 'stable' },
      { name: 'unused_rows', status: 'archived' },
    ]);
  });

  it('noteCandidate three times for one name makes one Contribute utility ticket', async () => {
    const o = {
      name: 'csv_join',
      summary: 'Joins two CSVs',
      path: 'scripts/join.ts',
      business: 'demo',
      agent: 'engineer',
    };
    expect(await noteCandidate(d, o)).toMatchObject({ ok: true, use_count: 1 });
    expect(await noteCandidate(d, o)).toMatchObject({ use_count: 2 });
    const third = await noteCandidate(d, o);
    expect(third.ticket_id).toBeTruthy();
    expect(await noteCandidate(d, o)).toMatchObject({ use_count: 4 });
    const t = [...d.cp.tickets.values()].filter((x) => x.title === 'Contribute utility csv_join');
    expect(t).toHaveLength(1);
    expect(t[0].body).toContain('repo: platform');
    expect(t[0].body).toContain('warehouse-gate');
    // a candidate of this business is found by search
    expect((await findUtility(d, 'join csv', 'demo'))[0]).toMatchObject({
      name: 'csv_join',
      status: 'candidate',
    });
  });

  it('a seat diff that adds scripts/x.sh with no find_utility call gets one no_search flag', async () => {
    const b = await getBusiness(d.db, 'demo');
    const a = await getAgent(d.db, b.id, 'engineer');
    const run = (
      await d.db.query(
        `insert into runs (ticket_id, agent_id, status) values ('t', $1, 'running') returning id`,
        [a.id],
      )
    ).rows[0].id;
    const diff =
      'diff --git a/scripts/x.sh b/scripts/x.sh\nnew file mode 100755\n--- /dev/null\n+++ b/scripts/x.sh\n@@ -0,0 +1 @@\n+echo hi\n';
    expect(await auditNoSearch(d.db, { id: run, business_id: b.id }, diff)).toBe(true);
    expect(await auditNoSearch(d.db, { id: run, business_id: b.id }, diff)).toBe(false);
    const f = (await d.db.query('select kind, detail from audit_flags')).rows;
    expect(f).toEqual([
      { kind: 'no_search', detail: 'added scripts/x.sh without calling find_utility' },
    ]);
    // a run that searched first is not flagged
    const run2 = (
      await d.db.query(
        `insert into runs (ticket_id, agent_id, status, checkpoint) values ('t2', $1, 'running', '{"mcp":{"find_utility":1}}') returning id`,
        [a.id],
      )
    ).rows[0].id;
    expect(await auditNoSearch(d.db, { id: run2, business_id: b.id }, diff)).toBe(false);
  });

  it('countersign warehouse index upserts cards and --check notices a stale index', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wh-index-'));
    mkdirSync(join(root, 'warehouse', 'utilities', 'csv_dedupe'), { recursive: true });
    const { stringify } = await import('yaml');
    writeFileSync(
      join(root, 'warehouse/utilities/csv_dedupe/card.yaml'),
      stringify(card('csv_dedupe', 'Removes duplicate rows')),
    );
    await expect(warehouseIndex(d, { root, check: true })).rejects.toMatchObject({
      code: 'index_out_of_date',
    });
    expect(await warehouseIndex(d, { root })).toMatchObject({ cards: 1, changed: true });
    expect(await warehouseIndex(d, { root, check: true })).toMatchObject({ changed: false });
    await d.db.query(`update utilities set ok_streak = 5, status = 'stable'`);
    writeFileSync(
      join(root, 'warehouse/utilities/csv_dedupe/card.yaml'),
      stringify({ ...card('csv_dedupe', 'Removes duplicate rows'), version: '1.1.0' }),
    );
    await warehouseIndex(d, { root });
    expect((await d.db.query('select version, status, ok_streak from utilities')).rows[0]).toEqual({
      version: '1.1.0',
      status: 'trial',
      ok_streak: 0,
    });
  });
});
