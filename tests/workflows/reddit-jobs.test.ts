import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runJob } from '../../src/scheduler/runner.js';
import { addThread } from '../../src/workflows/reddit/source.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

describe('reddit:scan job', () => {
  let d: TestDeps;
  beforeEach(async () => {
    d = await makeDeps();
  });
  afterEach(async () => d.testDb.drop());

  it('two unprocessed rows, run twice, make one reddit_scan ticket', async () => {
    await addThread(d, 'demo', 'https://reddit.com/r/SaaS/comments/a/x/', 'one');
    await addThread(d, 'demo', 'https://reddit.com/r/SaaS/comments/b/y/', 'two');
    await runJob({ ...d, dataDir: '/tmp' }, 'reddit:scan');
    await runJob({ ...d, dataDir: '/tmp' }, 'reddit:scan');
    const scans = [...d.cp.tickets.values()].filter((t) => t.title.startsWith('Reddit scan '));
    expect(scans).toHaveLength(1);
    expect(scans[0]).toMatchObject({ agent: 'growth' });
    expect(scans[0].body).toContain('type: reddit_scan');
  });

  it('makes nothing when the market team is paused or nothing is pending', async () => {
    await runJob({ ...d, dataDir: '/tmp' }, 'reddit:scan');
    await addThread(d, 'demo', 'https://reddit.com/r/SaaS/comments/a/x/', 'one');
    await d.db.query("update teams set paused = true where slug = 'market'");
    await runJob({ ...d, dataDir: '/tmp' }, 'reddit:scan');
    expect(d.cp.tickets.size).toBe(0);
  });
});
