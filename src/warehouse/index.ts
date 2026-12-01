import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ajv } from 'ajv';
import type { Deps } from '../cli/deps.js';
import { getBusiness, TEAM_OF_AGENT } from '../db/entities.js';
import type { Queryable } from '../db/pool.js';
import { PlatformError } from '../errors.js';
import { createPlatformTicket } from '../harness/tickets.js';
import { registerJob } from '../scheduler/jobs.js';
import { cardWords, loadCards, warehouseRoot, words, type Card } from './card.js';

export const CONTRIBUTION_GATE =
  'The warehouse-gate check passes: a valid card with side_effects none, a passing test, imports only from Node and warehouse/allowlist.lock, no business data or secrets, not a duplicate, at most 200 KB';

// ---- countersign warehouse index -------------------------------------------------------------

/** countersign warehouse index [--check]. */
export async function warehouseIndex(
  deps: Pick<Deps, 'db' | 'clock'>,
  o: { check?: boolean; root?: string } = {},
): Promise<{ cards: number; changed: boolean; upserted?: number }> {
  const root = o.root ?? warehouseRoot();
  const cards = loadCards(root).map((c) => c.card);
  const text = `${JSON.stringify(cards, null, 2)}\n`;
  const path = join(root, 'warehouse', 'index.json');
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const changed = current !== text;
  if (o.check) {
    if (changed)
      throw new PlatformError(
        'index_out_of_date',
        'warehouse/index.json is out of date: run countersign warehouse index',
      );
    return { cards: cards.length, changed: false };
  }
  if (changed) writeFileSync(path, text);
  let upserted = 0;
  for (const c of cards) {
    const r = await deps.db.query(
      `insert into utilities (name, version, kind, status, side_effects, card, owner_agent, team_slug)
       values ($1, $2, $3, 'trial', $4, $5::jsonb, $6, $7)
       on conflict (name) do update set
         status = case when utilities.version <> excluded.version or utilities.status = 'candidate'
                       then 'trial' else utilities.status end,
         ok_streak = case when utilities.version <> excluded.version then 0 else utilities.ok_streak end,
         version = excluded.version, kind = excluded.kind, side_effects = excluded.side_effects,
         card = excluded.card, owner_agent = excluded.owner_agent, team_slug = excluded.team_slug,
         business_id = null
       returning id`,
      [c.name, c.version, c.kind, c.side_effects, JSON.stringify(c), c.owner_agent, c.team],
    );
    upserted += r.rowCount ?? 0;
  }
  return { cards: cards.length, changed, upserted };
}

// ---- findUtility --------------------------------------------------------------------------

export interface FoundUtility {
  name: string;
  version: string;
  status: string;
  summary: string;
  input_names: string[];
}

/** findUtility. Adds 1 to runs.checkpoint.mcp.find_utility of the calling run. */
export async function findUtility(
  deps: Pick<Deps, 'db' | 'config'>,
  query: string,
  business: string,
  runId?: string | null,
): Promise<FoundUtility[]> {
  const w = deps.config.platform().warehouse;
  const b = await getBusiness(deps.db, business);
  if (runId)
    await deps.db.query(
      `update runs set checkpoint = jsonb_set(
         jsonb_set(checkpoint, '{mcp}', coalesce(checkpoint->'mcp', '{}'::jsonb)),
         '{mcp,find_utility}', to_jsonb(coalesce((checkpoint->'mcp'->>'find_utility')::int, 0) + 1))
       where id = $1`,
      [runId],
    );
  const q = [...new Set(words(query))];
  if (!q.length) return [];
  const rows = await deps.db.query<{
    name: string;
    version: string;
    status: string;
    card: Partial<Card> & { summary?: string };
  }>(
    `select name, version, status, card from utilities
      where status in ('trial', 'stable') or (status = 'candidate' and business_id = $1)`,
    [b.id],
  );
  return rows.rows
    .map((u) => {
      const cw = cardWords({ name: u.name, summary: u.card.summary, tags: u.card.tags });
      return { u, score: q.filter((x) => cw.has(x)).length / q.length };
    })
    .filter((x) => x.score >= w.search_min_score)
    .sort((a, b2) => b2.score - a.score || a.u.name.localeCompare(b2.u.name))
    .slice(0, w.search_max_results)
    .map(({ u }) => ({
      name: u.name,
      version: u.version,
      status: u.status,
      summary: u.card.summary ?? '',
      input_names: Object.keys(
        ((u.card.inputs as { properties?: Record<string, unknown> } | undefined)?.properties ??
          {}) as Record<string, unknown>,
      ),
    }));
}

// ---- callUtility --------------------------------------------------------------------------

/** Runs node on a file with stdin, only PATH in the environment, a timeout and an empty cwd. */
function runIsolated(
  file: string,
  input: string,
  timeoutSeconds: number,
): Promise<{ code: number; stdout: string; timedOut: boolean; ms: number }> {
  const cwd = mkdtempSync(join(tmpdir(), 'utility-'));
  const start = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [file], {
      cwd,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const out: Buffer[] = [];
    child.stdout.on('data', (b: Buffer) => out.push(b));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutSeconds * 1000);
    child.on('close', (code) => {
      clearTimeout(timer);
      rmSync(cwd, { recursive: true, force: true });
      resolve({
        code: timedOut ? 124 : (code ?? 1),
        stdout: Buffer.concat(out).toString('utf8'),
        timedOut,
        ms: Date.now() - start,
      });
    });
    child.stdin.on('error', () => undefined);
    child.stdin.end(input);
  });
}

export interface CallContext {
  business: string;
  actor: string;
  ticketId?: string | null;
  root?: string;
  /** Overrides warehouse.call_timeout_seconds (tests). */
  timeoutSeconds?: number;
}

/** callUtility. */
export async function callUtility(
  deps: Pick<Deps, 'db' | 'config' | 'clock'>,
  name: string,
  input: unknown,
  ctx: CallContext,
): Promise<unknown> {
  const w = deps.config.platform().warehouse;
  const u = (await deps.db.query('select * from utilities where name = $1', [name])).rows[0];
  if (!u || (u.status !== 'trial' && u.status !== 'stable'))
    throw new PlatformError('not_callable', `utility ${name} is ${u?.status ?? 'unknown'}`);
  const ajv = new Ajv({ strict: false, allErrors: true });
  if (!ajv.validate(u.card.inputs, input))
    throw new PlatformError('bad_input', ajv.errorsText(ajv.errors));
  const b = await getBusiness(deps.db, ctx.business);
  const file = join(ctx.root ?? warehouseRoot(), 'dist', 'warehouse', 'utilities', name, 'run.js');
  const r = existsSync(file)
    ? await runIsolated(file, JSON.stringify(input), ctx.timeoutSeconds ?? w.call_timeout_seconds)
    : { code: 1, stdout: '', timedOut: false, ms: 0 };
  let error: PlatformError | null = null;
  let output: unknown = null;
  if (!existsSync(file))
    error = new PlatformError('not_built', `${name} is not built (pnpm build)`);
  else if (r.timedOut)
    error = new PlatformError(
      'timeout',
      `${name} ran past ${ctx.timeoutSeconds ?? w.call_timeout_seconds}s`,
    );
  else if (r.code !== 0)
    error = new PlatformError('utility_failed', `${name} exited with ${r.code}`);
  else if (r.stdout.length > w.call_output_max_chars)
    error = new PlatformError(
      'output_too_large',
      `more than ${w.call_output_max_chars} characters`,
    );
  else {
    try {
      output = JSON.parse(r.stdout);
    } catch {
      error = new PlatformError('utility_failed', `${name} did not write one JSON value`);
    }
  }
  const ok = error === null;
  await deps.db.query(
    `insert into utility_calls (utility_id, version, business_id, actor, ticket_id, ok, duration_ms)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [u.id, u.version, b.id, ctx.actor, ctx.ticketId ?? null, ok, r.ms],
  );
  await deps.db.query(
    `update utilities set use_count = use_count + 1, last_used_at = $2,
       ok_streak = case when $3 then ok_streak + 1 else 0 end where id = $1`,
    [u.id, deps.clock(), ok],
  );
  if (error) throw error;
  return output;
}

// ---- noteCandidate ------------------------------------------------------------------------

/** noteCandidate. */
export async function noteCandidate(
  deps: Pick<Deps, 'db' | 'config' | 'cp'>,
  o: { name: string; summary: string; path: string; business: string; agent: string },
): Promise<{ ok: true; use_count: number; ticket_id?: string }> {
  if (!/^[a-z][a-z0-9_]{2,40}$/.test(o.name))
    throw new PlatformError('bad_name', 'name must match [a-z][a-z0-9_]{2,40}');
  const b = await getBusiness(deps.db, o.business);
  const existing = (await deps.db.query('select * from utilities where name = $1', [o.name]))
    .rows[0];
  let count: number;
  if (!existing) {
    await deps.db.query(
      `insert into utilities (name, version, kind, status, side_effects, card, owner_agent, team_slug, business_id, use_count)
       values ($1, '0.0.0', 'script', 'candidate', 'none', $2::jsonb, $3, $4, $5, 1)`,
      [
        o.name,
        JSON.stringify({ name: o.name, summary: o.summary.slice(0, 160), path: o.path }),
        o.agent,
        TEAM_OF_AGENT[o.agent] ?? 'build',
        b.id,
      ],
    );
    count = 1;
  } else if (existing.status === 'candidate' && existing.business_id === b.id) {
    count = (
      await deps.db.query(
        'update utilities set use_count = use_count + 1 where id = $1 returning use_count',
        [existing.id],
      )
    ).rows[0].use_count;
  } else throw new PlatformError('name_taken', `a utility named ${o.name} already exists`);
  if (count === deps.config.platform().warehouse.candidate_uses_to_contribute) {
    const t = await createPlatformTicket(deps.cp, {
      business: b.slug,
      agent: 'engineer',
      type: 'pull_request',
      repo: 'platform',
      title: `Contribute utility ${o.name}`,
      dod: CONTRIBUTION_GATE,
      text: `Candidate: ${o.summary}\nWhere it was written: ${o.path}`,
    });
    return { ok: true, use_count: count, ticket_id: t.id };
  }
  return { ok: true, use_count: count };
}

// ---- warehouse:health ---------------------------------------------------------------------

registerJob('warehouse:health', {
  schedule: '0 1 * * *',
  async run(deps) {
    const w = deps.config.platform().warehouse;
    const now = deps.clock();
    const quarantined: string[] = [];
    const live = await deps.db.query<{ id: string; name: string }>(
      `select id, name from utilities where status in ('trial', 'stable') order by name`,
    );
    for (const u of live.rows) {
      const calls = await deps.db.query<{ ok: boolean }>(
        `select ok from utility_calls where utility_id = $1 order by created_at desc, id desc limit $2`,
        [u.id, w.quarantine_window],
      );
      const n = calls.rows.length;
      const failed = calls.rows.filter((c) => !c.ok).length;
      if (n < w.quarantine_min_calls || failed / n <= w.quarantine_fail_share) continue;
      await deps.db.query(`update utilities set status = 'quarantined' where id = $1`, [u.id]);
      quarantined.push(u.name);
      for (const slug of deps.config.businesses().slice(0, 1))
        await createPlatformTicket(deps.cp, {
          business: slug,
          agent: 'engineer',
          type: 'pull_request',
          repo: 'platform',
          title: `Fix or remove utility ${u.name}`,
          dod: `${u.name} passes its test and fails no more than ${Math.round(w.quarantine_fail_share * 100)}% of calls, or is removed from warehouse/utilities`,
          text: `${failed} of the last ${n} calls failed.`,
        });
    }
    const stable = await deps.db.query(
      `update utilities set status = 'stable' where status = 'trial' and ok_streak >= $1 returning name`,
      [w.stable_after_ok_calls],
    );
    const archived = await deps.db.query(
      `update utilities set status = 'archived'
        where status in ('trial', 'stable') and coalesce(last_used_at, created_at) < $1 returning name`,
      [new Date(now.getTime() - w.archive_after_days * 86_400_000)],
    );
    return {
      quarantined,
      stable: stable.rows.map((r) => r.name),
      archived: archived.rows.map((r) => r.name),
    };
  },
});

// ---- end of every seat run ----------------------------------------------------------------

/** Paths the diff adds (new files). */
export function addedFiles(diff: string): string[] {
  return [...diff.matchAll(/^diff --git a\/(\S+) b\/\S+\nnew file mode/gm)].map((m) => m[1]);
}

/**
 * The no_search audit: a seat diff that adds a script (a path with a scripts folder, or
 * a .sh file) when the run never called find_utility.
 */
export async function auditNoSearch(
  db: Queryable,
  run: { id: string; business_id: string },
  diff: string,
): Promise<boolean> {
  const scripts = addedFiles(diff).filter(
    (p) => p.split('/').slice(0, -1).includes('scripts') || p.endsWith('.sh'),
  );
  if (!scripts.length) return false;
  const flagged = await db.query(
    `select 1 from audit_flags where run_id = $1 and kind = 'no_search' limit 1`,
    [run.id],
  );
  if (flagged.rows.length) return false;
  const r = await db.query(
    `select checkpoint->'mcp'->>'find_utility' as n from runs where id = $1`,
    [run.id],
  );
  if (Number(r.rows[0]?.n ?? 0) > 0) return false;
  await db.query(
    `insert into audit_flags (business_id, run_id, kind, detail) values ($1, $2, 'no_search', $3)`,
    [run.business_id, run.id, `added ${scripts.join(', ')} without calling find_utility`],
  );
  return true;
}
