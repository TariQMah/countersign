import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Queryable } from '../db/pool.js';
import { PlatformError } from '../errors.js';

export const ARTIFACT_KINDS = [
  'diff',
  'text',
  'json',
  'email_template',
  'ad_variant',
  'report',
  'utility',
  'batch',
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

export interface ArtifactRow {
  id: string;
  business_id: string;
  ticket_id: string | null;
  run_id: string | null;
  kind: ArtifactKind;
  /** Relative to the data/ directory. */
  path: string;
  sha256: string;
  bytes: number;
  summary: string;
  author_model: string | null;
  author_vendor: string | null;
  delegated: boolean;
  created_at: Date;
}

/** File extension by kind. */
export function extensionOf(kind: ArtifactKind): string {
  if (kind === 'diff') return '.diff';
  if (kind === 'report') return '.md';
  if (kind === 'text' || kind === 'email_template') return '.txt';
  return '.json';
}

export function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

export interface SaveArtifactInput {
  business: { id: string; slug: string };
  ticket_id?: string | null;
  run_id?: string | null;
  kind: ArtifactKind;
  content: string;
  summary: string;
  author_model?: string | null;
  author_vendor?: string | null;
  delegated?: boolean;
}

/**
 * saveArtifact: writes data/artifacts/<business>/<ticket_id or no-ticket>/<sha256><ext>
 * and inserts the artifacts row. Saving the same content for the same ticket returns the existing row.
 */
export async function saveArtifact(
  db: Queryable,
  dataDir: string,
  a: SaveArtifactInput,
): Promise<ArtifactRow> {
  const hash = sha256(a.content);
  const folder = a.ticket_id ?? 'no-ticket';
  const existing = await db.query<ArtifactRow>(
    `select * from artifacts where business_id = $1 and sha256 = $2 and kind = $3
       and ticket_id is not distinct from $4 order by created_at limit 1`,
    [a.business.id, hash, a.kind, a.ticket_id ?? null],
  );
  if (existing.rows[0]) return existing.rows[0];
  const rel = join('artifacts', a.business.slug, folder, `${hash}${extensionOf(a.kind)}`);
  const abs = join(dataDir, rel);
  mkdirSync(dirname(abs), { recursive: true });
  if (!existsSync(abs)) writeFileSync(abs, a.content);
  const r = await db.query<ArtifactRow>(
    `insert into artifacts (business_id, ticket_id, run_id, kind, path, sha256, bytes, summary, author_model,
       author_vendor, delegated)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning *`,
    [
      a.business.id,
      a.ticket_id ?? null,
      a.run_id ?? null,
      a.kind,
      rel,
      hash,
      Buffer.byteLength(a.content),
      a.summary.slice(0, 300),
      a.author_model ?? null,
      a.author_vendor ?? null,
      a.delegated ?? false,
    ],
  );
  return r.rows[0];
}

export async function getArtifact(db: Queryable, id: string): Promise<ArtifactRow> {
  const r = await db.query<ArtifactRow>('select * from artifacts where id = $1', [id]);
  if (!r.rows[0]) throw new PlatformError('unknown_artifact', `no artifact ${id}`);
  return r.rows[0];
}

/** The artifact's current content and its current SHA-256 (read from the file, so edits are seen). */
export function readArtifact(
  dataDir: string,
  a: Pick<ArtifactRow, 'path'>,
): { content: string; sha256: string } {
  const abs = join(dataDir, a.path);
  if (!existsSync(abs))
    throw new PlatformError('artifact_missing', `artifact file ${a.path} is missing`);
  const content = readFileSync(abs, 'utf8');
  return { content, sha256: sha256(content) };
}
