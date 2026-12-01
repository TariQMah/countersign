import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildFrontMatter } from '../../src/harness/frontmatter.js';
import type { RunDeps } from '../../src/harness/run.js';
import { publish } from '../../src/publisher/publish.js';
import { decideApproval } from '../../src/publisher/service.js';
import { FakeGitHost } from '../../src/testing/fake-githost.js';
import { makeDeps, type TestDeps } from './deps.js';
import { openCeilings, startProxy, type ProxyHarness } from './llm.js';

export interface WorkflowSetup {
  deps: TestDeps & RunDeps;
  proxy: ProxyHarness;
  ticket(
    agent: string,
    type: string,
    o?: { title?: string; params?: Record<string, unknown>; text?: string },
  ): Promise<string>;
  drop(): Promise<void>;
}

/** Deps for running workflows: DB, FakeControlPlane, a real llm-proxy on FakeLlm, an in-process publisher. */
export async function workflowSetup(
  opts: { configDir?: string; now?: string } = {},
): Promise<WorkflowSetup> {
  const base = await makeDeps(opts);
  const deps = Object.assign(base, {
    githost: new FakeGitHost(),
    dataDir: mkdtempSync(join(tmpdir(), 'wf-data-')),
  }) as TestDeps & RunDeps;
  const proxy = await startProxy(deps);
  await openCeilings(deps);
  deps.llm = proxy.llm;
  const pub = () => ({
    db: deps.db,
    config: deps.config,
    clock: deps.clock,
    cp: deps.cp,
    githost: deps.githost,
    dataDir: deps.dataDir,
    extras: (deps as { publisherExtras?: Record<string, unknown> }).publisherExtras,
  });
  deps.publisher = {
    publish: (r) => publish(pub(), r),
    decide: (id, d) => decideApproval(pub(), id, d),
    post: async () => {
      throw new Error('not used');
    },
  };
  return {
    deps,
    proxy,
    async ticket(agent, type, o = {}) {
      const body = buildFrontMatter({ type, dod: o.title ?? type, params: o.params });
      const t = await deps.cp.createTicket({
        businessSlug: 'demo',
        agent,
        title: o.title ?? type,
        body: o.text ? `${body}\n${o.text}` : body,
      });
      return t.id;
    },
    async drop() {
      await proxy.stop();
      await deps.testDb.drop();
    },
  };
}
