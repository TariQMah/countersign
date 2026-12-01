import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assumptionAdd, assumptionList, assumptionSet } from '../../src/chief/assumptions.js';
import { runOnce } from '../../src/harness/run.js';
import { registerWorkflow } from '../../src/workflows/index.js';
import { editYaml, tempConfigDir } from '../helpers/deps.js';
import { workflowSetup, type WorkflowSetup } from '../helpers/workflow.js';

let seen = '';
registerWorkflow('context_probe', async (ctx) => {
  seen = ctx.context;
  return { summary: 'probed' };
});

describe('assumption register', () => {
  let w: WorkflowSetup;
  beforeEach(async () => {
    const dir = tempConfigDir();
    editYaml(dir, 'agents/chief/models.yaml', (v) => ({
      ...v,
      context_probe: {
        kind: 'workflow',
        visibility: 'internal',
        action_types: [],
        data_class: 'none',
        max_steps: 2,
        max_tokens: 1000,
      },
    }));
    w = await workflowSetup({ configDir: dir });
  });
  afterEach(async () => w.drop());

  it('measured requires evidence, on add and on set', async () => {
    const d = w.deps;
    await expect(
      assumptionAdd(d, { business: 'demo', claim: 'x', status: 'measured' }),
    ).rejects.toMatchObject({ code: 'evidence_required' });
    await expect(
      assumptionAdd(d, { business: 'demo', claim: 'x', status: 'sure' }),
    ).rejects.toMatchObject({ code: 'bad_args' });
    const a = await assumptionAdd(d, { business: 'demo', claim: 'Founders pay', status: 'guess' });
    await expect(assumptionSet(d, a.id, { status: 'measured' })).rejects.toMatchObject({
      code: 'evidence_required',
    });
    expect(
      await assumptionSet(d, a.id.slice(0, 8), { status: 'measured', evidence: 'pnl 2026-W49' }),
    ).toMatchObject({ status: 'measured', evidence_ref: 'pnl 2026-W49' });
    // an existing evidence ref counts when the status goes back to measured
    await assumptionSet(d, a.id, { status: 'guess' });
    expect(await assumptionSet(d, a.id, { status: 'measured' })).toMatchObject({
      evidence_ref: 'pnl 2026-W49',
    });
    expect(await assumptionList(d, 'demo')).toHaveLength(1);
  });

  it('the context has the measured line under Measured, after Facts, and no owner_belief claim', async () => {
    const d = w.deps;
    await assumptionAdd(d, {
      business: 'demo',
      claim: 'Reddit signups cost under 3 dollars',
      status: 'measured',
      evidence: 'pnl 2026-W49',
    });
    await assumptionAdd(d, {
      business: 'demo',
      claim: 'Everyone wants a mobile app',
      status: 'owner_belief',
    });
    await assumptionAdd(d, { business: 'demo', claim: 'Teams of five buy', status: 'guess' });
    await w.ticket('chief', 'context_probe');
    expect(await runOnce(d, { business: 'demo', agent: 'chief' })).toMatchObject({
      status: 'succeeded',
    });
    expect(seen).toContain(
      '## Measured\n\n- Reddit signups cost under 3 dollars (evidence: pnl 2026-W49)',
    );
    expect(seen).toContain('## Facts');
    expect(seen.indexOf('## Measured')).toBeGreaterThan(seen.indexOf('## Facts'));
    expect(seen).not.toContain('mobile app');
    expect(seen).not.toContain('Teams of five');
  });
});
