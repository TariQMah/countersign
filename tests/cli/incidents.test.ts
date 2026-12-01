import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { incidentList, incidentOpen, incidentResolve } from '../../src/cli/commands/incidents.js';
import { runOnce } from '../../src/harness/run.js';
import { publish } from '../../src/publisher/publish.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';
import {
  diffArtifact,
  mergeReq,
  openPr,
  passReviews,
  prTicket,
  publisherDeps,
} from '../helpers/publisher.js';
import { seatSetup, type SeatSetup } from '../helpers/seat.js';

describe('incidents and read receipts', () => {
  let d: TestDeps;
  beforeEach(async () => {
    d = await makeDeps();
  });
  afterEach(async () => d.testDb.drop());

  it('incident open freezes the action and resets trust; resolve needs a report file', async () => {
    const b = (await d.db.query('select id from businesses')).rows[0].id;
    await d.db.query(
      "insert into action_trust (business_id, action_type, mode, clean_approvals) values ($1, 'merge', 'act_then_report', 30)",
      [b],
    );
    const o = await incidentOpen(d, {
      business: 'demo',
      action: 'merge',
      description: 'bad merge',
    });
    expect(
      (
        await d.db.query(
          "select mode, clean_approvals from action_trust where action_type = 'merge'",
        )
      ).rows[0],
    ).toEqual({ mode: 'ask_first', clean_approvals: 0 });
    expect((await d.db.query('select opened_by from incidents')).rows[0].opened_by).toBe('owner');
    expect((await incidentList(d, 'demo')).incidents).toHaveLength(1);

    const p = publisherDeps(d);
    const t = await prTicket(d);
    const a = await diffArtifact(d, p, t);
    await passReviews(d, a);
    const pr = await openPr(p);
    expect((await publish(p, mergeReq(t, a.id, pr, 'x'))).reason).toBe('frozen');

    await expect(incidentResolve(d, o.incident_id.slice(0, 8))).rejects.toMatchObject({
      code: 'report_required',
    });
    const f = join(mkdtempSync(join(tmpdir(), 'rep-')), 'report.md');
    writeFileSync(f, '# Cause and fix\n');
    const r = await incidentResolve(
      { ...d, dataDir: mkdtempSync(join(tmpdir(), 'data-')) },
      o.incident_id.slice(0, 8),
      f,
    );
    expect(r.resolved).toBe(true);
    expect(
      (await d.db.query('select kind from artifacts where id = $1', [r.report_artifact_id])).rows[0]
        .kind,
    ).toBe('report');
    expect((await incidentList(d, 'demo')).incidents).toHaveLength(0);
  });
});

describe('the harness records reads (run step 5)', () => {
  let s: SeatSetup;
  afterEach(async () => s?.deps.testDb.drop());

  it('upserts message_reads with the newest comment, or the empty string', async () => {
    s = await seatSetup();
    s.setSeat(['--print', 'RESULT: done', '--exit', '1']);
    const id = await s.createTicket();
    await s.deps.cp.addOwnerComment(id, 'note one');
    const c2 = await s.deps.cp.addOwnerComment(id, 'note two');
    await runOnce(s.deps, { business: 'demo', agent: 'engineer' });
    const row = (await s.deps.db.query('select * from message_reads where ticket_id = $1', [id]))
      .rows[0];
    expect(row).toMatchObject({ actor: 'engineer', last_read_message_id: c2.id });

    const id2 = await s.createTicket({ title: 'second' });
    await runOnce(s.deps, { business: 'demo', agent: 'engineer' });
    expect(
      (
        await s.deps.db.query(
          'select last_read_message_id from message_reads where ticket_id = $1',
          [id2],
        )
      ).rows[0].last_read_message_id,
    ).toBe('');
  });
});
