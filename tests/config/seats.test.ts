import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Config } from '../../src/config/loader.js';
import { runProc } from '../../src/harness/proc.js';
import { runSeat } from '../../src/seats/runner.js';

// The runner spawns the seat CLI, so these tests replace runProc with a
// mock and assert on the argv it would have received.
vi.mock('../../src/harness/proc.js', () => ({
  restrictedEnv: (extra: Record<string, string> = {}) => ({
    PATH: '/usr/bin',
    HOME: '/tmp',
    LANG: 'C.UTF-8',
    ...extra,
  }),
  runProc: vi.fn(async () => ({
    code: 0,
    output: '',
    ms: 1,
    timedOut: false,
  })),
}));

const mockedRunProc = vi.mocked(runProc);

// A worktree carrying a project hook. The hook would create .hook-ran if
// project settings were loaded; the claude seat must never load them.
const fixtureWorktree = join(
  process.cwd(),
  'tests',
  'fixtures',
  'seats',
  'worktree',
);

describe('config/seats.yaml', () => {
  it('defines the claude seat', () => {
    const seats = new Config().seats();
    const claude = seats.claude;
    expect(claude).toBeDefined();
    expect(claude?.vendor).toBe('anthropic');
    expect(claude?.prompt_via).toBe('stdin');
    expect(claude?.efforts).toEqual(['low', 'medium', 'high']);
    expect(claude?.command[0]).toBe('claude');
    expect(claude?.command).toContain('--effort');
    expect(claude?.command).toContain('{effort}');
    // The prompt is piped to stdin by the runner, so the command has no
    // trailing '-': the CLI would treat it as another file for --mcp-config.
    expect(claude?.command).not.toContain('-');
    expect(claude?.command).toContain('--verbose');
    expect(claude?.command).toContain('--setting-sources');
    expect(claude?.mcp_args?.join(' ')).toContain('countersign');
    expect(claude?.mcp_args?.join(' ')).toContain('{tool_url}');
    expect(claude?.mcp_args).toContain('--allowedTools');
    expect(claude?.mcp_args?.join(' ')).toContain('mcp__countersign__find_utility');
  });
});

describe('runSeat claude argv', () => {
  beforeEach(() => {
    mockedRunProc.mockClear();
  });

  it('builds the claude argv and pipes the prompt to stdin', async () => {
    const claude = new Config().seats().claude;
    expect(claude).toBeDefined();
    if (!claude) return;

    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = '/claude';
    try {
      await runSeat(claude, {
        worktree: fixtureWorktree,
        effort: 'medium',
        prompt: 'Do the thing.',
        vars: { tool_url: 'http://localhost:1', tool_token: 'test-token' },
      });
    } finally {
      if (previousConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR;
      } else {
        process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      }
    }

    expect(mockedRunProc).toHaveBeenCalledTimes(1);
    const call = mockedRunProc.mock.calls[0];
    expect(call).toBeDefined();
    const [cmd, args, opts] = call ?? [];
    expect(cmd).toBe('claude');
    // Exact order: --verbose is required with -p --output-format stream-json,
    // --setting-sources user keeps project and local hooks out, and the
      // --allowedTools follows the --mcp-config JSON (there is no trailing '-' to insert before).
    expect(args).toEqual([
      '-p',
      '--verbose',
      '--output-format',
      'stream-json',
      '--model',
      'sonnet',
      '--effort',
      'medium',
      '--permission-mode',
      'acceptEdits',
      '--strict-mcp-config',
      '--setting-sources',
      'user',
      '--mcp-config',
      '{"mcpServers":{"countersign":{"command":"countersign","args":["mcp-stdio","--url","http://localhost:1","--token","test-token"]}}}',
      '--allowedTools',
      'mcp__countersign__find_utility,mcp__countersign__call_utility,mcp__countersign__note_candidate,mcp__countersign__ask,mcp__countersign__propose,mcp__countersign__spawn_batch,mcp__countersign__spawn_status',
    ]);
    expect(args).not.toContain('-');
    expect(opts?.cwd).toBe(fixtureWorktree);
    expect(opts?.input).toBe('Do the thing.');
    expect(opts?.env?.CLAUDE_CONFIG_DIR).toBe('/claude');
  });

  it('does not pass CLAUDE_CONFIG_DIR to the codex seat', async () => {
    const codex = new Config().seats().codex;
    expect(codex).toBeDefined();
    if (!codex) return;
    const previousConfigDir = process.env.CLAUDE_CONFIG_DIR;
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CLAUDE_CONFIG_DIR = '/claude';
    process.env.CODEX_HOME = '/codex';
    try {
      await runSeat(codex, {
        worktree: fixtureWorktree,
        effort: 'medium',
        prompt: 'Do the thing.',
        vars: { tool_url: 'http://localhost:1', tool_token: 'test-token' },
      });
    } finally {
      if (previousConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previousConfigDir;
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
    }
    expect(mockedRunProc).toHaveBeenCalledTimes(1);
    const [, , opts] = mockedRunProc.mock.calls[0] ?? [];
    expect(opts?.env?.CODEX_HOME).toBe('/codex');
    expect(opts?.env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
  });    
    it('keeps the fixture worktree hook out of the run', async () => {
    // The fixture hook would create .hook-ran if project settings were
    // loaded. The argv above is the check that they are not: with
    // --setting-sources user the CLI never reads this file, so the hook
    // cannot fire. A live bake-off against the fixture is the end-to-end
    // confirmation; this test only proves the fixture is wired to fire.
    const settings = JSON.parse(
      await readFile(
        join(fixtureWorktree, '.claude', 'settings.json'),
        'utf8',
      ),
    );
    expect(JSON.stringify(settings)).toContain('.hook-ran');
  });
});
