---
id: kyu-companies
type: module-design
status: draft
title: Database-owned company permission and saved filters
parent: kyu-architecture
depends-on: [kyu-database]
references: [kyu-collection]
---

## Runtime authority

PostgreSQL owns the employer directory, explicit collection permission and saved role/location filters. Directory membership, old local files and historical outcome/run snapshots never grant permission. Employer identity is the supported provider plus validated board slug; configured metadata is not certification of the employer. Disabled, retired or absent employers cannot authorize requests. A large directory does not expand collection scope.

The Companies page changes only known, nonretired employer permissions through the guarded Next server boundary. Switching on takes effect at the next hourly cycle defined by `kyu-collection`, not an immediate job enqueue. Switching off prevents later attempts; closure and permission changes serialize under that module's source transaction contract. The page neither collects jobs nor exposes manual collection controls.

The shared trusted repository supplies the worker's validated enabled-board/filter configuration without reading seed or local files. Only enabled, nonretired rows enter runtime board configuration; permission is checked again during execution. Provider identity, canonical endpoints and retired-implies-disabled are database-constrained; strict validation rejects malformed stored facts/filters before provider work. Saved filters are edited through SQL/Drizzle Studio, not a web filter editor.

## Directory lifecycle

Versioned employer/filter JSON files are offline inputs to reviewed data migrations. New employers seed disabled; unchanged metadata updates preserve operator choices and attempt timestamps. Removing an employer retires/disables its row without deleting source jobs, outcomes or suppressions. Reintroducing a retired identity starts disabled. Retired rows are omitted from the switch UI and cannot be reenabled by its mutation path.

The generated seed SQL represents the complete reviewed directory, not a patch: absence retires, and empty input retires everything. Filter examples insert disabled only when missing and never overwrite database edits; removing a filter seed does not remove its database row. `collector/DIRECTORY.md` owns attributed source provenance, validation limits and operator update instructions. No seed/import operation probes or automatically enables boards.

## Presentation and failure

The page uses the shared frame, navbar and semantic palette. Literal company/source search is bounded to 120 characters; 50-row pages are stably ordered and clamped. The enabled count is global across nonretired companies, while result totals reflect the search. Provider/source identity remains visible so similar employer names do not hide the selected board.

Accessible switches display only confirmed persisted state. A pending spinner and guarded duplicate clicks preserve focus; failed saves retain the prior state and allow explicit retry of the same target boolean. Empty directory, filtered-empty, missing configuration and database failure states are distinguishable without leaking SQL or credentials. Native GET search/pagination, visible focus, 44px targets, system light/dark, narrow wrapping and reduced motion are preserved.

This is the existing trusted private-network operator interface, not public administration/authentication. Browser modules import only pure types/search helpers and server actions, never database implementations, queue workers or provider adapters.
