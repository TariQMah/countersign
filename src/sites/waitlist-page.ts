import { parse } from 'yaml';
import { z } from 'zod';
import type { BusinessConfig } from '../config/schemas.js';
import { PlatformError } from '../errors.js';

export const waitlistSchema = z
  .object({
    headline: z.string().min(1),
    subhead: z.string().min(1),
    cta: z.string().min(1),
    consent_text: z.string().min(1),
    bullets: z.array(z.string().min(1)).default([]),
  })
  .strict();
export type WaitlistCopy = z.infer<typeof waitlistSchema>;

/** Reads the front-matter block of waitlist.md. */
export function parseWaitlistMd(text: string): WaitlistCopy {
  const m = /^---\n([\s\S]*?)\n---/.exec(text.replace(/\r\n/g, '\n'));
  if (!m)
    throw new PlatformError('bad_waitlist', 'waitlist.md must start with a front-matter block');
  const r = waitlistSchema.safeParse(parse(m[1]));
  if (!r.success)
    throw new PlatformError(
      'bad_waitlist',
      `waitlist.md ${r.error.issues[0].path.join('.')}: ${r.error.issues[0].message}`,
    );
  return r.data;
}

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

/** Renders sites/waitlist/public/index.html for one business. */
export function renderWaitlistPage(copy: WaitlistCopy, business: BusinessConfig): string {
  const options = business.pricing_question.options
    .map(
      (o, i) =>
        `<label><input type="radio" name="option" value="${esc(o)}"${i === 0 ? ' required' : ''}> ${esc(o)}</label>`,
    )
    .join('\n          ');
  const deposit = business.deposit_url
    ? `<div id="deposit" hidden><button type="button" id="deposit-button">Reserve with a deposit</button></div>`
    : '';
  const config = JSON.stringify({ depositUrl: business.deposit_url });
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(business.name)} | ${esc(copy.headline)}</title>
  <style>
    :root { color-scheme: light dark; --fg: #111; --bg: #fff; --muted: #555; --accent: #2b59c3; }
    @media (prefers-color-scheme: dark) { :root { --fg: #eee; --bg: #111; --muted: #aaa; --accent: #7fa2ff; } }
    body { margin: 0; font: 17px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); }
    main { max-width: 34rem; margin: 0 auto; padding: 3rem 1rem; }
    h1 { font-size: 2rem; line-height: 1.2; margin: 0 0 .75rem; }
    p.sub { color: var(--muted); margin: 0 0 1.5rem; }
    ul { padding-left: 1.2rem; margin: 0 0 2rem; }
    input[type=email] { width: 100%; box-sizing: border-box; padding: .7rem; font: inherit; margin-bottom: .75rem; }
    button { padding: .7rem 1.2rem; font: inherit; background: var(--accent); color: #fff; border: 0; border-radius: .4rem; cursor: pointer; }
    label { display: block; margin: .4rem 0; }
    .hp { position: absolute; left: -10000px; }
    .note { color: var(--muted); font-size: .9rem; }
  </style>
</head>
<body>
  <main>
    <h1>${esc(copy.headline)}</h1>
    <p class="sub">${esc(copy.subhead)}</p>
    <ul>
      ${copy.bullets.map((b) => `<li>${esc(b)}</li>`).join('\n      ')}
    </ul>
    <form id="signup">
      <input type="email" name="email" required maxlength="254" placeholder="you@example.com" aria-label="Email">
      <div class="hp" aria-hidden="true"><input type="text" name="website" tabindex="-1" autocomplete="off"></div>
      <label><input type="checkbox" name="optin"> ${esc(copy.consent_text)}</label>
      <button type="submit">${esc(copy.cta)}</button>
      <p class="note" id="signup-status" role="status"></p>
    </form>
    <form id="pricing" hidden>
      <p>${esc(business.pricing_question.text)}</p>
          ${options}
      <button type="submit">Send</button>
      <p class="note" id="pricing-status" role="status"></p>
    </form>
    ${deposit}
  </main>
  <script>
    (function () {
      var cfg = ${config};
      var q = new URLSearchParams(location.search);
      var utm = {};
      ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content'].forEach(function (k) { utm[k] = q.get(k) || ''; });
      var email = '';
      function post(path, body) {
        return fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      }
      post('/api/event', { name: 'page_view', utm: utm });
      document.getElementById('signup').addEventListener('submit', function (e) {
        e.preventDefault();
        var f = e.target;
        email = f.email.value;
        post('/api/waitlist', { email: email, optin: f.optin.checked, utm: utm, website: f.website.value }).then(function (r) {
          if (!r.ok) { document.getElementById('signup-status').textContent = 'Please check the address.'; return; }
          f.hidden = true;
          document.getElementById('pricing').hidden = false;
        });
      });
      document.getElementById('pricing').addEventListener('submit', function (e) {
        e.preventDefault();
        var picked = e.target.querySelector('input[name=option]:checked');
        if (!picked) return;
        post('/api/pricing', { email: email, option: picked.value, utm: utm }).then(function () {
          e.target.hidden = true;
          var d = document.getElementById('deposit');
          if (d) d.hidden = false;
          else document.querySelector('main').insertAdjacentHTML('beforeend', '<p>Thank you. You are on the list.</p>');
        });
      });
      var dep = document.getElementById('deposit-button');
      if (dep) dep.addEventListener('click', function () {
        post('/api/event', { name: 'deposit_click', utm: utm }).finally(function () { location.href = cfg.depositUrl; });
      });
    })();
  </script>
</body>
</html>
`;
}
