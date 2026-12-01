import type { Config } from '../config/loader.js';
import { PlatformError } from '../errors.js';

export const LINK_SOURCES = ['reddit', 'reddit_ads', 'email', 'other'] as const;
export type LinkSource = (typeof LINK_SOURCES)[number];

/** The medium is fixed by the source. */
export const MEDIUM: Record<LinkSource, string> = {
  reddit: 'community',
  reddit_ads: 'paid',
  email: 'email',
  other: 'other',
};

const SLUG = /^[a-z0-9-]{1,40}$/;

/** <landing_url><path>?utm_source=…&utm_medium=…&utm_campaign=…&utm_content=… */
export function taggedLink(
  config: Config,
  o: { business: string; source: LinkSource; campaign: string; content: string; path?: string },
): string {
  if (!LINK_SOURCES.includes(o.source))
    throw new PlatformError('bad_source', `source must be one of ${LINK_SOURCES.join(', ')}`);
  if (!SLUG.test(o.campaign))
    throw new PlatformError('bad_slug', 'campaign must match [a-z0-9-]{1,40}');
  if (!SLUG.test(o.content))
    throw new PlatformError('bad_slug', 'content must match [a-z0-9-]{1,40}');
  const path = o.path ?? '';
  if (path && !path.startsWith('/')) throw new PlatformError('bad_path', 'path must start with /');
  const base = config.business(o.business).landing_url;
  return `${base}${path}?utm_source=${o.source}&utm_medium=${MEDIUM[o.source]}&utm_campaign=${o.campaign}&utm_content=${o.content}`;
}
