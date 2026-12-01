import type { Deps } from '../cli/deps.js';
import type { Config } from '../config/loader.js';
import { ACTION_TYPES, VISIBILITIES, type TiersConfig } from '../config/schemas.js';
import type { Queryable } from '../db/pool.js';
import { recordStep } from '../harness/records.js';
import { computeTier, type Tier } from '../harness/tier.js';
import { createPlatformTicket, setTicketStatus } from '../harness/tickets.js';
import { pnl } from '../ledger/pnl.js';
import type { LlmClient } from '../llmproxy/client.js';
import { insertNotification } from '../notifier/notify.js';
import { runPremortem } from '../review/reviewer.js';
import { registerCallSpec } from '../workflows/calls.js';
import { registerWorkflow } from '../workflows/index.js';
import {
  assumptions,
  demandWeeks,
  measuredLines,
  stoppedExperiments,
  weekBefore,
  type AssumptionRow,
} from './evidence.js';

// ---- Step 1: classify -------------------------------------------------------------------

export const CLASSIFY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'title',
    'impact',
    'cost_usd',
    'recurring',
    'reversible',
    'visibility',
    'action_types',
    'measure',
    'undo',
    'stop_rule',
    'ticket_type',
    'repo',
    'claims',
  ],
  properties: {
    title: { type: 'string', maxLength: 100 },
    impact: { type: 'string', maxLength: 300 },
    cost_usd: { type: 'number', minimum: 0 },
    recurring: { type: 'boolean' },
    reversible: { type: 'boolean' },
    visibility: { type: 'string', enum: [...VISIBILITIES] },
    action_types: { type: 'array', items: { type: 'string', enum: [...ACTION_TYPES] } },
    measure: { type: 'string', maxLength: 200 },
    undo: { type: 'string', maxLength: 200 },
    stop_rule: { type: 'string', maxLength: 200 },
    ticket_type: { type: 'string', enum: ['pull_request', 'none'] },
    repo: { type: ['string', 'null'] },
    claims: { type: 'array', maxItems: 5, items: { type: 'string' } },
  },
};

export interface Classification {
  title: string;
  impact: string;
  cost_usd: number;
  recurring: boolean;
  reversible: boolean;
  visibility: (typeof VISIBILITIES)[number];
  action_types: string[];
  measure: string;
  undo: string;
  stop_rule: string;
  ticket_type: 'pull_request' | 'none';
  repo: string | null;
  claims: string[];
}

/** repo must be a key in repos.yaml or null, and a pull_request needs one. */
export function classifyRules(c: Classification, repos: string[]): string[] {
  const r: string[] = [];
  if (c.repo !== null && !repos.includes(c.repo))
    r.push(`repo ${c.repo} is not in repos.yaml (${repos.join(', ')})`);
  if (c.ticket_type === 'pull_request' && c.repo === null)
    r.push('ticket_type pull_request needs a repo');
  return r;
}

export function classifyVars(config: Config, business: string, instruction: string) {
  return {
    instruction,
    action_types: ACTION_TYPES.join(', '),
    repos: Object.keys(config.repos(business)).join(', '),
  };
}

// ---- Step 2: tier -----------------------------------------------------------------------

export const usdToMusd = (usd: number) => Math.round(usd * 1_000_000);

/** The tier rule; a recurring cost adds recurring_cost to the action types first. */
export function proposalTier(
  tiers: TiersConfig,
  c: Pick<Classification, 'visibility' | 'action_types' | 'reversible' | 'cost_usd' | 'recurring'>,
): Tier {
  const acts = c.recurring ? [...c.action_types, 'recurring_cost'] : c.action_types;
  return computeTier(tiers, {
    actionTypes: acts,
    visibility: c.visibility,
    reversible: c.reversible,
    costMusd: usdToMusd(c.cost_usd),
  });
}

// ---- Step 5: evidence bundle ------------------------------------------------------------

export const STATUS_PREFIX: Record<AssumptionRow['status'], string> = {
  measured: '[MEASURED]',
  owner_belief: '[UNVERIFIED owner belief]',
  guess: '[GUESS]',
};

const words = (t: string) => new Set(t.toLowerCase().match(/[a-z0-9]+/g) ?? []);

/** |A ∩ B| / |A ∪ B| over lowercase word sets (owner instruction step 5). */
export function wordOverlap(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (!x.size && !y.size) return 0;
  let inter = 0;
  for (const w of x) if (y.has(w)) inter++;
  return inter / (x.size + y.size - inter);
}

/** Where the bundle's facts come from: the database, or a seed. */
export interface EvidenceSource {
  pnl(): Promise<unknown>;
  demand(): Promise<unknown>;
  budget(): Promise<unknown>;
  measured(): Promise<string[]>;
  stoppedExperiments(): Promise<unknown[]>;
  assumptions(): Promise<AssumptionRow[]>;
  /** Records a claim with no match as an owner_belief (a no-op for a seed). */
  addBelief(claim: string): Promise<void>;
}

export const BUNDLE_KEYS = [
  'pnl',
  'demand',
  'budget',
  'measured',
  'stopped_experiments',
  'claims',
] as const;
export type Bundle = Record<(typeof BUNDLE_KEYS)[number], unknown>;

export async function evidenceBundle(src: EvidenceSource, claims: string[]): Promise<Bundle> {
  const known = await src.assumptions();
  const shown: string[] = [];
  for (const claim of claims) {
    let best: AssumptionRow | null = null;
    let score = 0;
    for (const a of known) {
      const s = wordOverlap(claim, a.claim);
      if (s > score) {
        best = a;
        score = s;
      }
    }
    if (best && score >= 0.5) {
      const ev = best.status === 'measured' ? ` (evidence: ${best.evidence_ref})` : '';
      shown.push(`${STATUS_PREFIX[best.status]} ${best.claim}${ev}`);
    } else {
      await src.addBelief(claim);
      known.push({ id: '', claim, status: 'owner_belief', evidence_ref: null });
      shown.push(`${STATUS_PREFIX.owner_belief} ${claim}`);
    }
  }
  return {
    pnl: await src.pnl(),
    demand: await src.demand(),
    budget: await src.budget(),
    measured: await src.measured(),
    stopped_experiments: await src.stoppedExperiments(),
    claims: shown,
  };
}

function monthStart(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

/** The evidence source backed by the database. */
export function dbEvidence(
  deps: Pick<Deps, 'db' | 'clock' | 'config' | 'cp'>,
  business: { id: string; slug: string },
): EvidenceSource {
  const db = deps.db;
  return {
    pnl: () => pnl(deps as Deps, business.slug, weekBefore(deps.clock(), 1)),
    demand: () => demandWeeks(deps, business.id),
    async budget() {
      const since = monthStart(deps.clock());
      const b = (await db.query('select * from businesses where id = $1', [business.id])).rows[0];
      const one = async (sql: string, p: unknown[]) => Number((await db.query(sql, p)).rows[0].n);
      return {
        business_ceiling_musd: b.monthly_ceiling_musd,
        model_spend_month_musd: await one(
          'select coalesce(sum(cost_musd), 0) as n from llm_calls where business_id = $1 and created_at >= $2',
          [business.id, since],
        ),
        ad_budget_monthly_musd: b.ad_budget_monthly_musd,
        ad_spend_month_musd: await one(
          `select coalesce(sum(amount_musd), 0) as n from ledger_entries
            where business_id = $1 and category = 'ad_spend' and occurred_on >= $2`,
          [business.id, since.toISOString().slice(0, 10)],
        ),
        stop_budget_musd: b.stop_budget_musd,
        total_costs_musd: await one(
          `select coalesce(sum(amount_musd), 0) as n from ledger_entries
            where business_id = $1 and category <> 'revenue'`,
          [business.id],
        ),
      };
    },
    measured: () => measuredLines(db, business.id),
    stoppedExperiments: async () =>
      (await stoppedExperiments(deps, business.id)).map((e) => ({
        hypothesis: e.hypothesis,
        metric: e.metric,
        result: e.result,
        ended_at: e.ended_at,
      })),
    assumptions: () => assumptions(db, business.id),
    async addBelief(claim) {
      await db.query(
        `insert into assumptions (business_id, claim, status, updated_at) values ($1, $2, 'owner_belief', $3)`,
        [business.id, claim, deps.clock()],
      );
    },
  };
}

// ---- Step 6: pre-mortem -----------------------------------------------------------------

/** The pre-mortem input: the proposal fields only. Nothing in it says who proposed it. */
export function premortemText(
  c: Pick<Classification, 'title' | 'impact' | 'measure' | 'stop_rule' | 'cost_usd'>,
): string {
  const anon = (t: string) => t.replace(/\bowner'?s?\b/gi, 'the business');
  return [
    `Title: ${anon(c.title)}`,
    `Impact: ${anon(c.impact)}`,
    `Measure: ${anon(c.measure)}`,
    `Stop rule: ${anon(c.stop_rule)}`,
    `Cost: ${c.cost_usd} dollars`,
  ].join('\n');
}

export type Premortem = Awaited<ReturnType<typeof runPremortem>>;

// ---- Step 7: objection ------------------------------------------------------------------

export const OBJECT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['object', 'objection', 'evidence_refs', 'prediction', 'alternative'],
  properties: {
    object: { type: 'boolean' },
    objection: { type: 'string', maxLength: 600 },
    evidence_refs: { type: 'array', items: { type: 'string' } },
    prediction: { type: 'string', maxLength: 200 },
    alternative: { type: 'string', maxLength: 300 },
  },
};

export interface ObjectAnswer {
  object: boolean;
  objection: string;
  evidence_refs: string[];
  prediction: string;
  alternative: string;
}

/** Unknown evidence keys are dropped; an objection with none left is no objection. */
export function settleObjection(o: ObjectAnswer, bundle: Bundle): ObjectAnswer {
  const refs = o.evidence_refs.filter((r) => Object.prototype.hasOwnProperty.call(bundle, r));
  return { ...o, evidence_refs: refs, object: o.object && refs.length > 0 };
}

export function objectVars(c: Classification, bundle: Bundle, premortem: Premortem) {
  return {
    proposal: [
      premortemText(c),
      `Recurring: ${c.recurring ? 'yes' : 'no'}`,
      `Reversible: ${c.reversible ? 'yes' : 'no'}`,
      `Undo: ${c.undo}`,
      `Visibility: ${c.visibility}`,
      `Actions: ${c.action_types.join(', ') || 'none'}`,
    ].join('\n'),
    evidence: JSON.stringify(bundle, null, 2),
    premortem: premortem ? JSON.stringify(premortem, null, 2) : '(unavailable)',
  };
}

registerCallSpec('owner_instruction', 'classify', {
  prompt_file: 'classify_instruction.md',
  response_schema: CLASSIFY_SCHEMA,
});
registerCallSpec('owner_instruction', 'object', {
  prompt_file: 'objection.md',
  response_schema: OBJECT_SCHEMA,
});

// ---- Steps 3, 8, 9, 10 ------------------------------------------------------------------

/** The text after the front-matter block. */
export function instructionText(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  return lines
    .slice(end + 1)
    .join('\n')
    .trim();
}

/** Step 10: carry out an approved proposal, then close the instruction ticket. */
export async function carryOut(
  deps: Pick<Deps, 'db' | 'cp' | 'clock'>,
  business: string,
  instructionTicket: string,
  c: Classification,
): Promise<string | null> {
  let created: string | null = null;
  if (c.ticket_type === 'pull_request' && c.repo) {
    const t = await createPlatformTicket(deps.cp, {
      business,
      agent: 'engineer',
      type: 'pull_request',
      repo: c.repo,
      title: c.title,
      dod: c.measure,
    });
    created = t.id;
  } else {
    await deps.cp.addComment(
      instructionTicket,
      'chief',
      'No ticket type covers this instruction. Use the matching command or create a ticket.',
    );
  }
  await setTicketStatus(deps.db, deps.cp, deps.clock, instructionTicket, 'done');
  return created;
}

export const id8 = (id: string) => id.slice(0, 8);

export function objectionBody(proposalId: string, o: ObjectAnswer): string {
  const id = id8(proposalId);
  return [
    `OBJECTION ${id}`,
    o.objection,
    `Prediction: ${o.prediction}`,
    `Alternative: ${o.alternative}`,
    `Reply /proceed ${id} [your prediction], /change ${id} <new instruction> or /drop ${id}`,
  ].join('\n');
}

/** The classification stored in the newest run of an instruction ticket. */
export async function storedClassification(
  db: Queryable,
  ticketId: string,
): Promise<Classification> {
  const r = await db.query(
    `select checkpoint from runs where ticket_id = $1 and checkpoint ? 'calls'
      order by created_at desc limit 1`,
    [ticketId],
  );
  const c = r.rows[0]?.checkpoint?.calls?.['classify#1']?.parsed;
  if (!c) throw new Error(`no classification stored for ticket ${ticketId}`);
  return c as Classification;
}

/** The llm client and step recorder a premortem needs inside a run. */
function premortemDeps(deps: Pick<Deps, 'db' | 'config' | 'clock'>, llm: LlmClient) {
  return { db: deps.db, config: deps.config, clock: deps.clock, llm };
}

// owner_instruction.
registerWorkflow('owner_instruction', async (ctx) => {
  const { deps, business, ticket } = ctx.rc;
  const text = instructionText(ticket.body);
  const repos = Object.keys(deps.config.repos(business.slug));

  // 1. classify
  const r = await ctx.call({
    call: 'classify',
    prompt_file: 'classify_instruction.md',
    vars: classifyVars(deps.config, business.slug, text),
    response_schema: CLASSIFY_SCHEMA,
    validate: (p) => classifyRules(p as Classification, repos),
  });
  const c = r.parsed as Classification;
  // 2. tier
  const tier = proposalTier(deps.config.tiers(), c);
  // 3. the proposal
  const proposalId = await ctx.once('proposal', async () => {
    const days = deps.config.platform().proposal_expiry_days;
    const p = await deps.db.query(
      `insert into proposals (business_id, actor, ticket_id, title, impact, cost_musd, recurring,
         reversible, visibility, action_types, measure, undo, stop_rule, tier, from_owner, status,
         expires_at)
       values ($1, 'owner', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, true, 'open', $14)
       returning id`,
      [
        business.id,
        ticket.id,
        c.title,
        c.impact,
        usdToMusd(c.cost_usd),
        c.recurring,
        c.reversible,
        c.visibility,
        c.action_types,
        c.measure,
        c.undo,
        c.stop_rule,
        tier,
        new Date(deps.clock().getTime() + days * 86_400_000),
      ],
    );
    return p.rows[0].id as string;
  });

  // 4–7. evidence, pre-mortem and objection, for tier 1 and 2 only
  let objection: ObjectAnswer | null = null;
  if (tier > 0) {
    const bundle = await ctx.once('bundle', () =>
      evidenceBundle(dbEvidence(deps, business), c.claims),
    );
    const premortem = await ctx.once('premortem', async () => {
      const pm = await runPremortem(premortemDeps(deps, ctx.llm), business.slug, premortemText(c), {
        runId: ctx.rc.run.id,
        onCall: (res) =>
          recordStep(deps.db, deps.clock, ctx.rc.run.id, {
            tokensIn: res ? res.usage.in + res.usage.cached : 0,
            tokensOut: res ? res.usage.out + res.usage.reasoning : 0,
            costMusd: res?.cost_musd ?? 0,
          }),
      });
      if (pm) {
        const art = await ctx.artifact({
          kind: 'report',
          content: JSON.stringify(pm, null, 2),
          summary: `Pre-mortem: ${c.title}`,
        });
        await deps.db.query('update proposals set review_artifact_id = $2 where id = $1', [
          proposalId,
          art.id,
        ]);
      }
      return pm;
    });
    const o = await ctx.call({
      call: 'object',
      prompt_file: 'objection.md',
      vars: objectVars(c, bundle, premortem),
      response_schema: OBJECT_SCHEMA,
    });
    const settled = settleObjection(o.parsed as ObjectAnswer, bundle);
    if (settled.object) objection = settled;
  }

  // 8–9. the decision row, then approve and carry out, or wait for the owner
  await ctx.once('decision', async () => {
    await deps.db.query(
      `insert into owner_decisions (proposal_id, objection, evidence_refs, chief_prediction, alternative)
       values ($1, $2, $3::jsonb, $4, $5) on conflict (proposal_id) do nothing`,
      [
        proposalId,
        objection?.objection ?? null,
        JSON.stringify(objection?.evidence_refs ?? []),
        objection?.prediction ?? null,
        objection?.alternative ?? null,
      ],
    );
    return true;
  });
  if (objection) {
    await ctx.once('notify', () =>
      insertNotification(deps.db, {
        businessId: business.id,
        kind: 'objection',
        body: objectionBody(proposalId, objection),
        dedupeKey: `objection:${proposalId}`,
      }),
    );
    return { ticketStatus: 'awaiting_owner', summary: `objected to ${id8(proposalId)}` };
  }
  await ctx.once('approve', async () => {
    await deps.db.query(`update proposals set status = 'approved', decided_at = $2 where id = $1`, [
      proposalId,
      deps.clock(),
    ]);
    await carryOut(deps, business.slug, ticket.id, c);
    await insertNotification(deps.db, {
      businessId: business.id,
      kind: 'proposal',
      body: `OK ${id8(proposalId)}: ${c.title} (tier ${tier})`,
      dedupeKey: `ok:${proposalId}`,
    });
    return true;
  });
  return { ticketStatus: 'done', summary: `approved ${id8(proposalId)} (tier ${tier})` };
});
