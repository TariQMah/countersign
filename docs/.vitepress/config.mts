import { defineConfig, type HeadConfig } from 'vitepress';
import { withMermaid } from 'vitepress-plugin-mermaid';

const repo = 'https://github.com/mhashirhassan22/countersign';
const hostname = 'https://mhashirhassan22.github.io';
const base = '/countersign/';
const siteUrl = hostname + base;
const title = 'Countersign';
const description =
  'Self-hosted control layer for AI agent teams: every merge, email, deploy and ad dollar is reviewed by models from another vendor, gated, and cost-capped before it happens.';

const jsonLd = {
  '@context': 'https://schema.org',
  '@type': 'SoftwareSourceCode',
  name: title,
  description,
  url: siteUrl,
  codeRepository: repo,
  programmingLanguage: 'TypeScript',
  runtimePlatform: 'Node.js',
  license: 'https://opensource.org/licenses/MIT',
  keywords:
    'AI agents, multi-agent, LLM gateway, human in the loop, AI code review, agent guardrails, LLM cost control, autonomous agents, Paperclip',
};

export default withMermaid(
  defineConfig({
    lang: 'en-GB',
    title,
    titleTemplate: ':title · Countersign',
    description,
    base,
    cleanUrls: true,
    lastUpdated: true,
    srcExclude: ['README.md', 'bakeoffs/**', 'node_modules/**'],
    sitemap: { hostname: siteUrl },
    head: [
      ['link', { rel: 'icon', type: 'image/svg+xml', href: `${base}logo.svg` }],
      ['meta', { name: 'theme-color', content: '#1f6f5c' }],
      ['meta', { property: 'og:type', content: 'website' }],
      ['meta', { property: 'og:site_name', content: title }],
      ['meta', { property: 'og:image', content: `${siteUrl}og.png` }],
      ['meta', { property: 'og:image:width', content: '1200' }],
      ['meta', { property: 'og:image:height', content: '630' }],
      ['meta', { name: 'twitter:card', content: 'summary_large_image' }],
      ['meta', { name: 'twitter:image', content: `${siteUrl}og.png` }],
      ['script', { type: 'application/ld+json' }, JSON.stringify(jsonLd)],
    ],
    transformHead({ pageData }) {
      const path = pageData.relativePath.replace(/(index)?\.md$/, '');
      const url = siteUrl + path;
      const pageTitle = pageData.frontmatter.title ?? pageData.title ?? title;
      const pageDescription = pageData.frontmatter.description ?? description;
      const head: HeadConfig[] = [
        ['link', { rel: 'canonical', href: url }],
        ['meta', { property: 'og:url', content: url }],
        ['meta', { property: 'og:title', content: pageTitle }],
        ['meta', { property: 'og:description', content: pageDescription }],
        ['meta', { name: 'twitter:title', content: pageTitle }],
        ['meta', { name: 'twitter:description', content: pageDescription }],
      ];
      return head;
    },
    themeConfig: {
      logo: '/logo.svg',
      nav: [
        { text: 'Get started', link: '/getting-started' },
        { text: 'Concepts', link: '/concepts/review-ladder' },
        { text: 'Guides', link: '/guides/deploy' },
        { text: 'Reference', link: '/reference/cli' },
        { text: 'vs Paperclip', link: '/comparison' },
        { text: 'Blog', link: '/blog/why-agents-shouldnt-hold-the-keys' },
        {
          text: 'Changelog',
          link: `${repo}/blob/main/CHANGELOG.md`,
        },
      ],
      sidebar: [
        {
          text: 'Introduction',
          items: [
            { text: 'Getting started', link: '/getting-started' },
            { text: 'Architecture', link: '/architecture' },
            { text: 'Countersign and Paperclip', link: '/comparison' },
          ],
        },
        {
          text: 'Blog',
          items: [
            {
              text: "Why your agents shouldn't hold the keys",
              link: '/blog/why-agents-shouldnt-hold-the-keys',
            },
          ],
        },
        {
          text: 'Concepts',
          items: [
            { text: 'The review ladder', link: '/concepts/review-ladder' },
            { text: 'The publish gate', link: '/concepts/publish-gate' },
            { text: 'Models and cost', link: '/concepts/models-and-cost' },
            { text: 'Agents, tickets and runs', link: '/concepts/agents-and-tickets' },
            { text: 'Built-in workflows', link: '/concepts/workflows' },
            { text: 'The utility warehouse', link: '/concepts/warehouse' },
            { text: 'Audit and tuning', link: '/concepts/audit-and-tuning' },
          ],
        },
        {
          text: 'Guides',
          items: [
            { text: 'Deploying to a server', link: '/guides/deploy' },
            { text: 'Production checklist', link: '/guides/production-checklist' },
            { text: 'Adding a business', link: '/guides/new-business' },
            { text: 'Using Paperclip', link: '/guides/paperclip' },
            { text: 'Coding seats', link: '/guides/coding-seats' },
            { text: 'Waitlist site', link: '/guides/waitlist' },
          ],
        },
        {
          text: 'Reference',
          items: [
            { text: 'CLI', link: '/reference/cli' },
            { text: 'Configuration', link: '/reference/configuration' },
            { text: 'Decision records', link: '/adr/README' },
          ],
        },
      ],
      socialLinks: [{ icon: 'github', link: repo }],
      editLink: {
        pattern: `${repo}/edit/main/docs/:path`,
        text: 'Edit this page on GitHub',
      },
      search: { provider: 'local' },
      outline: { level: [2, 3] },
      footer: {
        message: 'Released under the MIT licence.',
        copyright: 'Copyright © 2026 The Countersign Authors',
      },
    },
    mermaid: { theme: 'neutral' },
  }),
);
