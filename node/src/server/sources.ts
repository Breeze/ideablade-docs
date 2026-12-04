// The sources of documentation: each has a name, the URL its crawl starts from, and its own
// ingestion runs and schedule.

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pool } from '../db.ts';
import { detectKind, type SourceKind } from '../site/kinds.ts';

export type Source = {
  id: number;
  name: string;
  url: string;
  kind: SourceKind;
  description: string | null;
  updateEveryHours: number | null;
  /** A GitHub source's repository code is read too, from the entry file's folder down. */
  includeCode: boolean;
};

export class SourceError extends Error {}

const maxNameLength = 100;
const maxDescriptionLength = 2000;
const maxUrlLength = 2000;
export const maxHours = 24 * 30;

const columns = `id, name, url, kind, description, update_every_hours AS "updateEveryHours",
  include_code AS "includeCode"`;

export async function listSources(): Promise<Source[]> {
  return (await pool.query(`SELECT ${columns} FROM sources ORDER BY lower(name)`)).rows;
}

export async function getSource(id: number): Promise<Source | undefined> {
  if (!Number.isInteger(id)) return undefined;
  return (await pool.query(`SELECT ${columns} FROM sources WHERE id = $1`, [id])).rows[0];
}

/** By name, without regard to case, as assistants pass it. */
export async function findSource(name: string): Promise<Source | undefined> {
  return (await pool.query(`SELECT ${columns} FROM sources WHERE lower(name) = lower($1)`, [name.trim()])).rows[0];
}

type Input = { name?: unknown; url?: unknown; description?: unknown; updateEveryHours?: unknown; includeCode?: unknown };

/** Checks what an admin entered, and works out the kind from the URL. */
function check(input: Input) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) throw new SourceError('Enter a name.');
  if (name.length > maxNameLength) throw new SourceError(`The name can have at most ${maxNameLength} characters.`);
  const url = typeof input.url === 'string' ? input.url.trim() : '';
  if (!url) throw new SourceError('Enter the URL to start from.');
  if (url.length > maxUrlLength) throw new SourceError('The URL is too long.');
  let kind: SourceKind;
  try {
    kind = detectKind(url);
  } catch (error) {
    throw new SourceError((error as Error).message);
  }
  const description = typeof input.description === 'string' && input.description.trim() ? input.description.trim() : null;
  if (description && description.length > maxDescriptionLength)
    throw new SourceError(`The description can have at most ${maxDescriptionLength} characters.`);
  const hours = input.updateEveryHours ?? null;
  if (hours !== null && !(Number.isInteger(hours) && (hours as number) >= 1 && (hours as number) <= maxHours))
    throw new SourceError(`The interval must be from 1 to ${maxHours} hours.`);
  const includeCode = input.includeCode ?? false;
  if (typeof includeCode !== 'boolean') throw new SourceError('includeCode must be true or false.');
  if (includeCode && kind !== 'github') throw new SourceError('Only a source on GitHub can include its code.');
  return { name, url, kind, description, hours: hours as number | null, includeCode };
}

async function saving<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw new SourceError('There is already a source with that name.');
    throw error;
  }
}

export async function createSource(input: Input): Promise<Source> {
  const { name, url, kind, description, hours, includeCode } = check(input);
  return saving(async () => {
    const { rows } = await pool.query(
      `INSERT INTO sources (name, url, kind, description, update_every_hours, include_code) VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${columns}`,
      [name, url, kind, description, hours, includeCode],
    );
    return rows[0] as Source;
  });
}

/** Undefined if there is no such source. A new URL, or including the code or not, takes effect at the next run. */
export async function updateSource(id: number, input: Input): Promise<Source | undefined> {
  const { name, url, kind, description, hours, includeCode } = check(input);
  return saving(async () => {
    const { rows } = await pool.query(
      `UPDATE sources SET name = $2, url = $3, kind = $4, description = $5, update_every_hours = $6, include_code = $7
       WHERE id = $1
       RETURNING ${columns}`,
      [id, name, url, kind, description, hours, includeCode],
    );
    return rows[0] as Source | undefined;
  });
}

/** Deletes the source with its pages, chunks and runs, unless one of its runs is queued or running. */
export async function deleteSource(id: number): Promise<'deleted' | 'missing' | 'busy'> {
  if (!(await getSource(id))) return 'missing';
  const { rowCount } = await pool.query(
    `DELETE FROM sources WHERE id = $1
       AND NOT EXISTS (SELECT 1 FROM ingestion_runs WHERE source_id = $1 AND status IN ('Queued', 'Running'))`,
    [id],
  );
  return rowCount === 1 ? 'deleted' : 'busy';
}

/**
 * The sources a new database starts with: sources.json in node/, written from a configured store
 * by npm run export-sources. They have no pages until they are ingested.
 */
export const seedFile = path.resolve(import.meta.dirname, '..', '..', 'sources.json');

type Seed = Pick<Source, 'name' | 'url' | 'description' | 'includeCode' | 'updateEveryHours'>;

/** Writes every source, in the order they were added, to sources.json. */
export async function exportSources(): Promise<number> {
  const { rows } = await pool.query(`SELECT ${columns} FROM sources ORDER BY id`);
  const seeds: Seed[] = (rows as Source[]).map(({ name, url, description, includeCode, updateEveryHours }) => ({
    name,
    url,
    description,
    includeCode,
    updateEveryHours,
  }));
  await writeFile(seedFile, `${JSON.stringify({ sources: seeds }, null, 2)}
`);
  return seeds.length;
}

/** Adds the sources in sources.json, checked as the admin API checks them. Returns how many. */
export async function seedSources(): Promise<number> {
  let seeds: Seed[];
  try {
    seeds = JSON.parse(await readFile(seedFile, 'utf8')).sources;
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return 0;
    throw new Error(`${seedFile} can't be read: ${(error as Error).message}`);
  }
  for (const seed of seeds) await createSource(seed);
  return seeds.length;
}
