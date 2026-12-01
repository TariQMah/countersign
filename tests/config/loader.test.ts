import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Config } from '../../src/config/loader.js';
import { editYaml, tempConfigDir } from '../helpers/deps.js';

describe('config loading', () => {
  it('loads the repository config', () => {
    const c = new Config();
    expect(c.platform().max_concurrent_runs).toBe(2);
    expect(c.business('demo').slug).toBe('demo');
    expect(c.agentModels('demo', 'engineer').pull_request.kind).toBe('seat_loop');
    expect(c.ticketType('demo', 'pull_request')?.agent).toBe('engineer');
  });
  it('a business overlay file replaces the template with the same path', () => {
    const dir = tempConfigDir();
    const c = new Config(dir);
    expect(c.agentFile('demo', 'engineer', 'charter.md')).toContain('Engineer charter');
    mkdirSync(join(dir, 'businesses/demo/agents/engineer'), { recursive: true });
    writeFileSync(join(dir, 'businesses/demo/agents/engineer/charter.md'), 'overlay');
    expect(new Config(dir).agentFile('demo', 'engineer', 'charter.md')).toBe('overlay');
    expect(c.agentFile('demo', 'engineer', 'notes.md')).toContain('Notes');
  });
  it('names the failing file and key', () => {
    const dir = tempConfigDir();
    editYaml(dir, 'platform.yaml', (v) => ({ ...v, max_concurrent_runs: 'two' }));
    expect(() => new Config(dir).platform()).toThrow(
      /config\/platform\.yaml at max_concurrent_runs/,
    );
  });
});
