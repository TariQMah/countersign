import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Config } from '../../src/config/loader.js';
import { buildFrontMatter } from '../../src/harness/frontmatter.js';
import type { RunDeps } from '../../src/harness/run.js';
import { FakeGitHost } from '../../src/testing/fake-githost.js';
import { publish } from '../../src/publisher/publish.js';
import { decideApproval } from '../../src/publisher/service.js';
import { openCeilings, startProxy, type ProxyHarness } from './llm.js';
import { editYaml, makeDeps, tempConfigDir, type TestDeps } from './deps.js';

export const FAKE_SEAT = join(import.meta.dirname, '..', '..', 'src', 'testing', 'fake-seat.mjs');

export const HELLO_PATCH = [
  'diff --git a/HELLO.md b/HELLO.md',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/HELLO.md',
  '@@ -0,0 +1 @@',
  '+hello',
  '',
].join('\n');

function git(args: string[], cwd: string) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    },
  }).trim();
}

/** A bare repository with one commit on main holding a README. */
export function makeBareRepo(): { bare: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'platform-repo-'));
  const work = join(dir, 'work');
  const bare = join(dir, 'product.git');
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  writeFileSync(join(work, 'README.md'), '# product\n');
  git(['add', '-A'], work);
  git(['commit', '-q', '-m', 'init'], work);
  execFileSync('git', ['clone', '-q', '--bare', work, bare]);
  return { bare, dir };
}

export function writeFile(dir: string, name: string, content: string): string {
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
}

export interface SeatSetup {
  deps: TestDeps & RunDeps;
  proxy: ProxyHarness;
  githost: FakeGitHost;
  bare: string;
  dir: string;
  configDir: string;
  /** Sets the codex seat's command to the FakeSeat with these arguments. */
  setSeat(args: string[], extra?: Record<string, unknown>): void;
  /** Adds a second seat after codex in the escalation list. */
  addSeat(name: string, args: string[]): void;
  createTicket(o?: { title?: string; dod?: string; body?: string; type?: string }): Promise<string>;
  branchHead(ticketId: string): string;
}

/** Everything a seat-loop test needs: DB, fakes, a temp config pointing at a local bare repo. */
export async function seatSetup(
  configure?: (configDir: string) => void,
  repoCommands: { test?: string; lint?: string; install?: string } = {},
): Promise<SeatSetup> {
  const { bare, dir } = makeBareRepo();
  const configDir = tempConfigDir();
  editYaml(configDir, 'businesses/demo/repos.yaml', () => ({
    product: {
      git_url: `file://${bare}`,
      default_branch: 'main',
      install_command: repoCommands.install ?? 'true',
      test_command: repoCommands.test ?? 'true',
      lint_command: repoCommands.lint ?? 'true',
      deploy_command: null,
      migration_globs: ['db/migrations/**'],
      pii_allow_globs: ['tests/fixtures/**'],
      allowed_paths: null,
    },
  }));
  const seatCmd = (args: string[]) => [process.execPath, FAKE_SEAT, ...args];
  const setSeat = (args: string[], extra: Record<string, unknown> = {}) =>
    editYaml(configDir, 'seats.yaml', (v) => ({
      ...v,
      codex: { ...v.codex, command: seatCmd(args), ...extra },
    }));
  setSeat(['--print', 'RESULT: done']);
  configure?.(configDir);
  const base = await makeDeps({ configDir });
  const githost = new FakeGitHost(
    (_repo, ref) => git(['rev-parse', ref], bare),
    (_repo, base, head) =>
      git(['diff', '--name-only', `${base}...${head}`], bare)
        .split('\n')
        .filter(Boolean),
  );
  const deps = Object.assign(base, {
    githost,
    dataDir: mkdtempSync(join(tmpdir(), 'platform-data-')),
  }) as TestDeps & RunDeps;
  // Reviewers (FakeLlm through a real llm-proxy) pass by default; the publisher runs in-process
  // with the same FakeGitHost and control plane.
  const proxy = await startProxy(deps);
  proxy.fake.defaults.l1 = { verdict: 'pass', reasons: [], confidence: 'high' };
  proxy.fake.defaults.l3 = {
    verdict: 'pass',
    reasons: [],
    failure_modes: [
      { what: 'a', likelihood: 'low' },
      { what: 'b', likelihood: 'low' },
      { what: 'c', likelihood: 'low' },
    ],
  };
  await openCeilings(deps);
  deps.llm = proxy.llm;
  const pubDeps = () => ({
    db: deps.db,
    config: deps.config,
    clock: deps.clock,
    cp: deps.cp,
    githost,
    dataDir: deps.dataDir,
  });
  deps.publisher = {
    publish: (r) => publish(pubDeps(), r),
    decide: (id, decision) => decideApproval(pubDeps(), id, decision),
    post: async () => {
      throw new Error('not used');
    },
  };
  const drop = deps.testDb.drop.bind(deps.testDb);
  deps.testDb.drop = async () => {
    await proxy.stop();
    await drop();
  };
  return {
    deps,
    proxy,
    githost,
    bare,
    dir,
    configDir,
    setSeat(args, extra) {
      setSeat(args, extra);
      deps.config = new Config(configDir);
    },
    addSeat(name, args) {
      editYaml(configDir, 'seats.yaml', (v) => ({
        ...v,
        [name]: { ...v.codex, command: seatCmd(args) },
      }));
      editYaml(configDir, 'agents/engineer/models.yaml', (v) => {
        v.pull_request.escalation = [
          { seat: 'codex', effort: 'medium' },
          { seat: name, effort: 'high' },
        ];
        return v;
      });
      deps.config = new Config(configDir);
    },
    async createTicket(o = {}) {
      const body =
        o.body ??
        buildFrontMatter({
          type: o.type ?? 'pull_request',
          repo: 'product',
          goal: 'business',
          dod: o.dod ?? 'HELLO.md exists and contains the word hello',
        });
      const t = await deps.cp.createTicket({
        businessSlug: 'demo',
        agent: 'engineer',
        title: o.title ?? 'Add HELLO.md',
        body,
      });
      return t.id;
    },
    branchHead(ticketId) {
      return git(['rev-parse', `t/${ticketId}`], bare);
    },
  };
}
