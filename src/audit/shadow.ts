import { createHash } from 'node:crypto';
import { callHooks, checkReasons, type CallHooks } from '../harness/escalation.js';
import { render } from '../harness/template.js';
import { log } from '../log.js';
import { addEvalTask } from './evals.js';

/** The shadow hash rule: the first 8 hex characters of SHA-256(ticket ID) mod 100. */
export function ticketBucket(ticketId: string): number {
  return parseInt(createHash('sha256').update(ticketId).digest('hex').slice(0, 8), 16) % 100;
}

/** Shadow: runs the challenger after the incumbent returns; its output is never used. */
export const shadowAfter: NonNullable<CallHooks['after']> = async (rc, input, result) => {
  const cfg = rc.deps.config.audit().shadow;
  if (!cfg || cfg.ticket_type !== rc.meta.ticket_type || cfg.call !== input.call) return;
  if (ticketBucket(rc.ticket.id) >= cfg.share_percent) return;
  try {
    const def = rc.type.calls?.[input.call];
    const llm = rc.deps.llm;
    if (!def || !llm) return;
    const prompt = render(rc.deps.config.prompt(input.prompt_file), input.vars);
    const r = await llm({
      business: rc.business.slug,
      actor: rc.agent.slug,
      purpose: 'shadow',
      ticket_type: rc.meta.ticket_type,
      run_id: rc.run.id,
      model: cfg.challenger.model,
      effort: cfg.challenger.effort,
      data_class: rc.type.data_class,
      messages: [{ role: 'user', content: prompt }],
      response_schema: input.response_schema,
      max_output_tokens: def.max_output_tokens,
      session_id: `shadow:${rc.run.id}`,
    });
    const parsed = input.response_schema ? r.parsed : r.content;
    let challengerPass = parsed !== null && parsed !== undefined;
    if (challengerPass && input.checked) {
      const c = input.checked(parsed);
      challengerPass = (await checkReasons(rc, c.text, c.extra ?? {})).length === 0;
    }
    if (challengerPass && input.validate) challengerPass = input.validate(parsed).length === 0;
    const inc = await rc.deps.db.query(
      `select coalesce(cost_musd, 0) as c from llm_calls
        where run_id = $1 and purpose = 'work' and model = $2 order by created_at desc limit 1`,
      [rc.run.id, result.model],
    );
    // The incumbent passed: ctx.call returns only an answer that parsed and passed every check.
    await rc.deps.db.query(
      `insert into shadow_results (ticket_type, ticket_id, incumbent_model, challenger_model, incumbent_pass,
         challenger_pass, incumbent_cost_musd, challenger_cost_musd)
       values ($1, $2, $3, $4, true, $5, $6, $7)`,
      [
        rc.meta.ticket_type,
        rc.ticket.id,
        result.model,
        cfg.challenger.model,
        challengerPass,
        Number(inc.rows[0]?.c ?? 0),
        r.cost_musd,
      ],
    );
    if (!challengerPass)
      await addEvalTask(rc.deps.db, {
        business_id: rc.business.id,
        ticket_type: rc.meta.ticket_type,
        input: { call: input.call, vars: input.vars },
        expected: null,
        source: 'shadow',
      });
  } catch (e) {
    // A shadow call never affects the run (the cap may refuse it).
    log.warn({ err: (e as Error).message }, 'shadow call skipped');
  }
};

const previous = callHooks.after;
callHooks.after = async (rc, input, result, ctx) => {
  if (previous) await previous(rc, input, result, ctx);
  await shadowAfter(rc, input, result, ctx);
};
