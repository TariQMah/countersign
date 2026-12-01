import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { AGENTS } from '../config/loader.js';
import { TEAMS } from '../db/entities.js';

export const UTILITY_KINDS = ['script', 'workflow', 'tool_wrapper', 'library'] as const;

/** card.yaml. Only side_effects: none is accepted in this document. */
export const cardSchema = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9_]{2,40}$/),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    kind: z.enum(UTILITY_KINDS),
    summary: z.string().min(1).max(160),
    tags: z.array(z.string().min(1)).max(5),
    side_effects: z.literal('none'),
    owner_agent: z.enum(AGENTS),
    team: z.enum(TEAMS),
    inputs: z.record(z.string(), z.unknown()),
    outputs: z.record(z.string(), z.unknown()),
    example: z.object({ input: z.unknown(), output: z.unknown() }).strict(),
  })
  .strict();
export type Card = z.infer<typeof cardSchema>;

/** The repository root that holds warehouse/ and dist/ (the service's working directory). */
export function warehouseRoot(): string {
  return process.env.WAREHOUSE_ROOT ?? process.cwd();
}

export const utilitiesDir = (root: string) => join(root, 'warehouse', 'utilities');

export interface LoadedCard {
  folder: string;
  card: Card;
}

/** Reads and validates every card; the error names the folder and the field. */
export function loadCards(root: string): LoadedCard[] {
  const dir = utilitiesDir(root);
  if (!existsSync(dir)) return [];
  const out: LoadedCard[] = [];
  for (const folder of readdirSync(dir, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    const p = join(dir, folder.name, 'card.yaml');
    if (!existsSync(p)) throw new Error(`warehouse/utilities/${folder.name}: no card.yaml`);
    const r = cardSchema.safeParse(parse(readFileSync(p, 'utf8')));
    if (!r.success)
      throw new Error(
        `warehouse/utilities/${folder.name}/card.yaml: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
      );
    if (r.data.name !== folder.name)
      throw new Error(
        `warehouse/utilities/${folder.name}/card.yaml: name ${r.data.name} does not match the folder`,
      );
    out.push({ folder: folder.name, card: r.data });
  }
  return out.sort((a, b) => a.card.name.localeCompare(b.card.name));
}

/** Lowercase words of letters and digits. */
export function words(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

/** The words a search or duplicate check reads from a card: name, summary and tags. */
export function cardWords(c: { name: string; summary?: string; tags?: string[] }): Set<string> {
  return new Set([...words(c.name), ...words(c.summary ?? ''), ...(c.tags ?? []).flatMap(words)]);
}
