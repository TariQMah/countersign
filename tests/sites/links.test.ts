import { describe, expect, it } from 'vitest';
import { Config } from '../../src/config/loader.js';
import { taggedLink } from '../../src/sites/links.js';

describe('tagged links', () => {
  const config = new Config();
  it('reddit_ads, launch-1, v1', () => {
    expect(
      taggedLink(config, {
        business: 'demo',
        source: 'reddit_ads',
        campaign: 'launch-1',
        content: 'v1',
      }),
    ).toBe(
      'https://example.com?utm_source=reddit_ads&utm_medium=paid&utm_campaign=launch-1&utm_content=v1',
    );
  });
  it('mediums, paths and slug rules', () => {
    expect(
      taggedLink(config, {
        business: 'demo',
        source: 'reddit',
        campaign: 'reddit-saas',
        content: 'abc12345',
        path: '/pricing',
      }),
    ).toBe(
      'https://example.com/pricing?utm_source=reddit&utm_medium=community&utm_campaign=reddit-saas&utm_content=abc12345',
    );
    expect(
      taggedLink(config, { business: 'demo', source: 'email', campaign: 'c', content: 'd' }),
    ).toContain('utm_medium=email');
    expect(() =>
      taggedLink(config, { business: 'demo', source: 'other', campaign: 'Bad_Slug', content: 'x' }),
    ).toThrow();
    expect(() =>
      taggedLink(config, {
        business: 'demo',
        source: 'other',
        campaign: 'a'.repeat(41),
        content: 'x',
      }),
    ).toThrow();
  });
});
