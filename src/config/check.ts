import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { AGENTS, Config, ConfigError } from './loader.js';
import { CHECK_NAMES, type Catalog, type DataClass } from './schemas.js';

/** The data-class rule: reddit and personal data never go to a training or China-hosted model. */
export function modelAllowedFor(catalog: Catalog, model: string, dataClass: DataClass): boolean {
  const m = catalog.models[model];
  if (!m) return false;
  if (dataClass === 'none') return true;
  return !m.trains_on_inputs && !m.china_hosted;
}

const SEAT_NAME = /^[a-z][a-z0-9_-]*$/;
const REPO_KEY = /^[a-z][a-z0-9_-]*$/;

/**
 * countersign config check. Loads every file under config/ and throws a ConfigError naming the
 * failing file and key on the first rule that is false. Returns a summary when everything holds.
 */
export function checkConfig(config: Config): {
  ok: true;
  businesses: string[];
  ticket_types: number;
} {
  const platform = config.platform();
  const catalog = config.catalog();
  const seats = config.seats();
  config.tiers();
  const known = (m: string) => Boolean(catalog.models[m]);
  // audit.yaml models must be in the catalog.
  const audit = config.audit();
  for (const [key, m] of [
    ['auditor.model', audit.auditor.model],
    ['optimizer.model', audit.optimizer.model],
    ...(audit.shadow ? [['shadow.challenger.model', audit.shadow.challenger.model]] : []),
  ] as [string, string][])
    if (!known(m)) throw new ConfigError('config/audit.yaml', key, `unknown model ${m}`);

  const catalogFile = 'config/models.catalog.yaml';
  const roles = catalog.roles;
  for (const [key, list] of [
    ['roles.l1_order', roles.l1_order],
    ['roles.l3_order', roles.l3_order],
    ['roles.l2_model', [roles.l2_model]],
  ] as const)
    list.forEach((m, i) => {
      if (!known(m))
        throw new ConfigError(
          catalogFile,
          list.length > 1 || key.endsWith('order') ? `${key}.${i}` : key,
          `unknown model ${m}`,
        );
    });
  platform.fanout.default_worker_escalation.forEach((s, i) => {
    if (!known(s.model))
      throw new ConfigError(
        'config/platform.yaml',
        `fanout.default_worker_escalation.${i}.model`,
        `unknown model ${s.model}`,
      );
  });
  for (const name of Object.keys(seats))
    if (!SEAT_NAME.test(name))
      throw new ConfigError('config/seats.yaml', name, 'seat name is not well formed');

  const businesses = config.businesses();
  let ticketTypes = 0;
  for (const b of businesses) {
    const biz = config.business(b);
    if (biz.slug !== b)
      throw new ConfigError(
        `config/businesses/${b}/business.yaml`,
        'slug',
        `slug ${biz.slug} does not match the folder`,
      );
    if (existsSync(config.path('businesses', b, 'reddit.yaml'))) {
      const reddit = config.reddit(b);
      if (reddit.source !== 'manual')
        throw new ConfigError(
          `config/businesses/${b}/reddit.yaml`,
          'source',
          'only manual is implemented',
        );
    }
    config.ads(b); // validates ads.yaml when the business has one
    config.segments(b); // validates segments.yaml when the business has one
    const repos = config.repos(b);
    for (const key of Object.keys(repos))
      if (!REPO_KEY.test(key))
        throw new ConfigError(
          `config/businesses/${b}/repos.yaml`,
          key,
          'repo key is not well formed',
        );

    const owner = new Map<string, string>();
    for (const agent of AGENTS) {
      const file = config.agentFilePath(b, agent, 'models.yaml');
      const label = file ? config.label(file) : `config/agents/${agent}/models.yaml`;
      const types = config.agentModels(b, agent);
      config.tools(b, agent);
      for (const [name, t] of Object.entries(types)) {
        ticketTypes++;
        const prev = owner.get(name);
        if (prev)
          throw new ConfigError(
            label,
            name,
            `ticket type ${name} is also defined by agent ${prev}`,
          );
        owner.set(name, agent);
        t.checks.forEach((c, i) => {
          if (!(CHECK_NAMES as readonly string[]).includes(c))
            throw new ConfigError(label, `${name}.checks.${i}`, `unknown check ${c}`);
        });
        for (const [call, def] of Object.entries(t.calls ?? {}))
          def.escalation.forEach((s, i) => {
            const key = `${name}.calls.${call}.escalation.${i}.model`;
            if (!known(s.model)) throw new ConfigError(label, key, `unknown model ${s.model}`);
            if (!modelAllowedFor(catalog, s.model, t.data_class))
              throw new ConfigError(
                label,
                key,
                `model ${s.model} is not allowed for data_class ${t.data_class}`,
              );
          });
        (t.escalation ?? []).forEach((s, i) => {
          if (!SEAT_NAME.test(s.seat))
            throw new ConfigError(
              label,
              `${name}.escalation.${i}.seat`,
              `seat reference ${s.seat} is not well formed`,
            );
        });
      }
      const notesPath = config.path('businesses', b, 'agents', agent, 'notes.md');
      let notes: string | null;
      try {
        notes = readFileSync(notesPath, 'utf8');
      } catch {
        notes = null;
      }
      if (notes !== null) {
        const lines = notes.replace(/\n$/, '').split('\n').length;
        if (lines > platform.notes_max_lines)
          throw new ConfigError(
            config.label(notesPath),
            '',
            `has ${lines} lines; notes_max_lines is ${platform.notes_max_lines}`,
          );
      }
    }
  }
  // Template notes.md files are not allowed: notes exist only in the business overlay.
  for (const agent of AGENTS) {
    let files: string[];
    try {
      files = readdirSync(config.path('agents', agent));
    } catch {
      files = [];
    }
    if (files.includes('notes.md'))
      throw new ConfigError(
        `config/agents/${agent}/notes.md`,
        '',
        'notes.md exists only in the business overlay',
      );
  }
  return { ok: true, businesses, ticket_types: ticketTypes };
}

/** Runs the check at process start; on failure prints the failing path and exits with code 1. */
export function checkConfigOrExit(config: Config): void {
  try {
    checkConfig(config);
  } catch (e) {
    const detail = e instanceof ConfigError ? e.message : (e as Error).message;
    process.stderr.write(JSON.stringify({ error: 'config_invalid', detail }) + '\n');
    process.exit(1);
  }
}
