import { createHmac } from 'node:crypto';
import type { SegmentsConfig } from '../../config/schemas.js';
import { D1Client } from '../../ledger/d1.js';

export interface Recipient {
  email: string;
  email_hash: string;
}

interface WaitlistRow {
  email: string;
  email_hash: string;
  optin: number | string;
  pricing_option: string | null;
  created_at: string;
  unsubscribed_at: string | null;
}

/**
 * The recipients of each segment: waitlist rows with optin = 1 and unsubscribed_at null
 * that also satisfy the segment's keys. Reads the business's D1 database.
 */
export async function resolveSegments(
  d1: { token: string; accountId: string; apiUrl?: string; fetch?: typeof fetch },
  databaseId: string,
  segments: SegmentsConfig['segments'],
  names: string[],
  now: Date,
): Promise<Map<string, Recipient[]>> {
  const client = new D1Client({ ...d1, databaseId });
  const rows = await client.query<WaitlistRow>(
    'select email, email_hash, optin, pricing_option, created_at, unsubscribed_at from waitlist where optin = 1 and unsubscribed_at is null',
  );
  const live = rows.filter((r) => Number(r.optin) === 1 && !r.unsubscribed_at);
  const out = new Map<string, Recipient[]>();
  for (const name of names) {
    const def = segments[name];
    const match = live.filter((r) => {
      if (def.pricing_option_in && !def.pricing_option_in.includes(r.pricing_option ?? ''))
        return false;
      if (def.signed_up_within_days !== undefined) {
        const since = now.getTime() - def.signed_up_within_days * 86_400_000;
        if (!(Date.parse(r.created_at) >= since)) return false;
      }
      return true;
    });
    out.set(
      name,
      match
        .map((r) => ({ email: r.email, email_hash: r.email_hash }))
        .sort((a, b) => a.email_hash.localeCompare(b.email_hash)),
    );
  }
  return out;
}

/** <landing_url>/u?e=<email_hash>&s=<signature>: hex HMAC-SHA256 of the hash. */
export function unsubscribeUrl(landingUrl: string, key: string, emailHash: string): string {
  const s = createHmac('sha256', key).update(emailHash).digest('hex');
  return `${landingUrl.replace(/\/+$/, '')}/u?e=${emailHash}&s=${s}`;
}
