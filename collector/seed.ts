import { boardKey, parseConfig } from './config';
import type { CollectionConfig } from './types';

/** PostgreSQL escape strings are independent of standard_conforming_strings. Identifiers are fixed. */
function literal(value: string): string {
  return `E'${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/**
 * Offline only: review this output in an explicit future data migration.
 * This is a complete employer directory, not a patch: absence retires a source.
 * It never loads local config, opens a database, or contacts providers.
 */
export function directorySeedSql(config: CollectionConfig): string {
  if (
    !config ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    Object.keys(config).some((key) => key !== 'boards' && key !== 'searches') ||
    !Array.isArray(config.boards) ||
    !Array.isArray(config.searches) ||
    config.boards.some(
      (board) =>
        !board ||
        typeof board !== 'object' ||
        Array.isArray(board) ||
        typeof board.enabled !== 'boolean'
    )
  ) {
    throw new Error('Invalid directory seed configuration');
  }
  // Operator permission is never imported. The parser still validates all facts and search fields.
  const validated = parseConfig(
    JSON.stringify(config.boards.map((board) => ({ ...board, enabled: false }))),
    JSON.stringify(config.searches)
  );
  const keys = validated.boards.map(boardKey);
  const statements = [
    `-- Complete reviewed directory; retire removals without touching jobs or observed outcomes.
UPDATE "collection_employers" SET "retired" = true, "enabled" = false, "sync_requested_at" = NULL${
      keys.length ? ` WHERE "source" NOT IN (${keys.map(literal).join(', ')})` : ''
    };`,
  ];
  if (validated.boards.length) {
    const values = validated.boards.map(({ enabled: _enabled, ...board }) => {
      return `(${literal(boardKey(board))}, ${literal(JSON.stringify(board))}::jsonb, false, false)`;
    });
    statements.push(`INSERT INTO "collection_employers" ("source", "board", "enabled", "retired") VALUES
${values.join(',\n')}
ON CONFLICT ("source") DO UPDATE SET
  "board" = EXCLUDED."board",
  "enabled" = CASE WHEN "collection_employers"."retired" THEN false ELSE "collection_employers"."enabled" END,
  "retired" = false;`);
  }
  if (validated.searches.length) {
    const values = validated.searches.map((search) => {
      const example = { ...search, enabled: false };
      return `(${literal(search.id)}, ${literal(JSON.stringify(example))}::jsonb)`;
    });
    statements.push(`-- Examples only: preserve database-edited filters on every subsequent migration.
INSERT INTO "collection_searches" ("id", "config") VALUES
${values.join(',\n')}
ON CONFLICT ("id") DO NOTHING;`);
  }
  return `${statements.join('\n--> statement-breakpoint\n')}\n`;
}
