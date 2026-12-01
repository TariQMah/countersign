import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const paths = [
  'package.json',
  'tsconfig.json',
  'Dockerfile',
  'docker-compose.yml',
  '.env.example',
  '.github/workflows/ci.yml',
  'db/migrations',
  'config/prompts',
  'config/agents/engineer',
  'config/agents/growth',
  'config/agents/chief',
  'config/businesses/demo',
  'src/cli',
  'src/testing',
  'warehouse/utilities',
  'warehouse/quarantine',
  'sites/waitlist',
  'scripts',
  'docs/adr',
  'docs/guides',
  'docs/reference',
  'LICENSE',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'docs/bakeoffs',
];

describe('repository layout', () => {
  it.each(paths)('%s exists', (p) => {
    expect(existsSync(p)).toBe(true);
  });

  it('.env.example lists every variable with an empty value', async () => {
    const { readFileSync } = await import('node:fs');
    const lines = readFileSync('.env.example', 'utf8')
      .split('\n')
      .filter((l) => l && !l.startsWith('#'));
    for (const l of lines) expect(l).toMatch(/^[A-Z0-9_]+=$/);
    expect(lines.length).toBe(22);
  });
});
