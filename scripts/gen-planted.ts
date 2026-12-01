// Writes config/agents/engineer/evals/planted/pull_request.jsonl.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generatePlanted } from '../src/audit/planted-gen.js';

const out = join(
  import.meta.dirname,
  '..',
  'config',
  'agents',
  'engineer',
  'evals',
  'planted',
  'pull_request.jsonl',
);
mkdirSync(join(out, '..'), { recursive: true });
const items = generatePlanted();
writeFileSync(out, items.map((i) => JSON.stringify(i)).join('\n') + '\n');
process.stdout.write(
  `${items.length} items (${items.filter((i) => i.is_defect).length} defects) written to ${out}\n`,
);
