// The warehouse-gate check: for each utility a pull request changes, the six rules of
// src/warehouse/gate.ts. Usage: tsx scripts/warehouse-gate.ts <base> <head>
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Config } from '../src/config/loader.js';
import { changedUtilities, gateUtility } from '../src/warehouse/gate.js';

function main() {
  const [base, head] = process.argv.slice(2);
  const files = execFileSync('git', ['diff', '--name-only', `${base}...${head}`], {
    encoding: 'utf8',
  })
    .split('\n')
    .filter(Boolean);
  const root = process.cwd();
  const config = new Config();
  let failed = false;
  for (const name of changedUtilities(files)) {
    if (!existsSync(join(root, 'warehouse', 'utilities', name))) {
      console.log(`${name}: removed`);
      continue;
    }
    const f = gateUtility(name, { root, config });
    if (!f.length) console.log(`${name}: pass`);
    for (const x of f) {
      failed = true;
      console.log(`${name}: rule ${x.rule}: ${x.reason}`);
    }
  }
  if (failed) process.exitCode = 1;
}

main();
