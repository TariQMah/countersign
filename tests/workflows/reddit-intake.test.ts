import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleCommand } from '../../src/notifier/commands.js';
import { addThread, ManualRedditSource } from '../../src/workflows/reddit/source.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

describe('thread intake', () => {
  let d: TestDeps;
  beforeEach(async () => {
    d = await makeDeps();
  });
  afterEach(async () => d.testDb.drop());

  const URL = 'https://www.reddit.com/r/SaaS/comments/abc123/how_do_you_price/';

  it('non-Reddit URL, unconfigured subreddit, a valid thread and the same thread again', async () => {
    expect((await addThread(d, 'demo', 'https://example.com/post', 'x')).reply).toBe(
      'not a reddit thread url',
    );
    expect(
      (await addThread(d, 'demo', 'https://reddit.com/r/startups/comments/x/y/', 'x')).reply,
    ).toBe('subreddit not configured');
    expect((await addThread(d, 'demo', URL, 'How do you price a B2B tool?')).added).toBe(true);
    expect((await addThread(d, 'demo', URL, 'again')).reply).toBe('already added');
    expect((await d.db.query('select count(*)::int as n from reddit_inbox')).rows[0].n).toBe(1);
  });

  it('cuts the text to 20,000 characters; /thread reads the lines after the command', async () => {
    expect(await handleCommand(d, `/thread demo ${URL}\n${'x'.repeat(25_000)}`)).toMatch(
      /^added [0-9a-f]{8} from r\/SaaS$/,
    );
    expect((await d.db.query('select length(pasted_text) as n from reddit_inbox')).rows[0].n).toBe(
      20_000,
    );
    const items = await new ManualRedditSource(d).fetchNew('demo');
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ url: URL, subreddit: 'SaaS' });
  });
});
