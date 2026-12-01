import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  emailHash,
  getUnsubscribe,
  postEvent,
  postPricing,
  postWaitlist,
  unsubscribeSignature,
  type Env,
} from '../../sites/waitlist/src/handlers.js';
import { MemoryStore } from '../../sites/waitlist/src/store.js';
import { Config } from '../../src/config/loader.js';
import { parseWaitlistMd, renderWaitlistPage } from '../../src/sites/waitlist-page.js';

const env: Env = {
  PRICING_OPTIONS: ['$0', '$10', '$25', '$50 or more'],
  UNSUBSCRIBE_HMAC_KEY: 'k'.repeat(64),
  now: () => '2026-12-01T10:00:00.000Z',
};
const utm = {
  utm_source: 'reddit',
  utm_medium: 'community',
  utm_campaign: 'reddit-saas',
  utm_content: 'abc12345',
};

describe('waitlist endpoints', () => {
  it('the same address twice in different letter case gives one row and one signup event', async () => {
    const s = new MemoryStore();
    expect(
      (await postWaitlist(s, env, { email: 'Jane@Example.com', optin: true, utm, website: '' }))
        .body,
    ).toEqual({ ok: true });
    expect(
      (await postWaitlist(s, env, { email: ' jane@EXAMPLE.com ', optin: false, utm, website: '' }))
        .body,
    ).toEqual({ ok: true });
    expect(s.waitlist).toHaveLength(1);
    expect(s.waitlist[0]).toMatchObject({ email: 'jane@example.com', optin: 1, ...utm });
    expect(s.waitlist[0].email_hash).toBe(await emailHash('jane@example.com'));
    expect(s.events.filter((e) => e.name === 'signup')).toHaveLength(1);
  });

  it('a filled website field gives ok with no row; an invalid address gives 400', async () => {
    const s = new MemoryStore();
    expect(
      await postWaitlist(s, env, { email: 'bot@example.com', website: 'http://spam' }),
    ).toEqual({ status: 200, body: { ok: true } });
    expect(s.waitlist).toHaveLength(0);
    expect((await postWaitlist(s, env, { email: 'not-an-email' })).status).toBe(400);
    expect((await postWaitlist(s, env, { email: `${'a'.repeat(250)}@x.io` })).status).toBe(400);
  });

  it('pricing twice counts one pricing_answer; an unknown option gives 400', async () => {
    const s = new MemoryStore();
    await postWaitlist(s, env, { email: 'a@example.com', optin: true, utm });
    expect((await postPricing(s, env, { email: 'a@example.com', option: '$25' })).status).toBe(200);
    expect((await postPricing(s, env, { email: 'a@example.com', option: '$10' })).status).toBe(200);
    const answers = s.events.filter((e) => e.name === 'pricing_answer');
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ value: '$25', utm_campaign: 'reddit-saas' });
    expect(s.waitlist[0].pricing_option).toBe('$10');
    expect((await postPricing(s, env, { email: 'a@example.com', option: '$999' })).status).toBe(
      400,
    );
    expect((await postPricing(s, env, { email: 'nobody@example.com', option: '$10' })).status).toBe(
      400,
    );
  });

  it('unsubscribe with a valid signature sets unsubscribed_at; a wrong one gives 400', async () => {
    const s = new MemoryStore();
    await postWaitlist(s, env, { email: 'a@example.com', optin: true });
    const hash = await emailHash('a@example.com');
    const sig = await unsubscribeSignature(env.UNSUBSCRIBE_HMAC_KEY, hash);
    const r = await getUnsubscribe(s, env, new URLSearchParams({ e: hash, s: sig }));
    expect(r.status).toBe(200);
    expect(r.html).toContain('You are unsubscribed.');
    expect(s.waitlist[0].unsubscribed_at).toBe(env.now());
    expect(s.events.some((e) => e.name === 'unsubscribe')).toBe(true);
    expect(
      (await getUnsubscribe(s, env, new URLSearchParams({ e: hash, s: 'f'.repeat(64) }))).status,
    ).toBe(400);
  });

  it('events: page_view and deposit_click only', async () => {
    const s = new MemoryStore();
    expect((await postEvent(s, env, { name: 'page_view', utm })).status).toBe(200);
    expect((await postEvent(s, env, { name: 'signup' })).status).toBe(400);
    expect(s.events).toHaveLength(1);
  });
});

describe('page build', () => {
  it('renders the copy, the consent checkbox, the pricing question and escapes HTML', () => {
    const config = new Config();
    const copy = parseWaitlistMd(readFileSync(config.path('businesses/demo/waitlist.md'), 'utf8'));
    const html = renderWaitlistPage(
      { ...copy, headline: 'Fast <b>&</b> calm' },
      config.business('demo'),
    );
    expect(html).toContain('Fast &lt;b&gt;&amp;&lt;/b&gt; calm');
    expect(html).toContain(`<input type="checkbox" name="optin"> ${copy.consent_text}`);
    expect(html).toContain('What would you pay per month?');
    expect(html).toContain('value="$50 or more"');
    expect(html).toContain("name: 'page_view'");
    expect(html).not.toContain('id="deposit-button"');
    expect(
      renderWaitlistPage(copy, {
        ...config.business('demo'),
        deposit_url: 'https://example.com/pay',
      }),
    ).toContain('id="deposit-button"');
  });
});
