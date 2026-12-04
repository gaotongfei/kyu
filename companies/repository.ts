import { and, asc, count, eq, ilike, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { boardKey, parseConfig } from '../collector/config';
import { COLLECTION_REQUEST_LIMIT } from '../collector/limits';
import type { CollectionConfig } from '../collector/types';
import type { Database } from '../db/core';
import { collectionEmployers, collectionSearches } from '../db/schema';
import { CompanyError, type CompanyPage, type CompanySummary } from './model';

const PAGE_SIZE = 50;

type Employer = typeof collectionEmployers.$inferSelect;

function assertSource(source: string): void {
  if (
    typeof source !== 'string' ||
    /^(ashby|greenhouse):[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.exec(source)?.[0] !== source
  ) {
    throw new CompanyError('Choose a valid company.');
  }
}

/** Validate database JSON through the strict parser, without loading any configuration files. */
function employerBoards(rows: Employer[]): CollectionConfig['boards'] {
  try {
    if (
      rows.some(
        (row) =>
          typeof row.enabled !== 'boolean' ||
          typeof row.retired !== 'boolean' ||
          !row.board ||
          Object.hasOwn(row.board, 'enabled')
      )
    ) {
      throw new Error('Invalid employer metadata');
    }
    const { boards } = parseConfig(
      JSON.stringify(rows.map((row) => ({ ...row.board, enabled: false }))),
      '[]'
    );
    return boards.map((board, index) => {
      if (boardKey(board) !== rows[index].source) {
        throw new Error('Invalid employer identity');
      }
      return { ...board, enabled: rows[index].enabled && !rows[index].retired };
    });
  } catch {
    throw new CompanyError('Company configuration is invalid.');
  }
}

export async function listCompanies(
  db: Database,
  query: string = '',
  requestedPage: number = 1
): Promise<CompanyPage> {
  if (typeof query !== 'string') {
    throw new CompanyError('Enter a valid company search.');
  }
  const boundedQuery = Array.from(query)
    .filter((character) => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127)
    .join('')
    .trim()
    .slice(0, 120);
  const pageInput = Number.isSafeInteger(requestedPage) ? Math.max(1, requestedPage) : 1;
  // Escape LIKE metacharacters as literals; Drizzle binds the entire search value.
  const pattern = `%${boundedQuery.replace(/[\\%_]/g, '\\$&')}%`;
  const active = eq(collectionEmployers.retired, false);
  const where = and(
    active,
    boundedQuery
      ? or(
          ilike(sql`${collectionEmployers.board}->>'company'`, pattern),
          ilike(collectionEmployers.source, pattern)
        )
      : undefined
  );
  return db.transaction(
    async (tx) => {
      const [size] = await tx.select({ total: count() }).from(collectionEmployers).where(where);
      const [enabled] = await tx
        .select({ total: count() })
        .from(collectionEmployers)
        .where(and(active, eq(collectionEmployers.enabled, true)));
      const pageCount = Math.max(1, Math.ceil(size.total / PAGE_SIZE));
      const page = Math.min(pageInput, pageCount);
      const rows = await tx
        .select()
        .from(collectionEmployers)
        .where(where)
        .orderBy(
          asc(sql`lower(${collectionEmployers.board}->>'company')`),
          asc(collectionEmployers.source)
        )
        .limit(PAGE_SIZE)
        .offset((page - 1) * PAGE_SIZE);
      const boards = employerBoards(rows);
      const companies: CompanySummary[] = boards.map((board, index) => ({
        source: rows[index].source,
        company: board.company,
        provider: board.provider,
        enabled: board.enabled,
      }));
      return {
        companies,
        total: size.total,
        enabledCount: enabled.total,
        page,
        pageCount,
        query: boundedQuery,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

export async function setCompanyEnabled(
  db: Database,
  source: string,
  enabled: boolean
): Promise<void> {
  assertSource(source);
  if (typeof enabled !== 'boolean') {
    throw new CompanyError('Choose whether to enable this company.');
  }
  const updated = await db
    .update(collectionEmployers)
    .set({
      enabled,
      syncRequestedAt: enabled
        ? sql`case when ${collectionEmployers.enabled} then ${collectionEmployers.syncRequestedAt} else clock_timestamp() end`
        : null,
    })
    .where(and(eq(collectionEmployers.source, source), eq(collectionEmployers.retired, false)))
    .returning({ source: collectionEmployers.source });
  if (!updated.length) {
    throw new CompanyError('Company is no longer available. Refresh and try again.');
  }
}

const enabledCompanies = sql`${collectionEmployers.enabled} AND NOT ${collectionEmployers.retired}`;
const pendingSync = and(enabledCompanies, isNotNull(collectionEmployers.syncRequestedAt));

export async function hasPendingCompanySyncs(db: Database): Promise<boolean> {
  const [row] = await db
    .select({ source: collectionEmployers.source })
    .from(collectionEmployers)
    .where(pendingSync)
    .limit(1);
  return row !== undefined;
}

export async function claimPendingCompanySyncs(db: Database): Promise<string[]> {
  const pending = db
    .$with('pending_company_syncs')
    .as(
      db
        .select({ source: collectionEmployers.source })
        .from(collectionEmployers)
        .where(pendingSync)
        .orderBy(asc(collectionEmployers.syncRequestedAt), asc(collectionEmployers.source))
        .limit(COLLECTION_REQUEST_LIMIT)
        .for('update', { skipLocked: true })
    );
  const rows = await db
    .with(pending)
    .update(collectionEmployers)
    .set({ syncRequestedAt: null })
    .where(inArray(collectionEmployers.source, db.select({ source: pending.source }).from(pending)))
    .returning({ source: collectionEmployers.source });
  return rows.map((row) => row.source);
}

export async function loadCollectionConfig(
  db: Database,
  sources?: string[]
): Promise<CollectionConfig> {
  return db.transaction(
    async (tx) => {
      // Disabled/retired boards are not fetched, validated, or used as a fallback.
      const employers = await tx
        .select()
        .from(collectionEmployers)
        .where(and(enabledCompanies, sources && inArray(collectionEmployers.source, sources)))
        .orderBy(
          sql`${collectionEmployers.lastAttemptedAt} asc nulls first`,
          asc(collectionEmployers.source)
        );
      const searches = await tx
        .select()
        .from(collectionSearches)
        .orderBy(asc(collectionSearches.id));
      const boards = employerBoards(employers);
      try {
        const config = parseConfig('[]', JSON.stringify(searches.map((row) => row.config)));
        if (config.searches.some((search, index) => search.id !== searches[index].id)) {
          throw new Error('Invalid search identity');
        }
        return { boards, searches: config.searches };
      } catch {
        throw new CompanyError('Saved filter configuration is invalid.');
      }
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

export async function isCompanyEnabled(db: Database, source: string): Promise<boolean> {
  assertSource(source);
  const [row] = await db
    .select({ source: collectionEmployers.source })
    .from(collectionEmployers)
    .where(
      and(
        eq(collectionEmployers.source, source),
        eq(collectionEmployers.enabled, true),
        eq(collectionEmployers.retired, false)
      )
    )
    .limit(1);
  return row !== undefined;
}
