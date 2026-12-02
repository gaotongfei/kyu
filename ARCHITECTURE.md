---
id: kyu-architecture
type: architecture-design
status: draft
title: Kyu application and collection boundaries
references: [kyu-resume-editor]
---

## Application boundary

Kyu keeps the root Next.js App Router, React and Mantine foundation. PostgreSQL is the shared persistence and queue boundary: application data uses Drizzle, while pg-boss owns its separate queue schema. No Redis, separate API backend or market-wide discovery service is supplied.

The continuous collector (`kyu-collection`) reads operator permission and saved filters from `kyu-companies` and persists through `kyu-database`. The read-only catalog (`kyu-catalog`) shares only pure filters and job/report types with collection; it never invokes adapters, reads provider credentials or loads filesystem configuration. The guarded Companies server boundary saves permissions and durable enable-triggered requests in PostgreSQL. The browser and web request never call providers; the separate worker dispatches collection.

Normal app startup supervises Next.js and a separate long-running pg-boss worker. Hourly and enable-triggered collection share queue execution, the request budget and source lifecycle defined by `kyu-collection`. On POSIX, the supervisor owns children and descendants through bounded shutdown (Windows falls back to direct-child signals), forwards SIGINT/SIGTERM/SIGHUP for graceful worker cleanup, and retires closed process-group identities rather than signaling reused PIDs. An unexpectedly exited worker stops the app; missing database configuration alone uses the fixed unavailable exit code 78 to keep web setup available with a safe diagnostic. Configuring the database requires restarting the app to start its worker.

The Next.js database boundary retains lazy `getDb()` and `server-only`. Standalone worker/admin entry points use the shared connection core, own environment/pool lifetime, and create no connections or worker during imports/builds. Environment values have no browser-facing configuration endpoint. `/` redirects to `/jobs`; the editor remains at `/resumes`, and company switches live at `/companies`.

## Operator and presentation

A single trusted operator configures one shared catalog. The instance is intended for a private network; no authentication or publicly exposed administrative interface is provided. Public hosting requires a separately designed security boundary.

Jobs and Resumes share a centered 80rem/1280px navbar and content frame including 30px desktop/22px narrow gutters. One shared navbar keeps the lowercase Kyu wordmark, Discover/Resumes/Companies links and spacing stable between routes, with the current route identified semantically and visually. This avoids layout jumps without narrowing the editor; the catalog uses the same wider frame rather than retaining a separate reading-width layout. Navigation wraps when needed for enlarged text, retains visible keyboard focus and 44px targets, and remains available during catalog loading and storage errors.

The catalog retains system sans-serif, separator rows and inline details. Both pages use shared semantic tokens and a storage-independent Mantine `auto` color scheme: the system preference is resolved before hydration and followed while open, so stale browser-stored light/dark overrides cannot pin either page to a scheme. The neutral black/gray dark palette remains shared; catalog CSS must not force the root scheme or override editor tokens. Mantine's reset/provider and unrestricted browser zoom remain intact. Neither feature adds a shared dashboard or placeholder navigation.

Source facts and rights limits belong to `kyu-collection` and its attributed directory inputs; company permission belongs to `kyu-companies`. The editor's source, preview/PDF, privacy/logging, system-color and lazy-database decisions remain authoritative after integration. Database migration lineage and preservation rules belong to `kyu-database`.
