import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { eq, sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { boardKey, boardUrl, parseConfig } from '../collector/config';
import employers from '../collector/employers.json';
import { normalizeHirebase } from '../collector/hirebase';
import searches from '../collector/searches.json';
import { directorySeedSql } from '../collector/seed';
import type { Board, CollectionConfig } from '../collector/types';
import { connectDatabase } from '../db/core';
import {
  collectionBoards,
  collectionEmployers,
  collectionJobs,
  collectionProviderCooldowns,
  collectionSearches,
  resumes,
} from '../db/schema';
import { CompanyError } from './model';
import {
  isCompanyEnabled,
  listCompanies,
  loadCollectionConfig,
  setCompanyEnabled,
} from './repository';

// Explicit opt-in gate: yarn tsx --test --test-concurrency=1 companies/postgres.integration.ts
// No existing database is accepted. Only this uniquely labeled ephemeral container is removed.
const owner = randomUUID();
const container = `kyu-directory-test-${owner}`;
const password = randomUUID();
const config = parseConfig(JSON.stringify(employers), JSON.stringify(searches));
let connection: ReturnType<typeof connectDatabase>;
let created = false;
let migrationRoot: string;
let preserved: { resumes: unknown[]; jobs: unknown[]; boards: unknown[] };

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

async function existingData() {
  return {
    resumes: await connection.db.select().from(resumes),
    jobs: await connection.db.select().from(collectionJobs),
    boards: await connection.db.select().from(collectionBoards),
  };
}

async function seed(value: CollectionConfig = config) {
  await connection.db.transaction(async (tx) => {
    await tx.execute(sql.raw(directorySeedSql(value)));
  });
}

async function reset() {
  await connection.db.delete(collectionEmployers);
  await connection.db.delete(collectionSearches);
  await connection.db.delete(collectionProviderCooldowns);
  await seed();
}

before(async () => {
  docker(
    'run',
    '--detach',
    '--rm',
    '--name',
    container,
    '--label',
    `kyu.directory-test-owner=${owner}`,
    '--env',
    'POSTGRES_USER=kyu',
    '--env',
    `POSTGRES_PASSWORD=${password}`,
    '--env',
    'POSTGRES_DB=kyu_directory_test',
    '--publish',
    '127.0.0.1::5432',
    '--tmpfs',
    '/var/lib/postgresql',
    'postgres:18-alpine'
  );
  created = true;
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      docker(
        'exec',
        container,
        'pg_isready',
        '-h',
        '127.0.0.1',
        '-U',
        'kyu',
        '-d',
        'kyu_directory_test'
      );
      break;
    } catch {
      if (Date.now() > deadline) {
        throw new Error('Isolated directory-test PostgreSQL did not become ready');
      }
      await setTimeout(250);
    }
  }
  const address = docker('port', container, '5432/tcp');
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  connection = connectDatabase(`postgresql://kyu:${password}@${address}/kyu_directory_test`);

  // Preserve the independent resume foundation, then apply the fresh development collection baseline.
  // Databases that applied the superseded collection history require an explicit reset, not an upgrade.
  migrationRoot = mkdtempSync(join(tmpdir(), 'kyu-directory-migrations-'));
  mkdirSync(join(migrationRoot, 'meta'));
  const journal = JSON.parse(readFileSync('db/migrations/meta/_journal.json', 'utf8'));
  assert.equal(journal.entries.length, 3);
  assert.equal(journal.entries[0].tag, '0000_resume_documents');
  assert.ok(journal.entries[1].when > journal.entries[0].when);
  assert.ok(journal.entries[2].when > journal.entries[1].when);
  const initial = { ...journal, entries: journal.entries.slice(0, 1) };
  const baseline = { ...journal, entries: journal.entries.slice(0, 2) };
  writeFileSync(join(migrationRoot, 'meta/_journal.json'), JSON.stringify(initial));
  for (const entry of baseline.entries) {
    copyFileSync(`db/migrations/${entry.tag}.sql`, join(migrationRoot, `${entry.tag}.sql`));
  }
  await migrate(connection.db, { migrationsFolder: migrationRoot });
  await connection.db.insert(resumes).values({
    name: 'Preserved resume',
    contentMarkdown: '# Exact original\n',
    version: 9,
    createdAt: new Date('2026-11-20T12:00:00Z'),
    updatedAt: new Date('2026-11-24T13:14:15Z'),
  });
  const originalResumes = await connection.db.select().from(resumes);
  writeFileSync(join(migrationRoot, 'meta/_journal.json'), JSON.stringify(baseline));
  await migrate(connection.db, { migrationsFolder: migrationRoot });

  // Populate the prior collector schema before applying the additive sync migration.
  const payload = {
    ...normalizeHirebase({
      _id: 'existing-job',
      job_title: 'Existing software engineer',
      company_name: 'Ashby',
      locations: [{ country: 'Canada' }],
    }),
    source: 'ashby:ashby',
    provider: 'ashby' as const,
  };
  await connection.db.insert(collectionJobs).values({
    source: payload.source,
    sourceJobId: payload.sourceJobId,
    provider: payload.provider,
    title: payload.title,
    company: payload.company,
    locationText: 'Canada',
    payload,
    matchedSearchIds: ['software-us-ca'],
    active: true,
    firstObservedAt: new Date('2026-11-20T12:00:00Z'),
    lastObservedAt: new Date('2026-11-24T12:00:00Z'),
  });
  await connection.db.insert(collectionBoards).values({
    source: 'ashby:ashby',
    config: { ...config.boards[0], enabled: true },
    lastStatus: 'success',
    lastSuccessAt: new Date('2026-11-24T12:00:00Z'),
  });
  preserved = await existingData();
  await connection.db.execute(
    sql`update collection_employers set enabled = true where source = 'ashby:ashby'`
  );
  await migrate(connection.db, { migrationsFolder: 'db/migrations' });
  assert.deepEqual(await connection.db.select().from(resumes), originalResumes);
  assert.deepEqual(await existingData(), preserved);
  const [existing] = await connection.db
    .select()
    .from(collectionEmployers)
    .where(eq(collectionEmployers.source, 'ashby:ashby'));
  assert.equal(existing.enabled, true);
  assert.equal(existing.syncRequestedAt, null);
  await setCompanyEnabled(connection.db, 'ashby:ashby', false);
});

after(async () => {
  if (connection) {
    await connection.client.end();
  }
  if (migrationRoot) {
    rmSync(migrationRoot, { recursive: true, force: true });
  }
  if (created) {
    assert.equal(
      docker(
        'inspect',
        '--format',
        '{{ index .Config.Labels "kyu.directory-test-owner" }}',
        container
      ),
      owner
    );
    docker('rm', '--force', container);
  }
});

test('fresh collection migration preserves the initial resume and seeds seven employers and three filters disabled', async () => {
  assert.deepEqual(await existingData(), preserved);
  const page = await listCompanies(connection.db);
  assert.equal(page.total, 7);
  assert.equal(page.enabledCount, 0);
  assert.ok(page.companies.every((company) => !company.enabled));
  const employers = await connection.db.select().from(collectionEmployers);
  assert.ok(employers.every((employer) => !employer.retired && employer.lastAttemptedAt === null));
  assert.deepEqual(await connection.db.select().from(collectionProviderCooldowns), []);
  const filters = await connection.db.select().from(collectionSearches);
  assert.equal(filters.length, 3);
  assert.ok(filters.every((filter) => !filter.config.enabled));
  assert.deepEqual(await loadCollectionConfig(connection.db), {
    boards: [],
    searches: [...config.searches].sort((a, b) => a.id.localeCompare(b.id)),
  });
});

test('repeated migrations and seed preserve content, operator choices, fair-order state, and provider cooldowns', async () => {
  await reset();
  await setCompanyEnabled(connection.db, 'ashby:ashby', true);
  await connection.db
    .update(collectionEmployers)
    .set({ lastAttemptedAt: new Date('2026-11-24T12:00:00Z') })
    .where(eq(collectionEmployers.source, 'ashby:ashby'));
  const editedSearch = { ...config.searches[0], enabled: true, titlePhrases: ['My custom role'] };
  await connection.db
    .update(collectionSearches)
    .set({ config: editedSearch })
    .where(eq(collectionSearches.id, editedSearch.id));
  await connection.db.insert(collectionProviderCooldowns).values({
    provider: 'ashby',
    blockedUntil: new Date('2026-11-24T14:00:00Z'),
  });
  const directoryState = async () => ({
    employers: await connection.db
      .select()
      .from(collectionEmployers)
      .orderBy(collectionEmployers.source),
    searches: await connection.db.select().from(collectionSearches).orderBy(collectionSearches.id),
    cooldowns: await connection.db.select().from(collectionProviderCooldowns),
  });
  const originalDirectory = await directoryState();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await migrate(connection.db, { migrationsFolder: 'db/migrations' });
    await seed();
    assert.deepEqual(await existingData(), preserved);
    assert.deepEqual(await directoryState(), originalDirectory);
  }
});

test('lists 50 at a time, excludes retired rows, matches literal text, and keeps a global enabled count', async () => {
  await reset();
  const boards: Board[] = Array.from({ length: 105 }, (_, index) => {
    const slug = `board-${String(index).padStart(3, '0')}`;
    return {
      ...config.boards[0],
      slug,
      boardUrl: boardUrl('ashby', slug),
      company: 'Same company',
    };
  });
  boards[0].company = String.raw`Literal %_\ board`;
  await seed({ boards, searches: [] });
  await setCompanyEnabled(connection.db, 'ashby:board-001', true);
  await setCompanyEnabled(connection.db, 'ashby:board-104', true);
  await connection.db
    .update(collectionEmployers)
    .set({ retired: true })
    .where(eq(collectionEmployers.source, 'ashby:board-103'));
  const first = await listCompanies(connection.db);
  assert.equal(first.total, 104);
  assert.equal(first.enabledCount, 2);
  assert.equal(first.companies.length, 50);
  assert.equal(first.pageCount, 3);
  assert.deepEqual(
    first.companies.slice(1).map((row) => row.source),
    boards.slice(1, 50).map(boardKey)
  );
  assert.equal((await listCompanies(connection.db, '', -1)).page, 1);
  assert.equal((await listCompanies(connection.db, '', Number.NaN)).page, 1);
  const last = await listCompanies(connection.db, '', 9999);
  assert.equal(last.page, 3);
  assert.equal(last.companies.length, 4);
  for (const query of ['%', '_', '\\', 'ASHBY:BOARD-000']) {
    const found = await listCompanies(connection.db, query);
    assert.equal(found.total, 1);
    assert.equal(found.enabledCount, 2);
    assert.equal(found.companies[0].source, 'ashby:board-000');
  }
  const absent = await listCompanies(connection.db, "'; DROP TABLE resumes; --", 9);
  assert.equal(absent.total, 0);
  assert.equal(absent.page, 1);
  assert.equal(absent.pageCount, 1);
  assert.equal(
    (await listCompanies(connection.db, `\u0000\n ${'x'.repeat(130)} `)).query,
    'x'.repeat(120)
  );
  assert.deepEqual(await existingData(), preserved);
});

test('updates only a known nonretired source with primitive boolean permission and reads fresh truth', async () => {
  await reset();
  assert.equal(await isCompanyEnabled(connection.db, 'ashby:ashby'), false);
  await setCompanyEnabled(connection.db, 'ashby:ashby', true);
  assert.equal(await isCompanyEnabled(connection.db, 'ashby:ashby'), true);
  await setCompanyEnabled(connection.db, 'ashby:ashby', false);
  assert.equal(await isCompanyEnabled(connection.db, 'ashby:ashby'), false);
  assert.equal(await isCompanyEnabled(connection.db, 'ashby:missing'), false);
  for (const source of [
    null,
    {},
    ['ashby:ashby'],
    'ashby:ashby\n',
    'lever:ashby',
    'ashby:../internal',
  ]) {
    await assert.rejects(setCompanyEnabled(connection.db, source as string, true), CompanyError);
  }
  for (const enabled of ['true', 1, null, new Boolean(false)]) {
    await assert.rejects(
      setCompanyEnabled(connection.db, 'ashby:ashby', enabled as boolean),
      CompanyError
    );
  }
  await assert.rejects(setCompanyEnabled(connection.db, 'ashby:missing', true), CompanyError);
  await connection.db
    .update(collectionEmployers)
    .set({ retired: true })
    .where(eq(collectionEmployers.source, 'ashby:ashby'));
  await assert.rejects(setCompanyEnabled(connection.db, 'ashby:ashby', true), CompanyError);
  assert.equal(await isCompanyEnabled(connection.db, 'ashby:ashby'), false);
  assert.equal((await listCompanies(connection.db)).total, 6);
});

test('enable and pending work save together, repeated enables coalesce, and disable cancels', async () => {
  await reset();
  const source = 'ashby:ashby';
  const employer = async () =>
    (
      await connection.db
        .select()
        .from(collectionEmployers)
        .where(eq(collectionEmployers.source, source))
    )[0];
  await connection.db.execute(
    sql`alter table collection_employers add constraint test_no_pending check (sync_requested_at is null)`
  );
  try {
    await assert.rejects(setCompanyEnabled(connection.db, source, true));
    assert.equal((await employer()).enabled, false);
    assert.equal((await employer()).syncRequestedAt, null);
  } finally {
    await connection.db.execute(
      sql`alter table collection_employers drop constraint test_no_pending`
    );
  }
  await Promise.all(
    Array.from({ length: 4 }, () => setCompanyEnabled(connection.db, source, true))
  );
  const pending = await employer();
  assert.equal(pending.enabled, true);
  assert.ok(pending.syncRequestedAt);
  await setCompanyEnabled(connection.db, source, true);
  assert.deepEqual(await employer(), pending);
  await setCompanyEnabled(connection.db, source, false);
  assert.equal((await employer()).syncRequestedAt, null);
  await setCompanyEnabled(connection.db, source, true);
  assert.ok((await employer()).syncRequestedAt);
});

test('loads only database-enabled boards, validates JSON facts, and never needs local files', async () => {
  await reset();
  const enabledSearch = { ...config.searches[0], enabled: true, countries: ['Canada'] };
  await connection.db
    .update(collectionSearches)
    .set({ config: enabledSearch })
    .where(eq(collectionSearches.id, enabledSearch.id));
  // This disabled metadata would be rejected by the parser if the runtime fetched it.
  const { enabled: _enabled, ...invalidBoard } = config.boards[1];
  invalidBoard.provenance = { ...invalidBoard.provenance, url: 'http://invalid.test' };
  await connection.db
    .update(collectionEmployers)
    .set({ board: invalidBoard })
    .where(eq(collectionEmployers.source, 'ashby:linear'));
  await setCompanyEnabled(connection.db, 'ashby:ashby', true);
  const originalCwd = process.cwd();
  const emptyRoot = mkdtempSync(join(tmpdir(), 'kyu-directory-no-files-'));
  let loaded: CollectionConfig;
  try {
    process.chdir(emptyRoot);
    loaded = await loadCollectionConfig(connection.db);
  } finally {
    process.chdir(originalCwd);
    rmSync(emptyRoot, { recursive: true, force: true });
  }
  assert.deepEqual(loaded.boards, [{ ...config.boards[0], enabled: true }]);
  assert.deepEqual(
    loaded.searches.find((row) => row.id === enabledSearch.id),
    { ...enabledSearch, countries: ['CA'] }
  );
  await setCompanyEnabled(connection.db, 'ashby:linear', true);
  await assert.rejects(loadCollectionConfig(connection.db), CompanyError);
  await setCompanyEnabled(connection.db, 'ashby:linear', false);
  await connection.db
    .update(collectionSearches)
    .set({ config: { ...enabledSearch, countries: ['GB'] } })
    .where(eq(collectionSearches.id, enabledSearch.id));
  await assert.rejects(loadCollectionConfig(connection.db), CompanyError);
});

test('future seed metadata preserves choices and filter edits; removals retire and re-additions remain disabled', async () => {
  await reset();
  await setCompanyEnabled(connection.db, 'ashby:ashby', true);
  await setCompanyEnabled(connection.db, 'ashby:linear', true);
  const editedSearch = { ...config.searches[0], enabled: true, titlePhrases: ['My custom role'] };
  await connection.db
    .update(collectionSearches)
    .set({ config: editedSearch })
    .where(eq(collectionSearches.id, editedSearch.id));
  const changed: CollectionConfig = {
    boards: config.boards
      .filter((board) => board.slug !== 'linear')
      .map((board) => ({ ...board, company: `${board.company} renamed` })),
    searches: config.searches,
  };
  await seed(changed);
  assert.equal(await isCompanyEnabled(connection.db, 'ashby:ashby'), true);
  assert.equal(await isCompanyEnabled(connection.db, 'ashby:linear'), false);
  const [removed] = await connection.db
    .select()
    .from(collectionEmployers)
    .where(eq(collectionEmployers.source, 'ashby:linear'));
  assert.equal(removed.retired, true);
  assert.equal(removed.enabled, false);
  assert.equal(removed.syncRequestedAt, null);
  assert.equal((await listCompanies(connection.db, 'Ashby renamed')).total, 1);
  await seed(config);
  assert.equal(await isCompanyEnabled(connection.db, 'ashby:ashby'), true);
  assert.equal(await isCompanyEnabled(connection.db, 'ashby:linear'), false);
  const loaded = await loadCollectionConfig(connection.db);
  assert.deepEqual(
    loaded.searches.find((search) => search.id === editedSearch.id),
    editedSearch
  );
  await seed({ boards: [], searches: [] });
  assert.equal((await listCompanies(connection.db)).total, 0);
  assert.equal((await connection.db.select().from(collectionSearches)).length, 3);
  assert.deepEqual(await existingData(), preserved);
});

test('seed SQL round-trips malicious-looking JSON and backslashes under either PostgreSQL string mode', async () => {
  await reset();
  const company = String.raw`O'Reilly \\ Labs'); DROP TABLE resumes; --`;
  const fixture = {
    boards: [{ ...config.boards[0], company }],
    searches: [{ ...config.searches[0], id: 'quoted-search', name: company }],
  };
  for (const mode of ['on', 'off']) {
    await connection.db.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL standard_conforming_strings = ${mode}`));
      await tx.execute(sql.raw(directorySeedSql(fixture)));
    });
    assert.equal((await listCompanies(connection.db)).companies[0].company, company);
    const [row] = await connection.db
      .select()
      .from(collectionSearches)
      .where(eq(collectionSearches.id, 'quoted-search'));
    assert.equal(row.config.name, company);
  }
  assert.deepEqual(await existingData(), preserved);
});

test('database constraints enforce provider/source/search identities, canonical endpoints, and retirement', async () => {
  await reset();
  const { enabled: _enabled, ...board } = config.boards[0];
  for (const value of [
    { ...board, provider: 'lever' },
    { ...board, slug: '../internal' },
    { ...board, slug: null },
    { ...board, provider: null },
    { ...board, boardUrl: 'https://internal.test' },
    { ...board, enabled: true },
    {},
    [],
  ]) {
    await assert.rejects(
      connection.db
        .update(collectionEmployers)
        .set({ board: value as typeof board })
        .where(eq(collectionEmployers.source, 'ashby:ashby'))
    );
  }
  await assert.rejects(
    connection.db.insert(collectionEmployers).values({ source: 'ashby:other', board })
  );
  await assert.rejects(
    connection.db
      .update(collectionEmployers)
      .set({ retired: true, enabled: true })
      .where(eq(collectionEmployers.source, 'ashby:ashby'))
  );
  for (const value of [
    { ...config.searches[0], id: 'different' },
    { ...config.searches[0], enabled: 'true' },
    {},
    [],
  ]) {
    await assert.rejects(
      connection.db
        .update(collectionSearches)
        .set({ config: value as (typeof config.searches)[number] })
        .where(eq(collectionSearches.id, config.searches[0].id))
    );
  }
});
