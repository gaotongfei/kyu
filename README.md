# Kyu

A self-hosted Markdown resume editor and enabled-company job catalog. There is no authentication: run only on a private machine/network with one trusted operator.

## Local development

Use Node.js from `.nvmrc`, Yarn 4 via Corepack, and Docker Compose.

```sh
yarn install
test -f .env || cp .env.example .env
docker compose up -d --wait
yarn db:migrate
yarn dev --hostname 127.0.0.1
```

Create `.env` only if it does not already exist. `/` redirects to `/jobs`; the editor remains at `/resumes`. If another workspace uses port 5432, choose a free port and update both `POSTGRES_PORT` and `DATABASE_URL`. Use a distinct Compose project name per workspace; never reset another workspace's containers or volumes.

The initial resume migration expects a **fresh database** and does not convert the former section-based schema. Development collection migrations have been consolidated into one baseline. A database that applied the discarded collection history must be explicitly rebuilt from fresh storage; this is **not an incremental upgrade**. Export any data you want to keep before a reset, and target only this workspace's database. The initial resume migration remains unchanged.

## Editing and exports

Create, select, rename and delete named resumes. Edit the entire source in one textarea; headings and fences are ordinary Markdown, not application-managed sections. Autosave is version-checked, and switching or exporting waits for pending edits. Failed saves retain local edits with explicit retry and an unsaved Markdown backup.

The live HTML preview updates locally, including unsaved edits. Markdown downloads contain the stored source; PDF rendering happens only when explicitly exporting. Both renderers share safe Markdown parsing, the Classic theme and bundled Lato fonts. The preview is continuous, not an exact paginated PDF proof. Unsupported syntax stays readable; HTML and unsafe links are not executed.

Imports are reviewed and editable before creating a new resume, never replacements for the current document:

- **Markdown:** strict UTF-8, up to 500,000 UTF-16 units, including empty documents. Unedited imports preserve whitespace, BOM and CRLF through export. Editing uses normal browser textarea behavior.
- **PDF:** up to 10 MiB and 20 pages, with selectable text. Extraction is local and produces a Markdown draft with explicit line breaks for preview and PDF export; no OCR, layout recovery or original-file retention. Existing imported documents are not rewritten—reimport the PDF or add Markdown hard breaks to keep their lines separate.

## Job collection

The `/jobs` catalog reads PostgreSQL only. Turning a company on at `/companies` queues a one-time check; the hourly UTC refresh of enabled companies continues. The separate **pg-boss worker** handles both, so a busy worker, provider cooldown or request limit can prevent an immediate check. Normal `yarn dev` / `yarn start` launches Next.js and the worker together. There is no manual sync control, and web requests never call providers.

```sh
yarn db:migrate
# Review/edit and enable role/location filters in collection_searches using SQL or yarn db:studio.
yarn dev --hostname 127.0.0.1
# Enable companies at /companies.
```

The consolidated migration seeds the existing seven employers and three example filters, all disabled. Company choices and filters live in PostgreSQL. Old `collector.local.json` settings are not imported or read by collection. No enabled companies or filters means no provider calls and no catalog deletion. Hirebase searches remain paused, even with a configured key.

Hourly and enable-triggered refreshes share **50 outbound attempts per UTC clock hour**, with at most 10 for enable-triggered checks. Retries and Greenhouse pay details count, and requests start at least one second apart. Persistent attempt order rotates coverage across enabled companies; provider cooldowns survive restarts and later cycles. Partial/failed/limited refreshes cannot close unseen jobs, and closure permission is locked/rechecked through its database transaction. Directory files are migration inputs only; additions/removals require a reviewed data migration, not an automatic sync. pg-boss owns its separate PostgreSQL queue schema; no Redis or external broker is required.

See [collector operations](collector/README.md) for reports, purge and verification limits, and [directory rules](collector/DIRECTORY.md) for database filters, safe directory updates and attribution.

## Migrations across branches

New migrations use UTC timestamp prefixes for SQL and snapshots:

```sh
yarn db:generate --name descriptive_feature_name
yarn drizzle-kit check
```

The published `0000_resume_documents` migration remains unchanged. Timestamp names reduce filename collisions, but Drizzle still has a shared journal and linked snapshot history. Rebase onto current main before generating the final **unapplied** feature migration; regenerate pending branch artifacts against the combined schema rather than hand-merging parallel snapshots. Except for the explicitly authorized development consolidation above, do not rename/rewrite applied migrations. Keep divergent development branches on separate databases. See [database contract](db/SPEC.md) for preservation and rollback boundaries.

## Checks

```sh
yarn test
yarn test:db
yarn test:collection:postgres
yarn build
KYU_BASE_URL=http://127.0.0.1:3017 yarn test:e2e
```

Builds and unit/document tests require neither `DATABASE_URL` nor a running database. Runtime storage initializes lazily through `getDb()` and still requires a configured `DATABASE_URL`. CI explicitly builds without database configuration and runs both isolated PostgreSQL gates.

The database runners create/remove only their own ephemeral loopback PostgreSQL containers and reapply migrations to verify idempotency. Collection tests additionally upgrade an editor-only database and assert that existing resume source, versions and timestamps remain unchanged. Browser tests require an app server and a separate test database; they create and modify sample resumes. Keep user-owned databases and environment files out of verification.

Local verification uses installed Node 24.14.1; the `.nvmrc` version, 26.13.1, remains unverified here. No deployment or push is performed by these checks.

Contracts: [architecture](ARCHITECTURE.md), [resume editor](app/resumes/SPEC.md), [catalog](jobs/SPEC.md), [companies](companies/SPEC.md), [collector](collector/SPEC.md), [database](db/SPEC.md). Private references remain ignored and are not runtime inputs.
