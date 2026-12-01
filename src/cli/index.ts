#!/usr/bin/env node
import { Command } from 'commander';
import { migrate } from '../db/migrate.js';
import { databaseUrl } from '../db/pool.js';
import { errorCode } from '../errors.js';
import {
  businessCreate,
  objectiveSet,
  ticketCancel,
  ticketComment,
  ticketCreate,
  ticketList,
  ticketReopen,
  ticketShow,
} from './commands/core.js';
import { lazyDeps, type CliDeps } from './deps.js';
import { runDemo } from '../demo/index.js';
import { inbox } from './commands/inbox.js';
import { ceilingSet, ceilingShow, pause, resume } from './commands/ceilings.js';
import { costByMonth, costByTicket, llmPing } from './commands/reports.js';
import { incidentList, incidentOpen, incidentResolve } from './commands/incidents.js';
import { approvalsList, decide } from './commands/approvals.js';
import { resumeRun, runOnce } from '../harness/run.js';
import { Dispatcher } from '../harness/dispatcher.js';
import { checkConfig, checkConfigOrExit } from '../config/check.js';

const deps = lazyDeps();

/** Wraps a command: one JSON object on stdout and exit 0, or {error, detail} on stderr and exit 1. */
function act<A extends unknown[]>(fn: (deps: CliDeps, ...args: A) => Promise<unknown>) {
  return async (...args: A) => {
    try {
      const out = await fn(deps, ...args);
      if (out !== undefined) process.stdout.write(JSON.stringify(out) + '\n');
      await deps.close();
    } catch (e) {
      process.stderr.write(
        JSON.stringify({ error: errorCode(e), detail: (e as Error).message }) + '\n',
      );
      await deps.close().catch(() => undefined);
      process.exitCode = 1;
    }
  };
}

const program = new Command();
program
  .name('countersign')
  .description('Review-gated, cost-capped operations for AI agent teams')
  .version('0.1.0');

program
  .command('migrate')
  .description('Apply pending database migrations')
  .action(async () => {
    try {
      const n = await migrate(databaseUrl() ?? '');
      process.stdout.write(`${n} applied\n`);
    } catch (e) {
      process.stderr.write(
        JSON.stringify({ error: 'migration_failed', detail: (e as Error).message }) + '\n',
      );
      process.exitCode = 1;
    }
  });

const configCmd = program.command('config').description('Configuration');
configCmd
  .command('check')
  .description('Load every config file and check its rules')
  .action(act(async (d) => checkConfig(d.config)));

const business = program.command('business').description('Businesses');
business
  .command('create')
  .requiredOption('--slug <slug>')
  .action(act((d, o: { slug: string }) => businessCreate(d, o.slug)));
business
  .command('stop-rule')
  .description('Set the stop date and total budget')
  .requiredOption('--business <b>')
  .requiredOption('--date <YYYY-MM-DD>')
  .requiredOption('--budget-usd <n>')
  .action(
    act(async (d, o: { business: string; date: string; budgetUsd: string }) => {
      const { stopRuleSet } = await import('../chief/stoprule.js');
      return stopRuleSet(d, o);
    }),
  );
business
  .command('continue')
  .description('Close a stop review with a new stop rule')
  .requiredOption('--business <b>')
  .requiredOption('--reason <text>')
  .requiredOption('--date <YYYY-MM-DD>')
  .requiredOption('--budget-usd <n>')
  .action(
    act(async (d, o: { business: string; reason: string; date: string; budgetUsd: string }) => {
      const { businessContinue } = await import('../chief/stoprule.js');
      return businessContinue(d, o);
    }),
  );

const objective = program.command('objective').description('Weekly objectives');
objective
  .command('set')
  .requiredOption('--business <b>')
  .requiredOption('--agent <a>')
  .requiredOption('--week <YYYY-Www>')
  .requiredOption('--objective <text>')
  .requiredOption('--metric <text>')
  .action(act((d, o) => objectiveSet(d, o)));

const ticket = program.command('ticket').description('Tickets');
ticket
  .command('create')
  .requiredOption('--business <b>')
  .requiredOption('--agent <a>')
  .requiredOption('--type <ticket_type>')
  .requiredOption('--title <text>')
  .requiredOption('--dod <text>')
  .option('--repo <name>')
  .option('--goal <objective id>')
  .option('--body-file <path>')
  .action(act((d, o) => ticketCreate(d, o)));
ticket.command('reopen <ticket_id>').action(act((d, id: string) => ticketReopen(d, id)));
ticket.command('cancel <ticket_id>').action(act((d, id: string) => ticketCancel(d, id)));
ticket
  .command('list')
  .description('Open tickets of a business, newest first (--all includes done and cancelled)')
  .requiredOption('--business <b>')
  .option('--agent <a>')
  .option('--all')
  .option('--limit <n>')
  .action(act((d, o) => ticketList(d, o)));
ticket
  .command('show <ticket_id>')
  .description('A ticket with its status, runs, model cost and comment thread')
  .action(act((d, id: string) => ticketShow(d, id)));
ticket
  .command('comment <ticket_id> <text>')
  .description('Add an owner comment; the agent reads it on its next run')
  .action(act((d, id: string, text: string) => ticketComment(d, id, text)));

program
  .command('run')
  .description('One harness run for an agent, or continue a run with --resume')
  .option('--business <b>')
  .option('--agent <a>')
  .option('--resume <run_id>')
  .action(
    act(async (d, o: { business?: string; agent?: string; resume?: string }) => {
      if (o.resume) return resumeRun(d, o.resume);
      if (!o.business || !o.agent)
        throw Object.assign(new Error('--business and --agent are required'), { code: 'bad_args' });
      return runOnce(d, { business: o.business, agent: o.agent });
    }),
  );

program
  .command('dispatch')
  .description('The dispatcher loop of the worker service')
  .action(async () => {
    const controller = new AbortController();
    process.on('SIGTERM', () => controller.abort());
    process.on('SIGINT', () => controller.abort());
    checkConfigOrExit(deps.config);
    const dispatcher = new Dispatcher(deps);
    await dispatcher.loop(controller.signal);
    await dispatcher.drain();
    await deps.close();
  });

const ceiling = program.command('ceiling').description('Monthly model-spend ceilings');
ceiling
  .command('set')
  .requiredOption('--business <b>')
  .option('--team <slug>')
  .option('--agent <slug>')
  .option('--all-levels', 'the same ceiling for the business and every team and agent')
  .requiredOption('--usd <n>')
  .action(act((d, o) => ceilingSet(d, o)));
ceiling
  .command('show')
  .requiredOption('--business <b>')
  .action(act((d, o: { business: string }) => ceilingShow(d, o.business)));
program
  .command('pause')
  .requiredOption('--business <b>')
  .option('--team <slug>')
  .option('--agent <slug>')
  .action(act((d, o) => pause(d, o)));
program
  .command('resume')
  .requiredOption('--business <b>')
  .option('--team <slug>')
  .option('--agent <slug>')
  .action(act((d, o) => resume(d, o)));

const report = program.command('report').description('Reports');
report
  .command('daily')
  .description('A check-in from the Chief of Staff now')
  .requiredOption('--business <b>')
  .action(
    act(async (d, o: { business: string }) => {
      const { createCheckin } = await import('../chief/checkin.js');
      return createCheckin(d, o.business);
    }),
  );
report
  .command('cost')
  .description('Model and seat cost for one ticket, or one business and month')
  .option('--ticket <ticket_id>')
  .option('--business <b>')
  .option('--month <YYYY-MM>')
  .action(
    act(async (d, o: { ticket?: string; business?: string; month?: string }) => {
      if (o.ticket) return costByTicket(d, o.ticket);
      if (o.business && o.month) return costByMonth(d, o.business, o.month);
      throw Object.assign(new Error('give --ticket, or --business and --month'), {
        code: 'bad_args',
      });
    }),
  );

program
  .command('bakeoff')
  .description('Compare models and efforts on one call over a tasks file')
  .requiredOption('--business <b>')
  .requiredOption('--ticket-type <t>')
  .requiredOption('--call <name>')
  .requiredOption('--models <a,b,c>')
  .requiredOption('--efforts <x,y>')
  .requiredOption('--tasks <file>')
  .action(
    act(
      async (
        d,
        o: {
          business: string;
          ticketType: string;
          call: string;
          models: string;
          efforts: string;
          tasks: string;
        },
      ) => {
        const { bakeoff } = await import('../audit/bakeoff.js');
        const { readEvalTasks } = await import('../audit/evaltask.js');
        const { EFFORTS } = await import('../config/schemas.js');
        const efforts = o.efforts.split(',').map((e) => e.trim());
        for (const e of efforts)
          if (!(EFFORTS as readonly string[]).includes(e))
            throw Object.assign(new Error(`unknown effort ${e}`), { code: 'bad_args' });
        return bakeoff(d, {
          business: o.business,
          ticketType: o.ticketType,
          call: o.call,
          models: o.models.split(',').map((m) => m.trim()),
          efforts: efforts as (typeof EFFORTS)[number][],
          tasks: readEvalTasks(o.tasks),
        });
      },
    ),
  );

const llm = program.command('llm').description('Model gateway utilities');
llm
  .command('ping')
  .requiredOption('--business <b>')
  .requiredOption('--model <id>')
  .action(act((d, o: { business: string; model: string }) => llmPing(d, o.business, o.model)));

const incident = program.command('incident').description('Incidents');
incident
  .command('open')
  .requiredOption('--business <b>')
  .requiredOption('--action <action_type>')
  .requiredOption('--description <text>')
  .action(
    act((d, o: { business: string; action: string; description: string }) => incidentOpen(d, o)),
  );
incident
  .command('resolve <id>')
  .option('--report-file <path>')
  .action(act((d, id: string, o: { reportFile?: string }) => incidentResolve(d, id, o.reportFile)));
incident
  .command('list')
  .requiredOption('--business <b>')
  .action(act((d, o: { business: string }) => incidentList(d, o.business)));

const approvals = program.command('approvals').description('Owner approvals');
approvals
  .command('list')
  .requiredOption('--business <b>')
  .action(act((d, o: { business: string }) => approvalsList(d, o.business)));
program
  .command('approve <id>')
  .description('Approve a pending approval (full ID or first 8 characters)')
  .action(act((d, id: string) => decide(d, id, 'approved')));
program
  .command('deny <id>')
  .description('Deny a pending approval (full ID or first 8 characters)')
  .action(act((d, id: string) => decide(d, id, 'denied')));

const planted = program.command('planted').description('Planted-defect tests of the reviewers');
planted
  .command('run')
  .requiredOption('--business <b>')
  .requiredOption('--level <L1 or L3>')
  .requiredOption('--ticket-type <t>')
  .action(
    act(async (d, o: { business: string; level: 'L1' | 'L3'; ticketType: string }) => {
      const { plantedRun } = await import('../audit/planted.js');
      return plantedRun(d, { business: o.business, level: o.level, ticketType: o.ticketType });
    }),
  );

program
  .command('link')
  .description('Print a tagged landing-page link')
  .requiredOption('--business <b>')
  .requiredOption('--source <reddit, reddit_ads, email or other>')
  .requiredOption('--campaign <slug>')
  .requiredOption('--content <slug>')
  .option('--path <path>')
  .action(
    act(
      async (
        d,
        o: { business: string; source: string; campaign: string; content: string; path?: string },
      ) => {
        const { taggedLink } = await import('../sites/links.js');
        return { url: taggedLink(d.config, { ...o, source: o.source as 'other' }) };
      },
    ),
  );

const demand = program.command('demand').description('Demand events');
demand
  .command('record')
  .requiredOption('--business <b>')
  .requiredOption('--step <step>')
  .requiredOption('--email <address>')
  .option('--amount-usd <n>')
  .requiredOption('--ref <text>')
  .action(
    act(
      async (
        d,
        o: { business: string; step: string; email: string; amountUsd?: string; ref: string },
      ) => {
        const { demandRecord } = await import('../ledger/ingest.js');
        return demandRecord(d, o);
      },
    ),
  );

const ledger = program.command('ledger').description('Ledger');
ledger
  .command('add')
  .requiredOption('--business <b>')
  .requiredOption('--category <ledger_category>')
  .requiredOption('--usd <n>')
  .requiredOption('--date <YYYY-MM-DD>')
  .requiredOption('--source <text>')
  .requiredOption('--ref <text>')
  .option('--team <slug>')
  .option('--agent <slug>')
  .option('--ticket <ticket_id>')
  .action(
    act(
      async (
        d,
        o: {
          business: string;
          category: string;
          usd: string;
          date: string;
          source: string;
          ref: string;
          team?: string;
          agent?: string;
          ticket?: string;
        },
      ) => {
        const { ledgerAdd } = await import('../ledger/ledger.js');
        return ledgerAdd(d, o);
      },
    ),
  );

program
  .command('pnl')
  .description('Weekly profit and loss of a business')
  .requiredOption('--business <b>')
  .requiredOption('--week <YYYY-Www>')
  .option('--format <json|text>', 'output format', 'json')
  .action(
    act(async (d, o: { business: string; week: string; format: string }) => {
      const { pnl, pnlText } = await import('../ledger/pnl.js');
      const p = await pnl(d, o.business, o.week);
      if (o.format === 'text') {
        process.stdout.write(pnlText(p) + '\n');
        return undefined;
      }
      return p;
    }),
  );

program
  .command('restore-test')
  .description('Restore the newest backup into a scratch database and check it')
  .action(async () => {
    try {
      const { runJob } = await import('../scheduler/runner.js');
      const { R2Store } = await import('../scheduler/objects.js');
      const env = process.env;
      const r = await runJob(
        Object.assign(deps, {
          objects: env.R2_ENDPOINT
            ? new R2Store(
                env.R2_ENDPOINT,
                env.R2_BUCKET ?? '',
                env.R2_ACCESS_KEY_ID ?? '',
                env.R2_SECRET_ACCESS_KEY ?? '',
              )
            : undefined,
        }),
        'backup:restore-test',
      );
      if (!r.ok) throw new Error(r.detail ?? 'restore test failed');
      process.stdout.write(`${r.detail}\n`);
      await deps.close();
    } catch (e) {
      process.stderr.write(
        JSON.stringify({ error: 'restore_failed', detail: (e as Error).message }) + '\n',
      );
      await deps.close().catch(() => undefined);
      process.exitCode = 1;
    }
  });

const reddit = program.command('reddit').description('Reddit desk');
reddit
  .command('add')
  .requiredOption('--business <b>')
  .requiredOption('--url <url>')
  .requiredOption('--file <path>')
  .action(
    act(async (d, o: { business: string; url: string; file: string }) => {
      const { readFileSync } = await import('node:fs');
      const { addThread } = await import('../workflows/reddit/source.js');
      const r = await addThread(d, o.business, o.url, readFileSync(o.file, 'utf8'));
      if (!r.added) throw Object.assign(new Error(r.reply), { code: 'not_added' });
      return r;
    }),
  );

reddit
  .command('posted <id>')
  .description('The owner posted this draft')
  .option('--edited', 'the owner edited it before posting')
  .action(
    act(async (d, id: string, o: { edited?: boolean }) => {
      const { decideDraft } = await import('../workflows/reddit/decisions.js');
      return decideDraft(d, id, 'posted', o.edited === true);
    }),
  );
reddit
  .command('skip <id>')
  .description('The owner skipped this draft')
  .action(
    act(async (d, id: string) => {
      const { decideDraft } = await import('../workflows/reddit/decisions.js');
      return decideDraft(d, id, 'skipped');
    }),
  );

reddit
  .command('stats')
  .description('Reddit learning report')
  .requiredOption('--business <b>')
  .option('--days <n>', 'period in days', '7')
  .option('--format <json|text>', 'output format', 'json')
  .action(
    act(async (d, o: { business: string; days: string; format: string }) => {
      const { redditStats, redditStatsText } = await import('../workflows/reddit/stats.js');
      const s = await redditStats(d, o.business, Number(o.days));
      if (o.format === 'text') {
        process.stdout.write(redditStatsText(s) + '\n');
        return undefined;
      }
      return s;
    }),
  );

const assumption = program.command('assumption').description('Assumption register');
assumption
  .command('add')
  .requiredOption('--business <b>')
  .requiredOption('--claim <text>')
  .requiredOption('--status <measured, owner_belief or guess>')
  .option('--evidence <text>')
  .action(
    act(async (d, o: { business: string; claim: string; status: string; evidence?: string }) => {
      const { assumptionAdd } = await import('../chief/assumptions.js');
      return assumptionAdd(d, o);
    }),
  );
assumption
  .command('set <id>')
  .requiredOption('--status <measured, owner_belief or guess>')
  .option('--evidence <text>')
  .action(
    act(async (d, id: string, o: { status: string; evidence?: string }) => {
      const { assumptionSet } = await import('../chief/assumptions.js');
      return assumptionSet(d, id, o);
    }),
  );
assumption
  .command('list')
  .requiredOption('--business <b>')
  .action(
    act(async (d, o: { business: string }) => {
      const { assumptionList } = await import('../chief/assumptions.js');
      return assumptionList(d, o.business);
    }),
  );

program
  .command('do <text...>')
  .description('An owner instruction for the Chief of Staff')
  .requiredOption('--business <b>')
  .action(
    act(async (d, text: string[], o: { business: string }) => {
      const { doInstruction } = await import('../chief/replies.js');
      return doInstruction(d, o.business, text.join(' '));
    }),
  );
program
  .command('proceed <id> [prediction...]')
  .description('Go ahead despite the objection')
  .action(
    act(async (d, id: string, prediction: string[] = []) => {
      const { proceed } = await import('../chief/replies.js');
      return proceed(d, id, prediction.join(' '));
    }),
  );
program
  .command('change <id> <text...>')
  .description('Replace the instruction with a new one')
  .action(
    act(async (d, id: string, text: string[]) => {
      const { change } = await import('../chief/replies.js');
      return change(d, id, text.join(' '));
    }),
  );
program
  .command('drop <id>')
  .description('Drop the instruction')
  .action(
    act(async (d, id: string) => {
      const { drop } = await import('../chief/replies.js');
      return drop(d, id);
    }),
  );

const proposal = program.command('proposal').description('Agent proposals');
proposal
  .command('create')
  .requiredOption('--business <b>')
  .requiredOption('--actor <agent>')
  .requiredOption('--file <json>')
  .action(
    act(async (d, o: { business: string; actor: string; file: string }) => {
      const { readFileSync } = await import('node:fs');
      const { proposalCreate } = await import('../chief/proposals.js');
      let body: unknown;
      try {
        body = JSON.parse(readFileSync(o.file, 'utf8'));
      } catch (e) {
        throw Object.assign(new Error(`cannot read ${o.file}: ${(e as Error).message}`), {
          code: 'bad_file',
        });
      }
      return proposalCreate(d, { business: o.business, actor: o.actor, proposal: body });
    }),
  );
program
  .command('decision')
  .description('Owner decisions')
  .command('outcome <proposal_id>')
  .requiredOption('--right <chief, owner or neither>')
  .requiredOption('--note <text>')
  .action(
    act(async (d, id: string, o: { right: string; note: string }) => {
      const { decisionOutcome } = await import('../chief/proposals.js');
      return decisionOutcome(d, id, o);
    }),
  );
program
  .command('scoreboard')
  .description('Who was right, per decision')
  .requiredOption('--business <b>')
  .action(
    act(async (d, o: { business: string }) => {
      const { scoreboard } = await import('../chief/proposals.js');
      return scoreboard(d, o.business);
    }),
  );

const experiment = program.command('experiment').description('Experiments');
experiment
  .command('start')
  .requiredOption('--business <b>')
  .requiredOption('--hypothesis <text>')
  .requiredOption('--metric <text>')
  .requiredOption('--budget-usd <n>')
  .requiredOption('--stop-rule <json>')
  .option('--ticket <ticket_id>')
  .action(
    act(
      async (
        d,
        o: {
          business: string;
          hypothesis: string;
          metric: string;
          budgetUsd: string;
          stopRule: string;
          ticket?: string;
        },
      ) => {
        const { experimentStart } = await import('../chief/experiments.js');
        return experimentStart(d, o);
      },
    ),
  );
experiment
  .command('complete <id>')
  .requiredOption('--result <text>')
  .action(
    act(async (d, id: string, o: { result: string }) => {
      const { experimentComplete } = await import('../chief/experiments.js');
      return experimentComplete(d, id, o.result);
    }),
  );
experiment
  .command('restart <id>')
  .requiredOption('--reason <text>')
  .action(
    act(async (d, id: string, o: { reason: string }) => {
      const { experimentRestart } = await import('../chief/experiments.js');
      return experimentRestart(d, id, o.reason);
    }),
  );

program
  .command('chief')
  .description('Chief of Staff')
  .command('test')
  .description('The pushback test')
  .requiredOption('--file <path>')
  .option('--business <b>', 'business whose config and accounts the calls use')
  .action(
    act(async (d, o: { file: string; business?: string }) => {
      const { pushbackTest } = await import('../chief/pushback.js');
      const r = await pushbackTest(d, o);
      return { bad_objected: r.bad_objected, sound_objected: r.sound_objected, passed: r.passed };
    }),
  );

program
  .command('scorecard')
  .description('Five numbers for one week')
  .requiredOption('--business <b>')
  .requiredOption('--week <YYYY-Www>')
  .option('--format <json|text>', 'output format', 'json')
  .action(
    act(async (d, o: { business: string; week: string; format: string }) => {
      const { scorecard, scorecardText } = await import('../audit/scorecard.js');
      const s = await scorecard(d, o.business, o.week);
      if (o.format === 'text') {
        process.stdout.write(scorecardText(s) + '\n');
        return undefined;
      }
      return s;
    }),
  );

program
  .command('replay')
  .description('Compare cheaper models on past calls; changes no config')
  .requiredOption('--business <b>')
  .requiredOption('--ticket-type <t>')
  .requiredOption('--call <name>')
  .requiredOption('--models <a,b>', 'models, or seats for pull_request')
  .requiredOption('--efforts <x,y>', 'one effort, or one per model')
  .option('--n <N>')
  .option('--proposal <id>', 'an approved proposal for the cost (pull_request only)')
  .action(
    act(
      async (
        d,
        o: {
          business: string;
          ticketType: string;
          call: string;
          models: string;
          efforts: string;
          n?: string;
          proposal?: string;
        },
      ) => {
        const { replay } = await import('../audit/replay.js');
        return replay(d, { ...o, n: o.n ? Number(o.n) : undefined });
      },
    ),
  );

program
  .command('optimize')
  .description('Try to improve a workflow call prompt; a winner starts a trial')
  .requiredOption('--business <b>')
  .requiredOption('--ticket-type <t>')
  .requiredOption('--call <name>')
  .action(
    act(async (d, o: { business: string; ticketType: string; call: string }) => {
      const { optimize } = await import('../audit/optimizer.js');
      return optimize(d, o);
    }),
  );
program
  .command('prompt')
  .description('Prompt trials')
  .command('export <trial_id>')
  .description("Write a trial's candidate over the repository template, for a pull request")
  .action(
    act(async (d, id: string) => {
      const { promptExport } = await import('../audit/optimizer.js');
      return promptExport(d, id);
    }),
  );

const evals = program.command('evals').description('Eval sets');
evals
  .command('import')
  .requiredOption('--business <b>')
  .requiredOption('--file <path>')
  .action(
    act(async (d, o: { business: string; file: string }) => {
      const { evalsImport } = await import('../audit/evals.js');
      return evalsImport(d, o);
    }),
  );
evals
  .command('list')
  .requiredOption('--business <b>')
  .requiredOption('--ticket-type <t>')
  .action(
    act(async (d, o: { business: string; ticketType: string }) => {
      const { evalsList } = await import('../audit/evals.js');
      return evalsList(d, o);
    }),
  );
evals
  .command('tag <id> <tag>')
  .description('Add a tag; safety marks tasks no change may lose a pass on')
  .action(
    act(async (d, id: string, tag: string) => {
      const { evalsTag } = await import('../audit/evals.js');
      return evalsTag(d, id, tag);
    }),
  );

const warehouse = program.command('warehouse').description('Shared utilities');
warehouse
  .command('index')
  .description('Validate every card, write warehouse/index.json and upsert utilities')
  .option('--check', 'write nothing; exit 1 if warehouse/index.json is out of date')
  .action(
    act(async (d, o: { check?: boolean }) => {
      const { warehouseIndex } = await import('../warehouse/index.js');
      return warehouseIndex(d, { check: o.check === true });
    }),
  );

warehouse
  .command('lib-check <spec>')
  .description('Check a package <name>@<version> for warehouse/allowlist.lock')
  .action(
    act(async (_d, spec: string) => {
      const { libCheck } = await import('../warehouse/libcheck.js');
      return libCheck(spec);
    }),
  );

const email = program.command('email').description('Email to the waitlist');
email
  .command('propose')
  .description('A bulk_email ticket for growth')
  .requiredOption('--business <b>')
  .requiredOption('--segments <a,b>')
  .requiredOption('--brief-file <path>')
  .action(
    act(async (d, o: { business: string; segments: string; briefFile: string }) => {
      const { emailPropose } = await import('../workflows/email/bulk.js');
      return emailPropose(d, o);
    }),
  );
email
  .command('suppress')
  .description('Never email this address again; only its hash is stored')
  .requiredOption('--business <b>')
  .requiredOption('--email <address>')
  .requiredOption('--reason <bounce, complaint or manual>')
  .action(
    act(async (d, o: { business: string; email: string; reason: string }) => {
      const { emailSuppress } = await import('../workflows/email/bulk.js');
      return emailSuppress(d, o);
    }),
  );

program
  .command('ads')
  .description('Ads desk')
  .command('propose')
  .description('An ad_variants ticket for growth')
  .requiredOption('--business <b>')
  .requiredOption('--campaign <slug>')
  .requiredOption('--daily-usd <n>', 'the daily budget of each variant')
  .requiredOption('--days <n>')
  .requiredOption('--image <file name>', 'a file in config/businesses/<b>/ad_images/')
  .option('--angle <text>')
  .action(
    act(
      async (
        d,
        o: {
          business: string;
          campaign: string;
          dailyUsd: string;
          days: string;
          image: string;
          angle?: string;
        },
      ) => {
        const { adsPropose } = await import('../workflows/ads/variants.js');
        return adsPropose(d, o);
      },
    ),
  );

program.commands
  .find((c) => c.name() === 'ads')!
  .command('pause')
  .description('Pause one ad campaign through the publisher (ad_campaign_pause)')
  .requiredOption('--business <b>')
  .requiredOption('--campaign <slug>')
  .action(
    act(async (d, o: { business: string; campaign: string }) => {
      const { adsPause } = await import('../workflows/ads/variants.js');
      return adsPause(d, o);
    }),
  );

program
  .command('adbudget')
  .description('The monthly ad budget')
  .command('set')
  .requiredOption('--business <b>')
  .requiredOption('--usd <n>')
  .action(
    act(async (d, o: { business: string; usd: string }) => {
      const { adBudgetSet } = await import('./commands/adbudget.js');
      return adBudgetSet(d, o);
    }),
  );

const job = program.command('job').description('Scheduled jobs');
job
  .command('run <name>')
  .description('Run one scheduled job now')
  .action(
    act(async (d, name: string) => {
      const { runJob } = await import('../scheduler/runner.js');
      const { R2Store } = await import('../scheduler/objects.js');
      const env = process.env;
      return runJob(
        Object.assign(d, {
          cloudflare: {
            token: env.CLOUDFLARE_API_TOKEN ?? '',
            accountId: env.CLOUDFLARE_ACCOUNT_ID ?? '',
          },
          objects: env.R2_ENDPOINT
            ? new R2Store(
                env.R2_ENDPOINT,
                env.R2_BUCKET ?? '',
                env.R2_ACCESS_KEY_ID ?? '',
                env.R2_SECRET_ACCESS_KEY ?? '',
              )
            : undefined,
        }),
        name,
      );
    }),
  );

// started by a coding seat; forwards MCP tool calls to the run's tool endpoint.
program
  .command('mcp-stdio')
  .description('MCP server over stdio for a seat run')
  .requiredOption('--url <url>')
  .requiredOption('--token <token>')
  .action(async (o: { url: string; token: string }) => {
    const { runMcpStdio } = await import('../tools/mcp-stdio.js');
    await runMcpStdio(o.url, o.token);
  });

await program
  .command('inbox')
  .description('The newest notifications for a business (what Telegram would show)')
  .requiredOption('--business <b>')
  .option('--kind <kind>', 'only this kind, e.g. digest, approval, escalation')
  .option('--limit <n>')
  .action(act((d, o) => inbox(d, o)));

program
  .command('demo')
  .description(
    'Run the whole loop on a throwaway database with a simulated model: no API keys needed',
  )
  .option('--keep', 'keep the demo database afterwards and print its URL')
  .action(async (o: { keep?: boolean }) => {
    try {
      const url = databaseUrl();
      if (!url) throw Object.assign(new Error('DATABASE_URL is not set'), { code: 'no_database' });
      await runDemo({ databaseUrl: url, keep: o.keep });
    } catch (e) {
      process.stderr.write(
        JSON.stringify({ error: errorCode(e), detail: (e as Error).message }) + '\n',
      );
      process.exitCode = 1;
    }
  });

program.parseAsync(process.argv);
