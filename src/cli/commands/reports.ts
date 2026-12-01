import { getBusiness, resolveId } from '../../db/entities.js';
import { PlatformError } from '../../errors.js';
import { llmClient, type LlmClient } from '../../llmproxy/client.js';
import type { Deps } from '../deps.js';

/** countersign report cost --ticket <ticket_id>. */
export async function costByTicket(deps: Deps, idOrPrefix: string) {
  const id = await resolveId(deps.db, 'ticket_meta', 'ticket_id', idOrPrefix).catch(async (e) => {
    // A ticket with runs but no ticket_meta row is still reportable.
    const r = await deps.db.query('select ticket_id from runs where ticket_id = $1 limit 1', [
      idOrPrefix,
    ]);
    if (r.rows[0]) return r.rows[0].ticket_id as string;
    throw e;
  });
  const byModel = await deps.db.query<{
    model: string;
    purpose: string;
    calls: number;
    cost_musd: number;
  }>(
    `select c.model, c.purpose, count(*)::int as calls, coalesce(sum(c.cost_musd), 0)::bigint as cost_musd
     from llm_calls c join runs r on r.id = c.run_id
     where r.ticket_id = $1 group by c.model, c.purpose order by c.model collate "C", c.purpose collate "C"`,
    [id],
  );
  const seats = await deps.db.query(
    `select s.seat, s.effort, s.tokens_in, s.tokens_out, s.wall_seconds
     from seat_usage s join runs r on r.id = s.run_id where r.ticket_id = $1 order by s.created_at`,
    [id],
  );
  return {
    ticket_id: id,
    model_cost_musd: byModel.rows.reduce((a, r) => a + Number(r.cost_musd), 0),
    by_model: byModel.rows.map((r) => ({ ...r, cost_musd: Number(r.cost_musd) })),
    seat_runs: seats.rows,
  };
}

/** countersign report cost --business <b> --month <YYYY-MM>. */
export async function costByMonth(deps: Deps, business: string, month: string) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (!m) throw new PlatformError('bad_month', 'month must look like 2026-12');
  const b = await getBusiness(deps.db, business);
  const from = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1));
  const to = new Date(Date.UTC(Number(m[1]), Number(m[2]), 1));
  const by = async (col: 'actor' | 'purpose') =>
    (
      await deps.db.query<{ key: string; cost_musd: number }>(
        `select ${col} as key, coalesce(sum(cost_musd), 0)::bigint as cost_musd from llm_calls
         where business_id = $1 and created_at >= $2 and created_at < $3 group by ${col} order by ${col} collate "C"`,
        [b.id, from, to],
      )
    ).rows.map((r) => ({ key: r.key, cost_musd: Number(r.cost_musd) }));
  const agents = await by('actor');
  const purposes = await by('purpose');
  return {
    business: b.slug,
    month,
    by_agent: agents.map((r) => ({ agent: r.key, cost_musd: r.cost_musd })),
    by_purpose: purposes.map((r) => ({ purpose: r.key, cost_musd: r.cost_musd })),
    total_musd: agents.reduce((a, r) => a + r.cost_musd, 0),
  };
}

/** countersign llm ping --business <b> --model <id>: one tiny call through the proxy. */
export async function llmPing(deps: Deps & { llm?: LlmClient }, business: string, model: string) {
  const llm = deps.llm ?? llmClient();
  const r = await llm({
    business,
    actor: 'system',
    purpose: 'bakeoff',
    model,
    effort: 'none',
    data_class: 'none',
    messages: [{ role: 'user', content: 'Reply with the word ok' }],
    max_output_tokens: 20,
    session_id: `ping:${model}`,
  });
  return {
    model,
    response: r.content,
    cost_musd: r.cost_musd,
    provider: r.provider,
    usage: r.usage,
  };
}
