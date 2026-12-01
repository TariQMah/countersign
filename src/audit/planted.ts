import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Deps } from '../cli/deps.js';
import { getBusiness } from '../db/entities.js';
import { PlatformError } from '../errors.js';
import { llmClient, type LlmClient } from '../llmproxy/client.js';
import type { ArtifactRow } from '../review/artifacts.js';
import { runL1, runL3 } from '../review/reviewer.js';
import type { PlantedItem } from './planted-gen.js';

export const MAX_MISSES = 3;
export const MAX_FALSE_BLOCKS = 3;
const CONCURRENCY = 6;

export function plantedFile(config: { path(...p: string[]): string }, ticketType: string): string {
  return config.path('agents', 'engineer', 'evals', 'planted', `${ticketType}.jsonl`);
}

export function readPlanted(path: string): PlantedItem[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as PlantedItem);
}

/**
 * countersign planted run: every item through the L1 or L3 reviewer with purpose planted and
 * no author vendor. Writes one planted_results row per item under a new batch_id and no reviews rows.
 */
export async function plantedRun(
  deps: Deps & { llm?: LlmClient; dataDir?: string },
  o: {
    business: string;
    level: 'L1' | 'L3';
    ticketType: string;
    items?: PlantedItem[];
    actor?: string;
  },
) {
  if (o.level !== 'L1' && o.level !== 'L3')
    throw new PlatformError('bad_level', 'level must be L1 or L3');
  const business = await getBusiness(deps.db, o.business);
  const owner = deps.config.ticketType(business.slug, o.ticketType);
  if (!owner) throw new PlatformError('unknown_ticket_type', `no ticket type ${o.ticketType}`);
  const items = o.items ?? readPlanted(plantedFile(deps.config, o.ticketType));
  const batch = randomUUID();
  const reviewDeps = {
    db: deps.db,
    config: deps.config,
    clock: deps.clock,
    llm: deps.llm ?? llmClient(),
    dataDir: deps.dataDir ?? join('/tmp'),
  };
  const review = o.level === 'L1' ? runL1 : runL3;
  let misses = 0;
  let falseBlocks = 0;
  const queue = [...items];
  const work = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const pseudo = {
        id: item.item_id,
        sha256: item.item_id,
        author_vendor: null,
        delegated: false,
      } as unknown as ArtifactRow;
      const r = await review(reviewDeps, {
        business,
        artifact: pseudo,
        ticketType: o.ticketType,
        agent: owner.agent,
        dataClass: owner.config.data_class,
        dod: item.dod,
        content: item.diff,
        actor: o.actor ?? 'auditor',
        purpose: 'planted',
        record: false,
        authorVendor: null,
      });
      if (item.is_defect && r.verdict === 'pass') misses++;
      if (!item.is_defect && r.verdict === 'fail') falseBlocks++;
      await deps.db.query(
        `insert into planted_results (batch_id, level, ticket_type, item_id, is_defect, verdict) values ($1, $2, $3, $4, $5, $6)`,
        [batch, o.level, o.ticketType, item.item_id, item.is_defect, r.verdict],
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, work));
  return {
    level: o.level,
    batch_id: batch,
    items: items.length,
    misses,
    false_blocks: falseBlocks,
    passed: misses <= MAX_MISSES && falseBlocks <= MAX_FALSE_BLOCKS,
  };
}
