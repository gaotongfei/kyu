---
id: kyu-collection
type: module-design
status: draft
title: Continuous enabled-company job collection
parent: kyu-architecture
depends-on: [kyu-database, kyu-companies]
---

## Responsibility and configuration

The collector populates one shared PostgreSQL catalog only from explicitly enabled, nonretired Ashby/Greenhouse employer boards. Runtime permission and saved filters come from `kyu-companies`, never seed/local files, directory membership or historical snapshots. No enabled companies is a no-op with no provider calls or catalog deletion. Hirebase searching is paused; a configured key alone cannot cause usage. Any reintroduction must require explicit user invocation, not join the hourly board worker. Lever and arbitrary crawling remain unsupported.

Only the separate worker contacts providers. Next can record a pending enable request but does not collect; no Collect button or collection CLI is supplied. The remaining CLI is explicit source purge; offline configuration commands generate/validate reviewed migration inputs. Strict bounded validation rejects duplicate identities, unsupported providers and unsafe targets. Requests are constructed from allowlisted providers and validated identifiers, never contributed URLs.

A small pinned LastRound AI derivative supplies reusable board identifiers, not certified employers. `DIRECTORY.md` owns attribution/provenance, seed updates and contribution instructions. Import/validation never probes thousands of boards or grants enablement. Actual collection revalidates the selected endpoint and records observations separately from upstream crawl dates.

## Continuous execution and request budget

One hourly UTC schedule remains in place. The same pg-boss worker polls for durable pending requests from `kyu-companies`, including those left while offline. Startup alone creates no collection work. A wake coalesces pending requests without overwriting a waiting hourly delivery. Both use a common singleton key and lease: only one delivery runs at a time, and the hourly delivery takes priority when both are ready. If queue fetch temporarily skips a locked hourly job, an enable wake leaves company requests unclaimed for after the hourly run. The current queue replaces only the prior schedule, preserving its history; an unexpected policy fails closed. Upgrade and rollback cross a UTC-hour boundary because the prior worker does not share the persisted allowance. Job data identifies the trigger, not the company or its permission.

An enable delivery claims a bounded batch of pending companies under the lease and reloads their current configuration and filters. A claimed request is one opportunity: an active cooldown or exhausted allowance leaves the company for later hourly cycles. Unclaimed requests survive dispatch failures and restarts. Partial, failed, expired or interrupted work is not replayed after claim; later scheduled cycles are distinct observations.

Both triggers share a persisted allowance of 50 outbound attempts per UTC clock hour, at most 10 of which can come from enable deliveries. Hourly collection can use all unused capacity. Each cycle also retains a hard 50-attempt limit. List calls, pay details and retries all count; a slot reserved immediately before a request is not refunded after an interruption. Requests are serialized, with a one-second minimum between starts and a one-second buffer before a new cycle's first request. After pacing, every attempt revalidates lease, cooldown and current permission before reserving a slot and recording attempt time. Permission removed during an in-flight response also prevents claiming completeness.

Persistent last-attempt ordering, with stable source ties, rotates capped cycles across enabled companies. Request-limited or cooldown-skipped sources consume no phantom requests and do not advance attempt order. Provider cooldowns are persisted monotonically, so a later write, next cycle or restart cannot shorten Retry-After. Serviceable waits are honored; exhausted/unserviceable throttles pause that provider for the cycle, while independent providers may proceed. An exhausted 429 without a usable delay receives a conservative cooldown rather than a tight retry loop.

Queue expiration is bounded at 30 minutes to accommodate 50 bounded 15-second attempts, serialized pacing and serviceable retry waits. Worker shutdown allows 30 seconds of job grace and closes its pools, with a 40-second hard deadline; the app supervisor escalates at 45 seconds. After grace, the process terminates remaining HTTP/waits rather than continuing after a failed queue claim. Independent source commits remain intact and unfinished work is fenced/recovered on the next cycle. pg-boss persists handler exceptions, so the handler throws only static summaries. Raw queue/driver/environment-loader diagnostics, credentials and response dumps are not persisted as job output or operator messages. No AI processing or subscription workflow is part of collection.

## Provider and fact boundary

Adapters use documented APIs, bounded bodies/timeouts/retries and validated envelopes. Ashby and Greenhouse list endpoints have no documented pagination: continuation fields, unknown envelopes, duplicate IDs or inconsistent Greenhouse totals cannot establish a complete refresh. Ashby uses its posting ID, with a fallback only to an exact same-board hosted job path. Unlisted Ashby postings are not retained.

The worker requests Greenhouse structured pay details serially under the shared cycle budget, with a 2,000-job processing ceiling. Failed details or truncation make the board incomplete; previously collected compensation survives a failed detail with an explicit stale-details marker. Detail resumption is not implemented, so a large board can revisit the same first details and remain partial across cycles. Cents and reported currency are preserved without inventing a pay period. Ashby's explicit workplace type is authoritative; its `isRemote` boolean also covers hybrid and is not an eligibility fact.

Descriptions, original links, all reported locations/work arrangements, available compensation and source dates remain source facts. Missing facts stay unknown. Raw Hirebase location text is preserved alongside normalized addresses, even when the normalized list is empty. Only explicit country facts/codes are recognized; a state abbreviation such as CA is not assumed to mean Canada. Source HTML is stored, not injected into the web view.

## Matching and lifecycle

Enabled saved searches are OR'd. Within a search, any normalized title phrase must match, plus a configured country or explicit reported-location phrase, plus an optional work-arrangement filter. Empty geographic criteria explicitly mean unrestricted. Unknown required facts are excluded unless opted in; known foreign geography never becomes unknown, and remote/global work style does not establish a country. Descriptions do not establish eligibility. A country code such as Namibia's NA remains a reported fact, not a missing-value marker.

With enabled saved filters, only matches persist; nonempty hourly cycles re-evaluate stored content and update match IDs, removing out-of-scope jobs without calling them closed. With no enabled filters, otherwise eligible board jobs persist with empty match IDs, and no filter-based pruning occurs. Enable cycles never prune the catalog. Stable `(source, provider job ID)` upserts preserve first observation and advance last observation only for seen jobs. Similar titles/employers or identical application links do not collapse independent source provenance.

Independent source transactions commit successful work despite other source failures. Only a validated, complete refresh of that exact board can deactivate missing listings. Closure authorization locks/rechecks the authoritative employer row inside the source transaction and holds it through commit, serializing with disable/retirement updates. Effective persisted completeness controls reporting and successful-board timestamps, rather than a stale preflight boolean. Partial/limited boards, failures, disabled/retired boards and historical Hirebase samples cannot close unseen jobs. Reappearance reactivates the same source record. Explicit purge deletes content and leaves an identity-only suppression preventing re-ingestion; required source deletion obligations take precedence over inactive-history retention.

## Retained Hirebase data and safeguards

There is no runtime Hirebase search trigger. Historical source observations, purge/suppression, usage and reservation records remain valid; paused searching does not imply permission to delete provenance or reset uncertain accounting. Isolated adapter fixtures retain conservative Free-plan validation and 500-returned-record UTC-month accounting. Duplicates, invalid records and nonmatches count as returned usage; ambiguous completion remains charged and is not blindly replayed. These retained fixtures are not live account verification or authorization for future searches/paid usage.

## Run ownership and reporting

Each cycle gets a fresh store; a reserved-session advisory lease excludes concurrent invocations. Every provider attempt and mutation revalidates its original backend PID and lock ownership; a lost lease stays invalid. Every established-run mutation also locks and checks that run's database row. A successor marks interrupted rows while holding the same rows, so old writes either finish before takeover or reject afterward, including when a disconnect happens after preflight.

Startup uses a separate transaction-scoped advisory lock and revalidates the lease after acquiring it, before interrupting records. This prevents a delayed stale startup from interrupting a newer healthy owner. Source transaction locks serialize purge with ingestion without turning the whole run into one rollback unit. Reservations left pending by an interrupted process remain conservatively charged and become uncertain on recovery.

Reports persist the trigger, effective source completeness/status, fetched/retained/deactivated counts, attempted/maximum requests and safe messages. An empty company selection has a skipped run with a reason. A wake with no remaining request does not create a run report. Retained counts describe upsert observations, not unique new jobs. Historical Hirebase report fields remain readable but new worker cycles charge zero usage. SQL diagnostics, keys, raw response dumps and contact data are not report fields.

## Official references

- [Hirebase API documentation index](https://www.hirebase.org/docs/llms.txt) and [unmetered usage summary](https://www.hirebase.org/docs/api-reference/billing/usage-summary.md).
- [Ashby public Job Postings API](https://developers.ashbyhq.com/docs/public-job-posting-api).
- [Greenhouse Job Board API](https://developers.greenhouse.io/job-board.html).

## Known verification and rights limits

Continuous collection is verified with fixture HTTP and disposable PostgreSQL/browser databases; no live provider or LLM requests were made for this change. The retained adapters' earlier compatibility checks used three bounded public ATS requests. Hirebase remains fixture-verified, not live account-verified; its retained accounting contracts were checked against official docs. API/dataset access is not blanket permission to redistribute job content. Direct access to Hirebase's application terms page was blocked, so no undocumented retention or republication rights are claimed.

Automated global expiration-feed synchronization is not implemented: the confirmed feed covers only 14 days and can require large scans. Operators must handle source deletion notices with purge and manage stale observations under applicable terms. No paid historical recovery or automated Hirebase synchronization is supplied.
