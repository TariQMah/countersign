import type { Deps } from '../cli/deps.js';
import { resolveId } from '../db/entities.js';
import { withTx } from '../db/pool.js';
import { PlatformError } from '../errors.js';
import { createPlatformTicket, setTicketStatus } from '../harness/tickets.js';
import { carryOut, id8, storedClassification } from './instruction.js';

/** countersign do / Telegram /do: an owner_instruction ticket for chief. */
export async function doInstruction(deps: Deps, business: string, text: string) {
  const t = text.trim();
  if (!t) throw new PlatformError('bad_args', 'the instruction text is empty');
  const firstLine = t.split('\n')[0];
  const ticket = await createPlatformTicket(deps.cp, {
    business,
    agent: 'chief',
    type: 'owner_instruction',
    title: `Owner instruction: ${firstLine.length > 70 ? `${firstLine.slice(0, 69)}…` : firstLine}`,
    dod: 'The instruction is classified, challenged once if the evidence is against it, and carried out',
    text: t,
  });
  return { ticket_id: ticket.id };
}

interface Pending {
  proposal_id: string;
  business_id: string;
  slug: string;
  ticket_id: string;
  title: string;
}

/** A proposal from the owner with an objection that the owner has not answered yet. */
async function pending(deps: Deps, idOrPrefix: string): Promise<Pending> {
  const id = await resolveId(deps.db, 'proposals', 'id', idOrPrefix);
  const r = await deps.db.query(
    `select p.id as proposal_id, p.business_id, b.slug, p.ticket_id, p.title, p.status,
            d.objection, d.owner_choice
       from proposals p join businesses b on b.id = p.business_id
       left join owner_decisions d on d.proposal_id = p.id
      where p.id = $1`,
    [id],
  );
  const row = r.rows[0];
  if (!row.objection || row.owner_choice || row.status !== 'open')
    throw new PlatformError('not_pending', `proposal ${id8(id)} is not waiting for your reply`);
  return row;
}

async function choose(
  deps: Deps,
  p: Pending,
  choice: 'proceed' | 'change' | 'drop',
  prediction: string | null,
) {
  await withTx(deps.db, async (tx) => {
    const u = await tx.query(
      `update owner_decisions set owner_choice = $2, owner_prediction = $3
        where proposal_id = $1 and owner_choice is null`,
      [p.proposal_id, choice, prediction],
    );
    if (u.rowCount !== 1)
      throw new PlatformError('not_pending', `proposal ${id8(p.proposal_id)} was already answered`);
    await tx.query(`update proposals set status = $2, decided_at = $3 where id = $1`, [
      p.proposal_id,
      choice === 'proceed' ? 'approved' : 'rejected',
      deps.clock(),
    ]);
  });
}

/** /proceed <id> [prediction]: approved, then carried out. No model is called. */
export async function proceed(deps: Deps, idOrPrefix: string, prediction?: string) {
  const p = await pending(deps, idOrPrefix);
  const c = await storedClassification(deps.db, p.ticket_id);
  await choose(deps, p, 'proceed', prediction?.trim() || null);
  const created = await carryOut(deps, p.slug, p.ticket_id, c);
  return { proposal_id: p.proposal_id, status: 'approved', ticket_id: created };
}

/** /change <id> <text>: rejected, the instruction cancelled, and a new one created. */
export async function change(deps: Deps, idOrPrefix: string, text: string) {
  if (!text.trim()) throw new PlatformError('bad_args', 'the new instruction text is empty');
  const p = await pending(deps, idOrPrefix);
  await choose(deps, p, 'change', null);
  await setTicketStatus(deps.db, deps.cp, deps.clock, p.ticket_id, 'cancelled');
  const n = await doInstruction(deps, p.slug, text);
  return { proposal_id: p.proposal_id, status: 'rejected', new_ticket_id: n.ticket_id };
}

/** /drop <id>: rejected and the instruction cancelled. */
export async function drop(deps: Deps, idOrPrefix: string) {
  const p = await pending(deps, idOrPrefix);
  await choose(deps, p, 'drop', null);
  await setTicketStatus(deps.db, deps.cp, deps.clock, p.ticket_id, 'cancelled');
  return { proposal_id: p.proposal_id, status: 'rejected' };
}
