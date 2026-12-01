import { ceilingSet, pause, resume, type Target } from '../cli/commands/ceilings.js';
import type { Deps } from '../cli/deps.js';
import { errorCode } from '../errors.js';

/** A Telegram command handler: gets the words after the command and the full message text. */
export type CommandHandler = (deps: Deps, args: string[], text: string) => Promise<string>;

/** Command name (without /) → handler. Each module adds its commands here. */
export const COMMANDS: Record<string, CommandHandler> = {};

export function registerCommand(name: string, fn: CommandHandler): void {
  COMMANDS[name] = fn;
}

/** Parses `<business> [team:<slug> | agent:<slug>]` from the front of args; returns the rest. */
export function parseTarget(args: string[]): { target: Target; rest: string[] } {
  const [business, maybe, ...more] = args;
  if (!business) throw Object.assign(new Error('missing business'), { code: 'bad_args' });
  const m = /^(team|agent):([a-z0-9_-]+)$/.exec(maybe ?? '');
  if (m) return { target: { business, [m[1]]: m[2] }, rest: more };
  return { target: { business }, rest: maybe === undefined ? [] : [maybe, ...more] };
}

const label = (t: Target) =>
  `${t.business}${t.team ? ` team:${t.team}` : ''}${t.agent ? ` agent:${t.agent}` : ''}`;

registerCommand('pause', async (deps, args) => {
  const { target } = parseTarget(args);
  await pause(deps, target);
  return `paused ${label(target)}`;
});

registerCommand('resume', async (deps, args) => {
  const { target } = parseTarget(args);
  await resume(deps, target);
  return `resumed ${label(target)}`;
});

registerCommand('ceiling', async (deps, args) => {
  const { target, rest } = parseTarget(args);
  if (rest.length !== 1) return 'usage: /ceiling <business> [team:<slug> or agent:<slug>] <usd>';
  const r = await ceilingSet(deps, { ...target, usd: rest[0] });
  return `ceiling for ${label(target)} set to $${(r.monthly_ceiling_musd / 1_000_000).toFixed(2)} a month`;
});

/**
 * Parses one owner message and returns the reply text. The same functions as the CLI
 * commands do the work; anything that is not a known command gets `unknown command`.
 */
export async function handleCommand(deps: Deps, text: string): Promise<string> {
  const trimmed = text.trim();
  const firstLine = trimmed.split('\n')[0];
  const m = /^\/([a-z_]+)(?:@\w+)?(?:\s+(.*))?$/.exec(firstLine);
  if (!m || !COMMANDS[m[1]]) return 'unknown command';
  const args = (m[2] ?? '').split(/\s+/).filter(Boolean);
  try {
    return await COMMANDS[m[1]](deps, args, trimmed);
  } catch (e) {
    return `error ${errorCode(e)}: ${(e as Error).message}`;
  }
}

// /approve <id> and /deny <id> call the same function as countersign approve and countersign deny.
async function decideCommand(
  deps: Deps,
  args: string[],
  decision: 'approved' | 'denied',
): Promise<string> {
  const { decide } = await import('../cli/commands/approvals.js');
  if (!args[0]) return `usage: /${decision === 'approved' ? 'approve' : 'deny'} <id>`;
  try {
    const r = await decide(deps, args[0], decision);
    const res = r.result as { status?: string; reason?: string | null } | undefined;
    return `${decision} ${r.approval_id.slice(0, 8)}${res?.status ? `: ${res.status}${res.reason ? ` (${res.reason})` : ''}` : ''}`;
  } catch (e) {
    if (errorCode(e) === 'ambiguous') return (e as Error).message;
    throw e;
  }
}
registerCommand('approve', (deps, args) => decideCommand(deps, args, 'approved'));
registerCommand('deny', (deps, args) => decideCommand(deps, args, 'denied'));

// /thread <business> <url>, then the thread text on the following lines.
registerCommand('thread', async (deps, args, text) => {
  const { addThread } = await import('../workflows/reddit/source.js');
  const [business, url] = args;
  if (!business || !url)
    return 'usage: /thread <business> <url>, then the thread text on the following lines';
  const body = text.split('\n').slice(1).join('\n').trim();
  if (!body) return 'paste the thread text on the lines after the command';
  return (await addThread(deps, business, url, body)).reply;
});

// /posted <id> [edited] and /skip <id> call the same function as countersign reddit posted/skip.
registerCommand('posted', async (deps, args) => {
  const { decideDraft } = await import('../workflows/reddit/decisions.js');
  if (!args[0] || (args[1] !== undefined && args[1] !== 'edited'))
    return 'usage: /posted <id> [edited]';
  const r = await decideDraft(deps, args[0], 'posted', args[1] === 'edited');
  return `posted ${r.draft_id.slice(0, 8)}${r.posted_edited ? ' (edited)' : ''}`;
});
registerCommand('skip', async (deps, args) => {
  const { decideDraft } = await import('../workflows/reddit/decisions.js');
  if (!args[0]) return 'usage: /skip <id>';
  const r = await decideDraft(deps, args[0], 'skipped');
  return `skipped ${r.draft_id.slice(0, 8)}`;
});

// /do <business> <text>, and the replies to an objection.
registerCommand('do', async (deps, args, text) => {
  const { doInstruction } = await import('../chief/replies.js');
  const business = args[0];
  const body = text.replace(/^\/do(?:@\w+)?\s+\S+/, '').trim();
  if (!business || !body) return 'usage: /do <business> <instruction>';
  await doInstruction(deps, business, body);
  return 'instruction received';
});
registerCommand('proceed', async (deps, args) => {
  const { proceed } = await import('../chief/replies.js');
  if (!args[0]) return 'usage: /proceed <id> [your prediction]';
  const r = await proceed(deps, args[0], args.slice(1).join(' '));
  return `proceeding with ${r.proposal_id.slice(0, 8)}`;
});
registerCommand('change', async (deps, args, text) => {
  const { change } = await import('../chief/replies.js');
  const body = text.replace(/^\/change(?:@\w+)?\s+\S+/, '').trim();
  if (!args[0] || !body) return 'usage: /change <id> <new instruction>';
  const r = await change(deps, args[0], body);
  return `changed ${r.proposal_id.slice(0, 8)}; new instruction received`;
});
registerCommand('drop', async (deps, args) => {
  const { drop } = await import('../chief/replies.js');
  if (!args[0]) return 'usage: /drop <id>';
  const r = await drop(deps, args[0]);
  return `dropped ${r.proposal_id.slice(0, 8)}`;
});

// /report <business> asks for a check-in now.
registerCommand('report', async (deps, args) => {
  const { createCheckin } = await import('../chief/checkin.js');
  if (!args[0]) return 'usage: /report <business>';
  await createCheckin(deps, args[0]);
  return `check-in for ${args[0]} on its way`;
});

// /adbudget <business> <usd> sets the monthly ad budget, like countersign adbudget set.
registerCommand('adbudget', async (deps, args) => {
  const { adBudgetSet } = await import('../cli/commands/adbudget.js');
  if (args.length !== 2) return 'usage: /adbudget <business> <usd>';
  const r = await adBudgetSet(deps, { business: args[0], usd: args[1] });
  return `ad budget for ${r.business} set to $${(r.new_musd / 1_000_000).toFixed(2)} a month`;
});
