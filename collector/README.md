# Collector operations

Collection runs continuously through pg-boss. Apply migrations, start the app, and enable companies at `/companies`. Saved role/location filters are optional. The instance remains private-network, single trusted operator; public administration/authentication is not supplied.

## Startup and cadence

```sh
yarn db:migrate
yarn dev --hostname 127.0.0.1
# Or build and use yarn start for the long-running production app.
```

Normal app startup supervises Next.js and a separate long-running worker. SIGINT, SIGTERM and terminal hangup shut down the owned processes together; job grace is bounded rather than leaving a detached collector alive. The worker registers one hourly UTC pg-boss schedule and picks up one-time checks saved by disabled-to-enabled switches. If recording the check fails, the switch does not save. Unclaimed checks survive downtime; a check blocked by cooldown or allowance leaves the company for a later hourly run. There is no manual collection control. pg-boss owns its separate queue schema in the same PostgreSQL database; application tables remain Drizzle-owned.

The database is authoritative. The migration seeds seven employers and three illustrative filters, all disabled. Existing local overrides and historical board snapshots do not authorize scanning. With no enabled companies the worker makes no provider calls or catalog deletions. With no enabled filters it retains otherwise eligible board jobs without filter-based pruning. If an operator enables saved filters, the next nonempty hourly cycle re-evaluates stored jobs; previously excluded content needs refetching. Optional filters can be edited in `collection_searches.config` with `yarn db:studio`; they are not part of setup.

Hirebase searches and all LLM work remain paused. Keys in the environment never trigger Hirebase usage. Historical jobs, suppressions and conservative usage accounting remain intact. No provider subscription action is performed.

## Request limits, rotation and reports

Hourly and enable-triggered checks share **50 attempts per UTC clock hour**, with at most **10** used by enable-triggered checks. Each cycle still has its own 50-attempt ceiling. Successful calls, failures, retries and Greenhouse pay details all count. Requests start at least one second apart. Queue and PostgreSQL lease ownership prevent overlap, with hourly deliveries taking priority over waiting enable work. Claimed work is not automatically replayed; later scheduled cycles are separate work.

Only database-enabled, nonretired Ashby/Greenhouse boards are contacted. Permission is checked immediately before each attempt, after pacing. Disabling a company stops subsequent requests; already in-flight work may finish. Closure rechecks and locks the employer row inside the source transaction, serializing with disablement/retirement through commit. Removing permission cannot authorize a complete refresh or deactivate unseen jobs afterward.

Company ordering uses persistent last-attempt time, so capped cycles rotate across enabled employers rather than always starting at the same board. Cooldowns are persisted per provider: serviceable Retry-After delays are honored, and longer/exhausted throttles stop that provider without discarding its cooldown at the next cycle or restart. Independent providers can still succeed.

A large Greenhouse board may consume the cycle's allowance on pay details and remain partial; the collector does not claim a complete refresh or silently close unseen listings. Detail pagination/resumption is not implemented: a later visit can recheck the same initial details. This conservative limit avoids turning continuous operation into unbounded requests.

Reports record the trigger, attempted/maximum requests, source status/completeness/counts, safe messages and observation dates. The catalog's summary shows the latest hourly run, not a company-only check. Enabled sources not reached are marked skipped. Successful sources commit independently. Failed/partial/limited/disabled/retired sources cannot close unseen jobs. Previously collected pay survives failed detail lookups with a stale marker. Source facts and independent provenance remain visible in `/jobs`.

## Development migrations and directory updates

Development collection history has been consolidated into one fresh baseline. Databases that applied the discarded collection migrations require an **explicit reset/rebuild**; applying the new history over them is not a safe upgrade. Preserve any wanted data before resetting and identify the exact workspace-owned target. No other workspace/shared database is reset automatically. The initial resume migration stays unchanged.

For an installation already on the consolidated baseline, stop the old worker and apply the additive enable-sync migration. Start the new app no earlier than the next UTC clock hour after the old worker stopped. The old worker's attempts are not counted in the new persistent allowance; running the versions together or in the same UTC hour can exceed the cap. Startup replaces the old schedule without deleting queue history.

For code rollback, stop the new worker, leave the additive Drizzle schema in place, and unschedule `kyu-collection-v2` using pg-boss. Wait until the next UTC clock hour after the new worker stopped before starting the old worker, which restores the `kyu-collection` schedule.

[DIRECTORY.md](DIRECTORY.md) owns future reviewed directory migrations, matching fields and upstream attribution. Seed files are not runtime configuration. Updates add new companies disabled, preserve unchanged permissions/attempt timestamps, and retire removals without purging job history. Reintroduced companies start disabled. Filter seeds never overwrite database edits; missing filter seeds do not remove database rows.

## Source deletion

```sh
yarn collect:purge --source ashby:BOARD --job-id PROVIDER_JOB_ID --confirm delete
# Historical Hirebase records can still be purged:
yarn collect:purge --source hirebase --job-id PROVIDER_JOB_ID --confirm delete
```

Purge is administrative deletion, not collection. It deletes source content and suppresses re-ingestion of that identity, with no provider request. Use the exact source/ID from job details. Follow source deletion notices and terms; API/directory access is not blanket permission to redistribute job content. Lever and arbitrary crawling remain unsupported.

## Verification boundaries

`yarn test:collection:postgres` uses uniquely labeled, disposable PostgreSQL 18 containers on random loopback ports. Cleanup verifies ownership and never targets an existing database/volume. Gates exercise fresh migrations, directory permissions/retirement, rotation/cooldowns, queue execution, partial-source safety, lease fencing and retained accounting. Provider responses are fixtures regardless of environment keys. Browser checks use a separate disposable database and do not start a provider-capable production worker.

No live provider or LLM calls were made for this change. Retained adapters' original compatibility checks used one Ashby list, one Greenhouse list and one pay detail. Hirebase remains fixture-verified with no active search trigger. No deployment, publishing or upgrade is part of this task.
