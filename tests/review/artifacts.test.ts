import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extensionOf, readArtifact, saveArtifact, sha256 } from '../../src/review/artifacts.js';
import { makeDeps, type TestDeps } from '../helpers/deps.js';

describe('artifact store', () => {
  let d: TestDeps;
  let dataDir: string;
  let business: { id: string; slug: string };
  beforeEach(async () => {
    d = await makeDeps();
    dataDir = mkdtempSync(join(tmpdir(), 'data-'));
    business = (await d.db.query('select id, slug from businesses')).rows[0];
  });
  afterEach(async () => d.testDb.drop());

  it('writes the file under data/artifacts/<business>/<ticket>/<sha256><ext> and inserts the row', async () => {
    const a = await saveArtifact(d.db, dataDir, {
      business,
      ticket_id: 'T-1',
      kind: 'diff',
      content: 'diff --git a/x b/x\n',
      summary: 'x'.repeat(400),
      author_model: 'seat:codex',
      author_vendor: 'openai',
    });
    const hash = sha256('diff --git a/x b/x\n');
    expect(a.path).toBe(`artifacts/demo/T-1/${hash}.diff`);
    expect(readFileSync(join(dataDir, a.path), 'utf8')).toBe('diff --git a/x b/x\n');
    expect(a).toMatchObject({
      sha256: hash,
      bytes: 19,
      kind: 'diff',
      author_vendor: 'openai',
      delegated: false,
    });
    expect(a.summary).toHaveLength(300);
    expect(readArtifact(dataDir, a)).toEqual({ content: 'diff --git a/x b/x\n', sha256: hash });
  });

  it('the same content for the same ticket returns the existing row; no ticket uses no-ticket', async () => {
    const one = await saveArtifact(d.db, dataDir, {
      business,
      ticket_id: 'T-1',
      kind: 'text',
      content: 'hi',
      summary: 's',
    });
    const two = await saveArtifact(d.db, dataDir, {
      business,
      ticket_id: 'T-1',
      kind: 'text',
      content: 'hi',
      summary: 's',
    });
    expect(two.id).toBe(one.id);
    const other = await saveArtifact(d.db, dataDir, {
      business,
      kind: 'report',
      content: 'hi',
      summary: 's',
    });
    expect(other.id).not.toBe(one.id);
    expect(other.path).toBe(`artifacts/demo/no-ticket/${sha256('hi')}.md`);
    expect(existsSync(join(dataDir, other.path))).toBe(true);
  });

  it('extensions by kind', () => {
    expect(
      ['diff', 'report', 'text', 'email_template', 'json', 'ad_variant', 'batch', 'utility'].map(
        (k) => extensionOf(k as never),
      ),
    ).toEqual(['.diff', '.md', '.txt', '.txt', '.json', '.json', '.json', '.json']);
  });
});
