import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkConfig } from '../../src/config/check.js';
import { Config, ConfigError } from '../../src/config/loader.js';
import { editYaml, tempConfigDir } from '../helpers/deps.js';

function withGrowthType(dir: string, type: Record<string, unknown>) {
  writeFileSync(join(dir, 'agents/growth/models.yaml'), '{}\n');
  editYaml(dir, 'agents/growth/models.yaml', () => ({ test_flow: type }));
}

const flow = (model: string, dataClass = 'none') => ({
  kind: 'workflow',
  visibility: 'internal',
  data_class: dataClass,
  max_steps: 4,
  max_tokens: 1000,
  calls: {
    go: {
      max_output_tokens: 100,
      escalation: [
        { model: 'haiku-5.5', effort: 'low' },
        { model, effort: 'low' },
      ],
    },
  },
});

function failure(dir: string): ConfigError {
  try {
    checkConfig(new Config(dir));
  } catch (e) {
    if (e instanceof ConfigError) return e;
    throw e;
  }
  throw new Error('config check passed');
}

describe('countersign config check', () => {
  it('passes on the repository config', () => {
    expect(checkConfig(new Config())).toMatchObject({ ok: true, businesses: ['demo'] });
  });

  it('an unknown model in an escalation list names the file and key', () => {
    const dir = tempConfigDir();
    withGrowthType(dir, flow('no-such-model'));
    const e = failure(dir);
    expect(e.file).toBe('config/agents/growth/models.yaml');
    expect(e.key).toBe('test_flow.calls.go.escalation.1.model');
  });

  it('deepseek-v4.1-flash in a reddit ticket type names the file and key', () => {
    const dir = tempConfigDir();
    withGrowthType(dir, flow('deepseek-v4.1-flash', 'reddit'));
    const e = failure(dir);
    expect(e.file).toBe('config/agents/growth/models.yaml');
    expect(e.key).toBe('test_flow.calls.go.escalation.1.model');
    expect(e.message).toContain('data_class reddit');
  });

  it('rejects duplicate ticket types, unknown checks, unknown role models and long notes', () => {
    let dir = tempConfigDir();
    withGrowthType(dir, { ...flow('haiku-5.5'), kind: 'workflow' });
    editYaml(dir, 'agents/growth/models.yaml', (v) => ({ pull_request: v.test_flow }));
    expect(failure(dir).message).toContain('also defined by agent engineer');

    dir = tempConfigDir();
    editYaml(dir, 'agents/engineer/models.yaml', (v) => {
      v.pull_request.checks.push('vibes');
      return v;
    });
    expect(failure(dir).key).toBe('pull_request.checks.5');

    dir = tempConfigDir();
    editYaml(dir, 'models.catalog.yaml', (v) => {
      v.roles.l3_order = ['gemini-4-neon', 'nope'];
      return v;
    });
    expect(failure(dir).key).toBe('roles.l3_order.1');

    dir = tempConfigDir();
    writeFileSync(join(dir, 'businesses/demo/agents/growth/notes.md'), 'x\n'.repeat(41));
    expect(failure(dir).file).toBe('config/businesses/demo/agents/growth/notes.md');
  });

  it('a seat missing from seats.yaml is allowed', () => {
    expect(new Config().agentModels('demo', 'engineer').pull_request.escalation?.[0].seat).toBe(
      'coding-plan',
    );
    expect(new Config().seats()['coding-plan']).toBeUndefined();
  });
});
