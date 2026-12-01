import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parse } from 'yaml';
import type { z } from 'zod';
import {
  agentModelsSchema,
  catalogSchema,
  redditSchema,
  type RedditConfig,
  adsSchema,
  type AdsConfig,
  segmentsSchema,
  type SegmentsConfig,
  auditSchema,
  type AuditConfig,
  toolsSchema,
  type Catalog,
  type ToolsConfig,
  businessSchema,
  platformSchema,
  reposSchema,
  seatsSchema,
  tiersSchema,
  type BusinessConfig,
  type PlatformConfig,
  type ReposConfig,
  type SeatsConfig,
  type TicketTypeConfig,
  type TiersConfig,
} from './schemas.js';

/** The repository's config/ folder, for both src/ and dist/ builds. */
export const DEFAULT_CONFIG_DIR = join(import.meta.dirname, '..', '..', 'config');

export const AGENTS = ['engineer', 'growth', 'chief'] as const;
export type AgentName = (typeof AGENTS)[number];

/** Raised when a config file is missing or does not match its schema. Names the file and the key. */
export class ConfigError extends Error {
  readonly code = 'config_invalid';
  constructor(
    readonly file: string,
    readonly key: string,
    detail: string,
  ) {
    super(`${file}${key ? ` at ${key}` : ''}: ${detail}`);
    this.name = 'ConfigError';
  }
}

export function parseFile<S extends z.ZodTypeAny>(
  path: string,
  schema: S,
  label = path,
): z.infer<S> {
  if (!existsSync(path)) throw new ConfigError(label, '', 'file not found');
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8'));
  } catch (e) {
    throw new ConfigError(label, '', `invalid YAML: ${(e as Error).message}`);
  }
  const r = schema.safeParse(raw);
  if (!r.success) {
    const issue = r.error.issues[0];
    throw new ConfigError(label, issue.path.join('.'), issue.message);
  }
  return r.data;
}

/** Loads and caches every config file under one config directory. */
export class Config {
  private readonly cache = new Map<string, unknown>();

  constructor(readonly dir: string = DEFAULT_CONFIG_DIR) {}

  private cached<T>(key: string, load: () => T): T {
    if (!this.cache.has(key)) this.cache.set(key, load());
    return this.cache.get(key) as T;
  }

  path(...parts: string[]): string {
    return join(this.dir, ...parts);
  }

  label(path: string): string {
    return 'config/' + relative(this.dir, path);
  }

  private load<S extends z.ZodTypeAny>(rel: string, schema: S): z.infer<S> {
    const p = this.path(rel);
    return this.cached(rel, () => parseFile(p, schema, this.label(p)));
  }

  platform(): PlatformConfig {
    return this.load('platform.yaml', platformSchema);
  }
  tiers(): TiersConfig {
    return this.load('tiers.yaml', tiersSchema);
  }
  catalog(): Catalog {
    return this.load('models.catalog.yaml', catalogSchema);
  }
  seats(): SeatsConfig {
    return this.load('seats.yaml', seatsSchema);
  }
  business(slug: string): BusinessConfig {
    return this.load(`businesses/${slug}/business.yaml`, businessSchema);
  }
  repos(slug: string): ReposConfig {
    return this.load(`businesses/${slug}/repos.yaml`, reposSchema);
  }

  /**
   * Resolves an agent file by the loading rule: the business overlay
   * replaces the template with the same relative path. Returns null if neither exists.
   */
  agentFilePath(business: string, agent: string, rel: string): string | null {
    const overlay = this.path('businesses', business, 'agents', agent, rel);
    if (existsSync(overlay)) return overlay;
    const template = this.path('agents', agent, rel);
    if (existsSync(template)) return template;
    return null;
  }

  agentFile(business: string, agent: string, rel: string): string | null {
    const p = this.agentFilePath(business, agent, rel);
    return p ? readFileSync(p, 'utf8') : null;
  }

  agentModels(business: string, agent: string): Record<string, TicketTypeConfig> {
    return this.cached(`models:${business}:${agent}`, () => {
      const p = this.agentFilePath(business, agent, 'models.yaml');
      if (!p) return {};
      return parseFile(p, agentModelsSchema, this.label(p));
    });
  }

  tools(business: string, agent: string): ToolsConfig | null {
    return this.cached(`tools:${business}:${agent}`, () => {
      const p = this.agentFilePath(business, agent, 'tools.yaml');
      return p ? parseFile(p, toolsSchema, this.label(p)) : null;
    });
  }

  /** Business slugs: the folders under config/businesses/. */
  businesses(): string[] {
    const dir = this.path('businesses');
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  }

  /** The ticket type and its owning agent, searching every agent of the business. */
  ticketType(business: string, type: string): { agent: string; config: TicketTypeConfig } | null {
    for (const agent of AGENTS) {
      const t = this.agentModels(business, agent)[type];
      if (t) return { agent, config: t };
    }
    return null;
  }

  reddit(slug: string): RedditConfig {
    return this.load(`businesses/${slug}/reddit.yaml`, redditSchema);
  }

  /** config/audit.yaml. */
  audit(): AuditConfig {
    return this.load('audit.yaml', auditSchema);
  }

  /** config/businesses/<slug>/segments.yaml, or null when the business has none. */
  segments(slug: string): SegmentsConfig | null {
    if (!existsSync(this.path('businesses', slug, 'segments.yaml'))) return null;
    return this.load(`businesses/${slug}/segments.yaml`, segmentsSchema);
  }

  /** config/businesses/<slug>/ads.yaml, or null when the business has none. */
  ads(slug: string): AdsConfig | null {
    if (!existsSync(this.path('businesses', slug, 'ads.yaml'))) return null;
    return this.load(`businesses/${slug}/ads.yaml`, adsSchema);
  }

  /** Lines of config/injection_stoplist.txt. */
  injectionStoplist(): string[] {
    const p = this.path('injection_stoplist.txt');
    if (!existsSync(p)) return [];
    return readFileSync(p, 'utf8')
      .split('\n')
      .map((l) => l.trim().toLowerCase())
      .filter(Boolean);
  }

  /** A fixed prompt template from config/prompts/. */
  prompt(name: string): string {
    const p = this.path('prompts', name);
    if (!existsSync(p)) throw new ConfigError(this.label(p), '', 'file not found');
    return readFileSync(p, 'utf8');
  }

  businessFile(business: string, rel: string): string | null {
    const p = this.path('businesses', business, rel);
    return existsSync(p) ? readFileSync(p, 'utf8') : null;
  }
}
