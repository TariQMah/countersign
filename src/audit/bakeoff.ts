import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Deps } from '../cli/deps.js';
import type { Effort } from '../config/schemas.js';
import { PlatformError } from '../errors.js';
import { render } from '../harness/template.js';
import { llmClient, type LlmClient } from '../llmproxy/client.js';
import { callSpec } from '../workflows/calls.js';
import { matchesExpected, type EvalTask } from './evaltask.js';

export const DEFAULT_DOCS_DIR = join(import.meta.dirname, '..', '..', 'docs');

export interface BakeoffRow {
  model: string;
  effort: Effort;
  tasks: number;
  passed: number;
  pass_rate: number;
  mean_cost_musd: number;
  median_latency_ms: number;
}

function median(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

/**
 * countersign bakeoff: every task × model × effort through the proxy with purpose bakeoff,
 * scored as passed when parsed is not null and the compare_keys match. Writes a report under
 * docs/bakeoffs/ and changes no config.
 */
export async function bakeoff(
  deps: Deps & { llm?: LlmClient; docsDir?: string; now?: () => number },
  o: {
    business: string;
    ticketType: string;
    call: string;
    models: string[];
    efforts: Effort[];
    tasks: EvalTask[];
  },
): Promise<{ report: string; rows: BakeoffRow[] }> {
  const owner = deps.config.ticketType(o.business, o.ticketType);
  if (!owner) throw new PlatformError('unknown_ticket_type', `no ticket type ${o.ticketType}`);
  const def = owner.config.calls?.[o.call];
  if (!def) throw new PlatformError('unknown_call', `${o.ticketType} has no call ${o.call}`);
  const spec = callSpec(o.ticketType, o.call);
  if (!spec)
    throw new PlatformError('unknown_call', `no prompt registered for ${o.ticketType}/${o.call}`);
  const catalog = deps.config.catalog();
  for (const m of o.models)
    if (!catalog.models[m]) throw new PlatformError('unknown_model', `unknown model ${m}`);
  const template = deps.config.prompt(spec.prompt_file);
  const llm = deps.llm ?? llmClient();
  const clock = deps.now ?? (() => performance.now());
  const tasks = o.tasks.filter((t) => t.ticket_type === o.ticketType && t.call === o.call);
  if (!tasks.length) throw new PlatformError('no_tasks', `no tasks for ${o.ticketType}/${o.call}`);

  const rows: BakeoffRow[] = [];
  for (const model of o.models)
    for (const effort of o.efforts) {
      let passed = 0;
      const costs: number[] = [];
      const latencies: number[] = [];
      for (const t of tasks) {
        const start = clock();
        try {
          const r = await llm({
            business: o.business,
            actor: 'system',
            purpose: 'bakeoff',
            ticket_type: o.ticketType,
            model,
            effort,
            data_class: owner.config.data_class,
            messages: [{ role: 'user', content: render(template, t.vars) }],
            response_schema: spec.response_schema,
            max_output_tokens: def.max_output_tokens,
            session_id: `bakeoff:${o.ticketType}:${o.call}:${model}`,
          });
          costs.push(r.cost_musd);
          if (matchesExpected(t, r.parsed)) passed++;
        } catch (e) {
          if ((e as { code?: string }).code === 'data_class_refused') throw e;
          costs.push(0);
        }
        latencies.push(Math.round(clock() - start));
      }
      rows.push({
        model,
        effort,
        tasks: tasks.length,
        passed,
        pass_rate: passed / tasks.length,
        mean_cost_musd: Math.round(costs.reduce((a, c) => a + c, 0) / tasks.length),
        median_latency_ms: median(latencies),
      });
    }

  const date = deps.clock().toISOString().slice(0, 10);
  const dir = join(deps.docsDir ?? DEFAULT_DOCS_DIR, 'bakeoffs');
  mkdirSync(dir, { recursive: true });
  const report = join(dir, `${date}-${o.ticketType}-${o.call}.md`);
  const lines = [
    `# Bake-off ${o.ticketType} / ${o.call}, ${date}`,
    '',
    `${tasks.length} tasks per model and effort. Cost in micro-dollars. No config was changed.`,
    '',
    '| Model | Effort | Pass rate | Mean cost (µ$) | Median latency (ms) |',
    '| --- | --- | --- | --- | --- |',
    ...rows.map(
      (r) =>
        `| ${r.model} | ${r.effort} | ${(r.pass_rate * 100).toFixed(1)}% (${r.passed}/${r.tasks}) | ${r.mean_cost_musd} | ${r.median_latency_ms} |`,
    ),
    '',
  ];
  writeFileSync(report, lines.join('\n'));
  return { report, rows };
}
