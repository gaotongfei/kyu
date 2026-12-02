---
id: kyu-database
type: module-design
status: draft
title: PostgreSQL runtime and schema boundary
parent: kyu-architecture
references: [kyu-companies, kyu-collection]
---

## Runtime boundary

PostgreSQL is accessed through Drizzle and postgres-js. The Next adapter exposes lazy `getDb()`: importing it creates no client and needs no configuration; first use validates `DATABASE_URL`, creates/caches the module's database and reuses the development pool across reloads. The `server-only` guard remains. Trusted standalone server programs can explicitly create/close a pool through the shared core. Browser code must not import either database implementation; Next callers use the guarded adapter.

The core does not load environment files or connect merely because it is imported. Standalone worker and purge entry points own configuration and connection lifetime, while Next uses its guarded adapter. Production builds and administrative help require no database connection. pg-boss uses its own pool/schema lifecycle in the separate worker, never in browser or catalog requests.

## Schema and migration ownership

`db/schema.ts` and generated `db/migrations/` own application schema. `kyu-companies` owns authoritative employer permission/metadata, pending enable requests and saved filters; `kyu-collection` owns normalized source observations, board outcomes, run snapshots, persistent attempt/cooldown/allowance state, retained usage audit and content-free suppressions. Historical board/run JSON is not an enablement source. Matching, pacing and lifecycle decisions belong to those modules, not generic database helpers. pg-boss owns its separate queue schema and versioning; those tables are not added to Drizzle snapshots.

Provider identity is unique within its source scope. Quota amounts are database-constrained to the local free ceiling, and reservations reference their runs. API keys are never stored: accounting uses a one-way key fingerprint. Configuration/report snapshots project allowed fields rather than passing arbitrary objects or provider responses into JSON columns.

The editor owns `resumes` and its published `0000_resume_documents` migration. The collection baseline preserves that SQL and snapshot byte-for-byte; no profile, authentication or MCP application tables are introduced.

## Migration history across branches

Drizzle configuration uses `migrations.prefix: 'timestamp'` for new SQL and snapshot filenames. Existing applied migrations retain their names and contents. Timestamp filenames reduce numeric collisions, but the shared journal and snapshot parent IDs still require reconciliation; two branches can also generate within the same second. Unique filenames are not independent migration histories.

The current development history intentionally consolidates the discarded collector/directory migrations into one fresh collection baseline, under explicit user approval to rebuild development databases. A database that applied discarded collection history requires an explicitly targeted reset/rebuild; applying this baseline on top is not an incremental upgrade. No shared/other-workspace database is reset automatically. Retained data must be backed up before any destructive reset.

An editor-only database can apply the collection baseline additively while preserving resume fields, versions and timestamps. The subsequent enable-sync migration is additive; it preserves existing collection data and permissions without creating requests for already-enabled companies. Schema additions can remain on code rollback. Future migration work normally preserves applied history: rebase, regenerate only pending artifacts against the combined schema, and retain chronological journal/snapshot ancestry rather than hand-merging divergent children. Another history rewrite/reset requires an explicit development decision, not an implicit rebase action. Keep divergent workspaces on separate databases. Drizzle validation/no-drift and isolated fresh/idempotent migration gates verify this boundary.

## Isolation proof

The explicit PostgreSQL integration command creates a uniquely labeled disposable PostgreSQL 18 container on a random loopback port, uses temporary storage, and verifies ownership before cleanup. It never accepts an existing user database or volume as a cleanup target. Default unit tests and builds neither start services nor contact providers.
