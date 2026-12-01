import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveArtifact, type ArtifactKind, type ArtifactRow } from '../../src/review/artifacts.js';
import type { ReviewDeps, ReviewTarget } from '../../src/review/reviewer.js';
import type { TestDeps } from './deps.js';
import type { ProxyHarness } from './llm.js';

export function reviewDeps(
  d: TestDeps,
  p: ProxyHarness,
  dataDir = mkdtempSync(join(tmpdir(), 'data-')),
): ReviewDeps {
  return { db: d.db, config: d.config, clock: d.clock, llm: p.llm, dataDir };
}

export async function artifactFor(
  d: TestDeps,
  rd: ReviewDeps,
  o: {
    content?: string;
    kind?: ArtifactKind;
    ticket_id?: string;
    author_vendor?: string | null;
    author_model?: string | null;
    delegated?: boolean;
  } = {},
): Promise<ArtifactRow> {
  const business = (await d.db.query('select id, slug from businesses')).rows[0];
  return saveArtifact(d.db, rd.dataDir, {
    business,
    ticket_id: o.ticket_id ?? 'T-1',
    kind: o.kind ?? 'diff',
    content: o.content ?? 'diff --git a/x b/x\n+hello\n',
    summary: 'test artifact',
    author_model: o.author_model ?? 'seat:codex',
    author_vendor: o.author_vendor === undefined ? 'openai' : o.author_vendor,
    delegated: o.delegated,
  });
}

export async function target(
  d: TestDeps,
  artifact: ArtifactRow,
  over: Partial<ReviewTarget> = {},
): Promise<ReviewTarget> {
  const business = (await d.db.query('select id, slug from businesses')).rows[0];
  return {
    business,
    artifact,
    ticketType: 'pull_request',
    agent: 'engineer',
    dataClass: 'none',
    dod: 'HELLO.md exists',
    ...over,
  };
}

export const pass = (over: Record<string, unknown> = {}) => ({
  verdict: 'pass',
  reasons: [],
  confidence: 'high',
  ...over,
});
export const l3pass = (over: Record<string, unknown> = {}) => ({
  verdict: 'pass',
  reasons: [],
  failure_modes: [
    { what: 'a', likelihood: 'low' },
    { what: 'b', likelihood: 'low' },
    { what: 'c', likelihood: 'medium' },
  ],
  ...over,
});
