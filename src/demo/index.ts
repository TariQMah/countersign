import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { parse, stringify } from 'yaml';
import { businessCreate } from '../cli/commands/core.js';
import { ceilingSet } from '../cli/commands/ceilings.js';
import { Config, DEFAULT_CONFIG_DIR } from '../config/loader.js';
import { BuiltinControlPlane } from '../controlplane/builtin.js';
import type { Clock } from '../db/clock.js';
import { migrate } from '../db/migrate.js';
import { createPool, type Db } from '../db/pool.js';
import { buildFrontMatter } from '../harness/frontmatter.js';
import { runOnce, type RunDeps } from '../harness/run.js';
import { llmClient } from '../llmproxy/client.js';
import { buildLlmProxy } from '../llmproxy/service.js';
import { handleCommand } from '../notifier/commands.js';
import { publish } from '../publisher/publish.js';
import { decideApproval } from '../publisher/service.js';
import type { PublisherDeps } from '../publisher/types.js';
import { readArtifact, saveArtifact, type ArtifactRow } from '../review/artifacts.js';
import { runL0 } from '../review/l0.js';
import { runL1, runL3, type ReviewTarget } from '../review/reviewer.js';
import { insertReview } from '../review/reviews.js';
import { runJob } from '../scheduler/runner.js';
import { FakeGitHost } from '../testing/fake-githost.js';
import { FakeLlm } from '../testing/fake-llm.js';
import { log } from '../log.js';
import { runChecks } from '../review/checks/index.js';
import { businessForChecks } from '../harness/escalation.js';
import { c, Narrator, usd } from './ui.js';

export interface DemoOptions {
  /** Server to create the throwaway demo database on. */
  databaseUrl: string;
  /** Keep the demo database afterwards (its URL is printed) instead of dropping it. */
  keep?: boolean;
  write?: (s: string) => void;
}

const BUSINESS = 'demo';
const THREAD_URL =
  'https://www.reddit.com/r/SaaS/comments/1h2k9x/how_do_you_price_with_three_customers/';
const THREAD_TEXT =
  'We have three paying customers for our scheduling tool and no idea how to price it. ' +
  'Right now everyone pays $19/month because that is what we picked on day one. ' +
  'How do you work out what to charge when you have so little data?';

const LINK_DRAFT =
  'Pricing is hard! We built a tool that solves exactly this, check it out at ' +
  'https://example.com/pricing and you will never have to guess again. It is the best way to ' +
  'price any SaaS product and our users love it. Seriously, give it a try today.';
const VAGUE_DRAFT =
  'Pricing is always tricky and there are many different approaches you could take. ' +
  'It really depends on your market, your customers and your goals. You should experiment ' +
  'with a few options, talk to people, and see what works best for you over time. Good luck!';
const GOOD_DRAFT =
  'With three customers you have more data than you think. Ask each one what the tool saves ' +
  'them in hours per month, and what they would do if it disappeared tomorrow. Price on that ' +
  'value, not on your costs. Then quote the next five prospects two different prices and see ' +
  'which closes. Write down every objection: they tell you more than the yes answers do.';

const L3_FAILURE_MODES = [
  { what: 'README wording drifts from the CLI help', likelihood: 'low' },
  { what: 'Merge conflicts with an open docs PR', likelihood: 'low' },
  { what: 'Broken relative link after a later rename', likelihood: 'medium' },
];

interface Ctx {
  db: Db;
  deps: RunDeps;
  pub: PublisherDeps & { githost: FakeGitHost };
  fake: FakeLlm;
  say: Narrator;
  setNow(iso: string): void;
}

/**
 * countersign demo: runs the real workflows, review ladder, publisher and cost ledger against a
 * throwaway Postgres database. Only the model provider and GitHub are simulated, so it needs no
 * API keys and makes no outside calls.
 */
export async function runDemo(o: DemoOptions): Promise<{ database: string; kept: boolean }> {
  const say = new Narrator(o.write);
  const dbName = 'countersign_demo_' + randomBytes(4).toString('hex');
  const admin = new pg.Client({ connectionString: o.databaseUrl });
  await admin.connect();
  await admin.query(`create database ${dbName}`);
  await admin.end();
  const url = new URL(o.databaseUrl);
  url.pathname = '/' + dbName;
  const dbUrl = url.toString();

  const configDir = mkdtempSync(join(tmpdir(), 'countersign-demo-config-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'countersign-demo-data-'));
  cpSync(DEFAULT_CONFIG_DIR, configDir, { recursive: true });
  const bizFile = join(configDir, 'businesses', BUSINESS, 'business.yaml');
  const biz = parse(readFileSync(bizFile, 'utf8'));
  biz.product_one_liner = 'A scheduling tool for small clinics';
  writeFileSync(bizFile, stringify(biz));

  // Demo time starts at 08:00 on a fixed date and runs at wall-clock speed, so records keep their order.
  let epoch = Date.parse('2026-12-01T08:00:00Z');
  let started = Date.now();
  const clock: Clock = () => new Date(epoch + (Date.now() - started));
  const quiet = log.level;
  log.level = 'warn';
  const db = createPool(dbUrl);
  const fake = await new FakeLlm().start();
  const proxy = buildLlmProxy({
    db,
    config: new Config(configDir),
    clock,
    apiKey: 'demo',
    upstreamUrl: fake.url,
  });
  try {
    await migrate(dbUrl);
    await proxy.listen({ host: '127.0.0.1', port: 0 });
    const config = new Config(configDir);
    const cp = new BuiltinControlPlane(db);
    const githost = new FakeGitHost();
    const base = { db, cp, config, clock };
    const pub: PublisherDeps & { githost: FakeGitHost } = { ...base, githost, dataDir };
    const deps: RunDeps = {
      ...base,
      githost,
      dataDir,
      llm: llmClient(`http://127.0.0.1:${(proxy.server.address() as AddressInfo).port}`),
      publisher: {
        publish: (r) => publish(pub, r),
        decide: (id, d) => decideApproval(pub, id, d),
        post: async () => {
          throw new Error('not used in the demo');
        },
      },
    };
    const ctx: Ctx = {
      db,
      deps,
      pub,
      fake,
      say,
      setNow: (iso) => {
        epoch = Date.parse(iso);
        started = Date.now();
      },
    };

    intro(say);
    await businessCreate(deps, BUSINESS);
    await ceilingSet(deps, { business: BUSINESS, usd: 50 });
    for (const team of ['core', 'build', 'market'])
      await ceilingSet(deps, { business: BUSINESS, team, usd: 20 });
    for (const agent of ['chief', 'engineer', 'growth'])
      await ceilingSet(deps, { business: BUSINESS, agent, usd: 10 });

    await chapterReddit(ctx);
    await chapterGate(ctx);
    await chapterCost(ctx);
    outro(say, o.keep ? dbUrl : null);
  } finally {
    log.level = quiet;
    await proxy.close();
    await fake.stop();
    await db.end();
    rmSync(configDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
    if (!o.keep) {
      const a = new pg.Client({ connectionString: o.databaseUrl });
      await a.connect();
      await a.query(`drop database if exists ${dbName} with (force)`);
      await a.end();
    }
  }
  return { database: dbName, kept: Boolean(o.keep) };
}

function intro(say: Narrator): void {
  say.line();
  say.line(c.bold('Countersign demo'));
  say.line(
    c.dim(
      '   Real workflows, review ladder, publish gate and cost ledger on a throwaway database.\n' +
        '   The model provider and GitHub are simulated: no API keys, no outside calls.',
    ),
  );
  say.line(c.dim('   Business "demo": monthly model ceiling $50, each team $20, each agent $10.'));
}

function outro(say: Narrator, keptUrl: string | null): void {
  say.line();
  say.line(c.bold('That is the loop.'));
  say.note(
    'Agents do the work on the cheapest model that passes, every output is reviewed, and the ' +
      'only process holding the keys to merge, send, publish or spend refuses anything without ' +
      'its review records. Point it at real models with OPENROUTER_API_KEY and follow the ' +
      'quickstart in the README.',
  );
  if (keptUrl) {
    say.line();
    say.note(`The demo database was kept: ${keptUrl}`);
  }
  say.line();
}

/** The model calls of a run, in order. */
async function callsOf(db: Db, ticketId: string) {
  return (
    await db.query(
      `select c.purpose, c.model, c.effort, c.ok, c.error_code, c.cost_musd
       from llm_calls c join runs r on r.id = c.run_id
       where r.ticket_id = $1 order by c.created_at, c.id`,
      [ticketId],
    )
  ).rows as {
    purpose: string;
    model: string;
    effort: string;
    ok: boolean;
    error_code: string | null;
    cost_musd: number;
  }[];
}

async function reviewsOf(db: Db, artifactIds: string[]) {
  return (
    await db.query(
      `select level, reviewer, verdict, reasons from reviews
       where artifact_id = any($1) order by created_at, id`,
      [artifactIds],
    )
  ).rows as { level: string; reviewer: string; verdict: string; reasons: string[] }[];
}

const verdict = (v: string) => (v === 'pass' ? c.green('pass') : c.red(v));

async function chapterReddit(x: Ctx): Promise<void> {
  const { say, deps, db, fake } = x;
  say.chapter(
    1,
    'An agent drafts a Reddit reply. A person posts it.',
    'The Growth agent scores threads you pick and drafts helpful replies. It never posts: ' +
      'Reddit is a human-posts channel, so every draft ends in your hands.',
  );

  say.step('You paste a thread you found (Telegram: /thread demo <url> + text)');
  const added = await handleCommand(deps, `/thread ${BUSINESS} ${THREAD_URL}\n${THREAD_TEXT}`);
  say.ok(added);

  say.step('The scheduler turns pasted threads into a scan ticket for Growth');
  await runJob(deps, 'reddit:scan');
  const scanTicket = (await deps.cp.listAssignedTickets(BUSINESS, 'growth'))[0];
  say.ok(`ticket ${scanTicket.id.slice(0, 8)} "${scanTicket.title}"`);

  // The cheapest model answers with something that is not JSON; the call moves up one step.
  fake.enqueue(
    { purpose: 'work', ticket_type: 'reddit_scan', content: 'Fit: high!', usage: u(900, 12) },
    {
      purpose: 'work',
      ticket_type: 'reddit_scan',
      content: {
        fit: 5,
        pain_category: 'pricing',
        pain_phrases: ['no idea how to price', 'everyone pays $19'],
      },
      usage: u(900, 60),
    },
  );
  say.step('Growth scores the thread, starting on the cheapest model in its escalation list');
  await runOnce(deps, { business: BUSINESS, agent: 'growth' });
  const scan = await callsOf(db, scanTicket.id);
  say.table(
    scan.map((r, i) => [
      `${r.model}@${r.effort}`,
      usd(r.cost_musd),
      i < scan.length - 1 ? c.red('rejected: not valid JSON for the schema') : c.green('accepted'),
    ]),
    ['model', 'cost', 'outcome'],
  );
  say.note(
    'The first answer did not match the response schema, so the harness retried one step up ' +
      'the list. Both calls are in the ledger; you pay for what was used, nothing more.',
  );

  const draftTicket = (await deps.cp.listAssignedTickets(BUSINESS, 'growth'))[0];
  say.step(`Fit 5/5, so the scan opened a draft ticket ${draftTicket.id.slice(0, 8)}`);

  fake.enqueue(
    {
      purpose: 'work',
      ticket_type: 'reddit_draft',
      content: draftOf(LINK_DRAFT, true),
      usage: u(2400, 120),
    },
    {
      purpose: 'work',
      ticket_type: 'reddit_draft',
      content: draftOf(VAGUE_DRAFT),
      usage: u(2400, 110),
    },
    {
      purpose: 'l1',
      content: {
        verdict: 'fail',
        reasons: ['Generic advice that does not answer how to price with three customers'],
        confidence: 'high',
      },
      usage: u(1500, 60),
    },
    {
      purpose: 'work',
      ticket_type: 'reddit_draft',
      content: draftOf(GOOD_DRAFT),
      usage: u(2600, 140),
    },
    {
      purpose: 'l1',
      content: { verdict: 'pass', reasons: [], confidence: 'high' },
      usage: u(1500, 30),
    },
  );
  say.step('Growth drafts a reply; every draft goes through L0 checks and an L1 review');
  await runOnce(deps, { business: BUSINESS, agent: 'growth' });
  const artifacts = (
    await db.query(`select id from artifacts where ticket_id = $1 order by created_at, id`, [
      draftTicket.id,
    ])
  ).rows.map((r) => r.id as string);
  const calls = (await callsOf(db, draftTicket.id)).filter((r) => r.purpose === 'work');
  const reviews = await reviewsOf(db, artifacts);
  const l1 = reviews.filter((r) => r.level === 'L1');
  const type = deps.config.agentModels(BUSINESS, 'growth').reddit_draft;
  const sub = deps.config.reddit(BUSINESS).subreddits.SaaS;
  const outcomes: string[] = [];
  for (const [i, text] of [LINK_DRAFT, VAGUE_DRAFT, GOOD_DRAFT].entries()) {
    const failed = (
      await runChecks(type.checks, {
        text,
        extra: { subreddit: sub, mentions_product: i === 0 },
        params: type.check_params,
        business: businessForChecks(deps.config, BUSINESS),
      })
    ).flatMap((r) => (r.result.pass ? [] : [`${r.name}: ${r.result.reasons[0]}`]));
    if (failed.length) outcomes.push(c.red(`L0 ${failed[0]}`));
    else {
      const review = l1.shift();
      outcomes.push(
        review?.verdict === 'pass'
          ? c.green(`L0 pass, L1 pass (${review.reviewer})`)
          : c.red(`L0 pass, L1 fail (${review?.reviewer}): ${review?.reasons[0] ?? ''}`),
      );
    }
  }
  say.table(
    calls.map((r, i) => [`draft ${i + 1}`, `${r.model}@${r.effort}`, outcomes[i] ?? '']),
    ['', 'written by', 'outcome'],
  );
  say.note(
    'Draft 1 linked to the product in a subreddit that bans links, so a deterministic L0 check ' +
      'rejected it before any reviewer saw it, and the call moved one step up. Draft 2 was clean ' +
      'but vague, and a reviewer from a different vendor than the writer failed it. Draft 3, ' +
      "written one step up again with the reviewer's reasons as feedback, passed both.",
  );

  x.setNow('2026-12-01T09:00:00Z');
  say.step('At 09:00 your daily digest arrives');
  await runJob(deps, 'reddit:digest');
  const notes = (
    await db.query("select body from notifications where kind = 'digest' order by created_at, id")
  ).rows.map((r) => r.body as string);
  for (const n of notes) say.message(n);
  const draftId = notes[1]?.slice(0, 8) ?? '';

  say.step(`You post it yourself and reply /posted ${draftId}`);
  say.ok(await handleCommand(deps, `/posted ${draftId}`));
  const actions = (await db.query('select count(*)::int as n from publish_actions')).rows[0].n;
  say.note(
    `Your decision is stored as an L4 (human) review, and the ticket is done. publish_actions ` +
      `rows: ${actions}. The agent never had a way to post.`,
  );
}

async function chapterGate(x: Ctx): Promise<void> {
  const { say, db, pub, fake, deps } = x;
  say.chapter(
    2,
    'The publish gate: no review records, no merge.',
    'Agents can open pull requests, but they cannot merge them. Merging, sending email, ' +
      'deploying and spending all go through one process, the publisher, which holds those ' +
      'credentials and checks the review records first.',
  );

  const pr1 = await prTicket(x, 'Add a quickstart to the README', 'docs: add quickstart');
  const diff1 = await diffArtifact(
    x,
    pr1.ticketId,
    'README.md',
    '+## Quickstart\n+Run `countersign demo`.\n',
  );
  say.step(
    `Engineer opened PR #${pr1.pr.number} for ticket ${pr1.ticketId.slice(0, 8)} and asks to merge`,
  );
  let r = await publish(pub, mergeReq(pr1.ticketId, diff1, pr1.pr, 'try1'));
  say.no(`refused: ${r.reason}`);
  say.note('The diff has no review records yet, so the publisher will not touch GitHub.');

  say.step('The review ladder runs');
  await l0ForDiff(x, diff1);
  fake.enqueue(
    {
      purpose: 'l1',
      content: { verdict: 'pass', reasons: [], confidence: 'high' },
      usage: u(3000, 40),
    },
    {
      purpose: 'l3',
      content: { verdict: 'pass', reasons: [], failure_modes: L3_FAILURE_MODES },
      usage: u(4200, 180),
    },
  );
  const target = await reviewTarget(x, diff1, pr1.ticketId);
  const rd = { db, config: deps.config, clock: deps.clock, llm: deps.llm!, dataDir: deps.dataDir };
  await runL1(rd, target);
  await runL3(rd, target);
  say.table(
    (await reviewsOf(db, [diff1.id])).map((v) => [v.level, v.reviewer, verdict(v.verdict)]),
    ['level', 'reviewer', 'verdict'],
  );
  say.note(
    'L0: tests, lint, protected paths, secrets and personal data. L1 and L3: model reviewers ' +
      'from vendors other than the one that wrote the code (the author here is a Codex seat).',
  );

  r = await publish(pub, mergeReq(pr1.ticketId, diff1, pr1.pr, 'try2'));
  say.step('The merge request again');
  say.ok(`${r.status}: PR #${pr1.pr.number} merged, commit status set`);
  const st = pub.githost.statuses.at(-1);
  if (st) say.note(`GitHub commit status "${st.context}": ${st.state} (${st.description}).`);

  const pr2 = await prTicket(x, 'Add an index for appointment search', 'db: add index', [
    'db/migrations/0042_appointments_index.sql',
  ]);
  const diff2 = await diffArtifact(
    x,
    pr2.ticketId,
    'db/migrations/0042_appointments_index.sql',
    '+create index appointments_by_day on appointments (clinic_id, starts_at);\n',
  );
  await l0ForDiff(x, diff2);
  fake.enqueue(
    {
      purpose: 'l1',
      content: { verdict: 'pass', reasons: [], confidence: 'high' },
      usage: u(3000, 40),
    },
    {
      purpose: 'l3',
      content: { verdict: 'pass', reasons: [], failure_modes: L3_FAILURE_MODES },
      usage: u(4200, 180),
    },
  );
  const t2 = await reviewTarget(x, diff2, pr2.ticketId);
  await runL1(rd, t2);
  await runL3(rd, t2);
  say.step(`PR #${pr2.pr.number} changes a database migration. Every review passed.`);
  r = await publish(pub, mergeReq(pr2.ticketId, diff2, pr2.pr, 'try1'));
  say.hold(`${r.status}: a migration is tier 2 (hard to undo), so it waits for you`);
  const approval = (
    await db.query('select id, summary from approvals where status = $1', ['pending'])
  ).rows[0];
  say.message(
    `Approval ${String(approval.id).slice(0, 8)}: ${approval.summary}\n/approve ${String(approval.id).slice(0, 8)}  or  /deny ${String(approval.id).slice(0, 8)}`,
  );
  say.step(`You reply /approve ${String(approval.id).slice(0, 8)}`);
  const d = await decideApproval(pub, approval.id, 'approved');
  say.ok(`${d.decision}: PR #${pr2.pr.number} merged, an L4 review records that you approved it`);
}

async function chapterCost(x: Ctx): Promise<void> {
  const { say, db } = x;
  say.chapter(
    3,
    'Every call is metered and capped.',
    'Agents never see a provider key. Every model call goes through the proxy, which checks ' +
      'the business, team and agent ceilings before the call and records its cost after.',
  );
  const byPurpose = (
    await db.query(
      `select purpose, count(*)::int as calls, sum(cost_musd)::bigint as musd
       from llm_calls group by purpose order by purpose`,
    )
  ).rows;
  say.table(
    byPurpose.map((r) => [r.purpose, String(r.calls), usd(Number(r.musd))]),
    ['purpose', 'calls', 'cost'],
  );
  const total = byPurpose.reduce((s, r) => s + Number(r.musd), 0);
  say.ok(`total model spend for this demo: ${usd(total)} of the $50 monthly ceiling`);

  say.step('You lower the Growth agent ceiling to $0.001 for the rest of the month');
  await ceilingSet(x.deps, { business: BUSINESS, agent: 'growth', usd: 0.001 });
  const refused = await x.deps.llm!({
    business: BUSINESS,
    actor: 'growth',
    purpose: 'work',
    ticket_type: 'reddit_scan',
    model: 'gpt-6-luna',
    effort: 'none',
    data_class: 'reddit',
    messages: [{ role: 'user', content: 'Score this thread.' }],
    max_output_tokens: 300,
    session_id: 'demo-ceiling',
  }).then(
    () => 'answered',
    (e: Error & { code?: string }) => e.code ?? e.message,
  );
  const paused = (
    await db.query(
      `select a.paused from agents a join businesses b on b.id = a.business_id
       where b.slug = $1 and a.slug = 'growth'`,
      [BUSINESS],
    )
  ).rows[0].paused;
  say.no(`the next Growth call is refused before it reaches a provider: ${refused}`);
  say.note(
    `${paused ? 'Growth is now paused' : 'Growth would pause'} and you are notified. Nothing else ` +
      'stops: the other agents keep working inside their own ceilings, and `countersign resume` ' +
      'puts Growth back to work once you raise its ceiling.',
  );
  const ceilingNote = (
    await db.query("select body from notifications where kind = 'ceiling' order by created_at desc")
  ).rows[0]?.body;
  if (ceilingNote) say.message(ceilingNote);
  say.note(
    'Coding seats on a subscription (Codex, Claude Code) are recorded in the same ledger from ' +
      'their usage logs.',
  );
}

const u = (prompt: number, completion: number) => ({ prompt, completion });

const draftOf = (text: string, link = false) => ({
  reply_text: text,
  mentions_product: link,
  rule_summary: 'No links and no product mention in r/SaaS.',
});

async function prTicket(x: Ctx, title: string, prTitle: string, files = ['README.md']) {
  const t = await x.deps.cp.createTicket({
    businessSlug: BUSINESS,
    agent: 'engineer',
    title,
    body: buildFrontMatter({ type: 'pull_request', repo: 'product', dod: title }),
  });
  const ids = (
    await x.db.query(
      `select b.id as b, a.id as a from businesses b join agents a on a.business_id = b.id
       where b.slug = $1 and a.slug = 'engineer'`,
      [BUSINESS],
    )
  ).rows[0];
  await x.db.query(
    `insert into ticket_meta (ticket_id, business_id, agent_id, ticket_type, tier, repo, goal_ref, definition_of_done, status)
     values ($1, $2, $3, 'pull_request', 1, 'product', 'business', $4, 'in_review')`,
    [t.id, ids.b, ids.a, title],
  );
  // The harness records what the agent has read; a comment after that would block the merge.
  await x.db.query(
    `insert into message_reads (ticket_id, actor, last_read_message_id, read_at) values ($1, 'engineer', '', now())`,
    [t.id],
  );
  const opened = await x.pub.githost.openPullRequest({
    repo: 'OWNER/product',
    head: `t/${t.id.slice(0, 8)}`,
    base: 'main',
    title: prTitle,
    body: title,
  });
  const pr = x.pub.githost.prs[opened.number - 1];
  pr.files = files;
  return { ticketId: t.id, pr };
}

async function diffArtifact(x: Ctx, ticketId: string, file: string, lines: string) {
  const business = (await x.db.query('select id, slug from businesses where slug = $1', [BUSINESS]))
    .rows[0];
  return saveArtifact(x.db, x.deps.dataDir, {
    business,
    ticket_id: ticketId,
    kind: 'diff',
    content: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n${lines}`,
    summary: `${file}: 1 file changed`,
    author_model: 'seat:codex',
    author_vendor: 'openai',
  });
}

/**
 * L0 for a diff. The text checks run for real; tests and lint need a checkout of your repository,
 * so the demo records them as passed (in production the harness runs your test and lint commands).
 */
async function l0ForDiff(x: Ctx, a: ArtifactRow) {
  const type = x.deps.config.agentModels(BUSINESS, 'engineer').pull_request;
  await runL0(x.db, {
    artifact: a,
    type: { ...type, checks: type.checks.filter((k) => k !== 'tests' && k !== 'lint') },
    checked: { text: readArtifact(x.deps.dataDir, a).content },
    business: { slug: BUSINESS, name: BUSINESS, allowedDomains: [], bannedClaims: [] },
  });
  for (const k of ['tests', 'lint'])
    await insertReview(x.db, {
      artifact: a,
      level: 'L0',
      reviewer: `l0:${k}`,
      verdict: 'pass',
      reasons: [],
    });
}

async function reviewTarget(x: Ctx, a: ArtifactRow, ticketId: string): Promise<ReviewTarget> {
  const business = (await x.db.query('select id, slug from businesses where slug = $1', [BUSINESS]))
    .rows[0];
  return {
    business,
    artifact: a,
    ticketType: 'pull_request',
    agent: 'engineer',
    dataClass: 'none',
    dod: ticketId,
  };
}

const mergeReq = (
  ticketId: string,
  a: ArtifactRow,
  pr: { number: number; headSha: string },
  attempt: string,
) => ({
  idempotency_key: `merge:${ticketId}:${a.sha256}:${attempt}`,
  business: BUSINESS,
  actor: 'engineer',
  ticket_id: ticketId,
  action_type: 'merge' as const,
  artifact_id: a.id,
  reversible: true,
  payload: { repo: 'product', pr_number: pr.number, head_sha: pr.headSha },
});
