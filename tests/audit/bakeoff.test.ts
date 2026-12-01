import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { bakeoff } from '../../src/audit/bakeoff.js';
import { parseEvalTasks } from '../../src/audit/evaltask.js';
import { Config } from '../../src/config/loader.js';
import { registerCallSpec } from '../../src/workflows/calls.js';
import { editYaml, makeDeps, tempConfigDir, type TestDeps } from '../helpers/deps.js';
import { openCeilings, startProxy, type ProxyHarness } from '../helpers/llm.js';

describe('bake-off', () => {
  let d: TestDeps;
  let p: ProxyHarness;
  beforeEach(async () => {
    const dir = tempConfigDir();
    editYaml(dir, 'agents/growth/models.yaml', () => ({
      bake_type: {
        kind: 'workflow',
        visibility: 'internal',
        max_steps: 4,
        max_tokens: 10000,
        calls: {
          label: { max_output_tokens: 50, escalation: [{ model: 'gpt-6-luna', effort: 'none' }] },
        },
      },
    }));
    writeFileSync(join(dir, 'prompts/bake_label.md'), 'Label this as JSON.\n\n{{text}}\n');
    registerCallSpec('bake_type', 'label', {
      prompt_file: 'bake_label.md',
      response_schema: {
        type: 'object',
        properties: { label: { type: 'string' } },
        required: ['label'],
      },
    });
    d = await makeDeps({ configDir: dir });
    d.config = new Config(dir);
    p = await startProxy(d);
    await openCeilings(d);
  });
  afterEach(async () => {
    await p.stop();
    await d.testDb.drop();
  });

  it('scores every task per model and effort and writes a report without changing config', async () => {
    const tasks = parseEvalTasks(
      [
        {
          id: 't1',
          ticket_type: 'bake_type',
          call: 'label',
          vars: { text: 'a' },
          expected: { label: 'x' },
          compare_keys: ['label'],
        },
        { id: 't2', ticket_type: 'bake_type', call: 'label', vars: { text: 'b' } },
      ]
        .map((t) => JSON.stringify(t))
        .join('\n'),
    );
    // luna/none: t1 right, t2 valid. luna/low: t1 wrong label, t2 invalid JSON. haiku/none: both valid, t1 right.
    p.fake.enqueue(
      { purpose: 'bakeoff', content: { label: 'x' } },
      { purpose: 'bakeoff', content: { label: 'y' } },
      { purpose: 'bakeoff', content: { label: 'z' } },
      { purpose: 'bakeoff', content: 'nope' },
      { purpose: 'bakeoff', content: { label: 'x' } },
      { purpose: 'bakeoff', content: { label: 'q' } },
      { purpose: 'bakeoff', content: { label: 'x' } },
      { purpose: 'bakeoff', content: { label: 'q' } },
    );
    const docsDir = mkdtempSync(join(tmpdir(), 'docs-'));
    const before = readFileSync(join(d.config.dir, 'agents/growth/models.yaml'), 'utf8');
    const r = await bakeoff(
      { ...d, llm: p.llm, docsDir },
      {
        business: 'demo',
        ticketType: 'bake_type',
        call: 'label',
        models: ['gpt-6-luna', 'haiku-5.5'],
        efforts: ['none', 'low'],
        tasks,
      },
    );
    expect(r.rows.map((x) => [x.model, x.effort, x.passed])).toEqual([
      ['gpt-6-luna', 'none', 2],
      ['gpt-6-luna', 'low', 0],
      ['haiku-5.5', 'none', 2],
      ['haiku-5.5', 'low', 2],
    ]);
    expect(r.report).toBe(join(docsDir, 'bakeoffs', '2026-12-01-bake_type-label.md'));
    const md = readFileSync(r.report, 'utf8');
    expect(md).toContain('| gpt-6-luna | none | 100.0% (2/2) |');
    expect(md).toContain('| gpt-6-luna | low | 0.0% (0/2) |');
    expect(readFileSync(join(d.config.dir, 'agents/growth/models.yaml'), 'utf8')).toBe(before);
    const purposes = (await d.db.query('select distinct purpose, actor from llm_calls')).rows;
    expect(purposes).toEqual([{ purpose: 'bakeoff', actor: 'system' }]);
  });
});
