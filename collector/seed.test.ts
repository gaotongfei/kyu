/** @jest-environment node */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseConfig } from './config';
import { directorySeedSql } from './seed';
import type { CollectionConfig } from './types';

const config = parseConfig(
  readFileSync(join(__dirname, 'employers.json'), 'utf8'),
  readFileSync(join(__dirname, 'searches.json'), 'utf8')
);

it('ships fixed initial SQL matching exactly the seven disabled employers and three disabled filters', () => {
  const sql = directorySeedSql(config);
  const journal = JSON.parse(
    readFileSync(join(__dirname, '../db/migrations/meta/_journal.json'), 'utf8')
  ) as { entries: { tag: string }[] };
  const migrations = journal.entries.map(({ tag }) =>
    readFileSync(join(__dirname, `../db/migrations/${tag}.sql`), 'utf8')
  );
  const baseline = sql.replace(', "sync_requested_at" = NULL', '');
  expect(migrations.some((migration) => migration.endsWith(baseline))).toBe(true);
  expect(sql.match(/::jsonb, false, false/g)).toHaveLength(7);
  expect(sql.match(/"enabled":false/g)).toHaveLength(3);
  expect(sql).not.toContain('collection_boards');
  expect(sql).not.toContain('collection_jobs');
  expect(sql).not.toContain('resumes');
});

it('never imports enablement, even from an explicitly enabled input', () => {
  const enabled = {
    boards: config.boards.map((board) => ({ ...board, enabled: true })),
    searches: config.searches.map((search) => ({ ...search, enabled: true })),
  };
  const original = JSON.stringify(enabled);
  const sql = directorySeedSql(enabled);
  expect(sql).not.toContain('"enabled":true');
  expect(sql.match(/::jsonb, false, false/g)).toHaveLength(7);
  expect(sql.match(/"enabled":false/g)).toHaveLength(3);
  expect(JSON.stringify(enabled)).toBe(original);
});

it('quotes apostrophes and JSON backslashes without interpolating SQL identifiers', () => {
  const company = String.raw`O'Reilly \\ Labs'); DROP TABLE resumes; --`;
  const sql = directorySeedSql({
    boards: [{ ...config.boards[0], company }],
    searches: [{ ...config.searches[0], name: company }],
  });
  expect(sql).toContain(String.raw`O''Reilly \\\\\\\\ Labs''); DROP TABLE resumes; --`);
  expect(sql).toContain("E'ashby:ashby'");
  expect(sql).toContain(
    'INSERT INTO "collection_employers" ("source", "board", "enabled", "retired")'
  );
  expect(sql).not.toContain('"O\'Reilly');
});

it('updates metadata while preserving active choices, disabling re-additions, and retiring only absences', () => {
  const sql = directorySeedSql({ boards: [config.boards[0]], searches: config.searches });
  expect(sql).toContain(
    'UPDATE "collection_employers" SET "retired" = true, "enabled" = false, "sync_requested_at" = NULL WHERE "source" NOT IN (E\'ashby:ashby\');'
  );
  expect(sql).toContain('"board" = EXCLUDED."board"');
  expect(sql).toContain(
    '"enabled" = CASE WHEN "collection_employers"."retired" THEN false ELSE "collection_employers"."enabled" END'
  );
  expect(sql).toContain('"retired" = false');
  expect(sql).toContain('ON CONFLICT ("id") DO NOTHING;');
  expect(sql).not.toContain('DELETE');
});

it('makes an empty seed an explicit retirement of every employer, without deleting saved filters', () => {
  expect(directorySeedSql({ boards: [], searches: [] })).toBe(
    '-- Complete reviewed directory; retire removals without touching jobs or observed outcomes.\n' +
      'UPDATE "collection_employers" SET "retired" = true, "enabled" = false, "sync_requested_at" = NULL;\n'
  );
});

it.each([
  null,
  [],
  {},
  { ...config, extra: true },
  { boards: null, searches: [] },
  { boards: [null], searches: [] },
  { boards: [{ ...config.boards[0], enabled: 'true' }], searches: [] },
  { boards: [{ ...config.boards[0], slug: '../internal' }], searches: [] },
  { boards: [{ ...config.boards[0], boardUrl: 'https://example.test' }], searches: [] },
  { boards: [config.boards[0], config.boards[0]], searches: [] },
  { boards: [], searches: [config.searches[0], config.searches[0]] },
  { boards: [], searches: [{ ...config.searches[0], countries: ['GB'] }] },
])('validates rather than generating SQL for invalid input: %p', (input) => {
  expect(() => directorySeedSql(input as CollectionConfig)).toThrow();
});
