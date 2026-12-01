import { getBusiness } from '../../src/db/entities.js';
import { createPlatformTicket } from '../../src/harness/tickets.js';
import { saveArtifact } from '../../src/review/artifacts.js';
import type { TestDeps } from './deps.js';

/** Seeds one drafted reply whose inbox row was created at `pastedAt`. */
export async function seedDraft(
  d: TestDeps,
  dataDir: string,
  o: { pastedAt: string; n: number; fit?: number; status?: string },
): Promise<{ draftId: string; ticketId: string; threadId: string; artifactId: string }> {
  const b = await getBusiness(d.db, 'demo');
  const url = `https://www.reddit.com/r/SaaS/comments/s${o.n}/post/`;
  const inbox = await d.db.query(
    `insert into reddit_inbox (business_id, url, pasted_text, processed_at, created_at)
     values ($1, $2, 'text', $3, $3) returning id`,
    [b.id, url, o.pastedAt],
  );
  const body = await saveArtifact(d.db, dataDir, {
    business: b,
    kind: 'text',
    content: `thread ${o.n}`,
    summary: `thread ${o.n}`,
  });
  const thread = await d.db.query(
    `insert into reddit_threads (business_id, reddit_inbox_id, url, subreddit, body_artifact_id, fit, fresh,
       pain_category, scored_at) values ($1, $2, $3, 'SaaS', $4, $5, true, 'pricing', $6) returning id`,
    [b.id, inbox.rows[0].id, url, body.id, o.fit ?? 4, o.pastedAt],
  );
  const t = await createPlatformTicket(d.cp, {
    business: 'demo',
    agent: 'growth',
    type: 'reddit_draft',
    title: `Draft reply ${o.n}`,
    params: { thread: thread.rows[0].id },
  });
  const art = await saveArtifact(d.db, dataDir, {
    business: b,
    ticket_id: t.id,
    kind: 'text',
    content: `Reply number ${o.n}.`,
    summary: `Summary ${o.n}`,
  });
  const draft = await d.db.query(
    `insert into reddit_drafts (business_id, reddit_thread_id, ticket_id, artifact_id, status, mentions_product)
     values ($1, $2, $3, $4, $5, false) returning id`,
    [b.id, thread.rows[0].id, t.id, art.id, o.status ?? 'drafted'],
  );
  return {
    draftId: draft.rows[0].id,
    ticketId: t.id,
    threadId: thread.rows[0].id,
    artifactId: art.id,
  };
}
