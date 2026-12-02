# Employer candidates and saved searches

`employers.json` is a **derivative subset**, not a live verification or a complete employer directory. Its seven records were selected from [LastRound AI's ATS company directory](https://github.com/fyrosofttech/lastroundai-hiring-data/blob/2816bfadd65b7bbec23701dd036bcc7496c729db/ats-directory/lastroundai-ats-company-directory-2026-08.csv), pinned to commit `2816bfadd65b7bbec23701dd036bcc7496c729db`. Credit: **LastRound AI**, [2026 salary transparency study](https://lastroundai.com/blog/salary-transparency-study-2026). The upstream dataset is licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); its notice is reproduced verbatim below.

Changes from upstream: select seven rows; convert CSV to JSON; add canonical board URLs, disabled flags and per-record provenance. `lastCrawled` is the original dataset observation, **not** a verification by this project:

| Provider | Slug | Company | Upstream last crawled |
| --- | --- | --- | --- |
| ashby | ashby | Ashby | 2026-07-12 |
| ashby | linear | Linear | 2026-07-17 |
| ashby | notion | Notion | 2026-07-17 |
| ashby | openai | OpenAI | 2026-07-17 |
| greenhouse | anthropic | Anthropic | 2026-07-17 |
| greenhouse | figma | Figma | 2026-07-17 |
| greenhouse | stripe | Stripe | 2026-07-17 |

These are unverified **candidates**. No vendor certification, employer-legitimacy certification or endorsement is claimed. The directory license does not grant rights to the jobs, descriptions, trademarks or other third-party content. Revalidate each enabled board during collection and follow provider/source terms for storage, display and deletion.

## Database configuration and migration inputs

Runtime collection reads only `collection_employers` and `collection_searches` in PostgreSQL. Employer permission lives in the `enabled` column, separate from board metadata and historical outcomes. Use `/companies` to enable/disable employers. Retired entries cannot be enabled or scanned. An existing local override or old observation snapshot never grants permission.

Saved role/location filters are optional: when none are enabled, Kyu retains otherwise eligible jobs from enabled company boards. Optional rules live in `collection_searches.config`, a JSON object per matching `id`. Edit them with SQL or `yarn db:studio` if you want to restrict collection. For example:

```json
{
  "id": "my-software-search",
  "name": "My software search",
  "enabled": true,
  "titlePhrases": ["software engineer", "software developer"],
  "countries": ["US", "CA"],
  "locationPhrases": [],
  "allowUnknownLocation": false,
  "workArrangements": ["remote", "hybrid"],
  "allowUnknownWorkArrangement": false
}
```

`employers.json` and `searches.json` are **offline migration inputs**, not runtime configuration. All employers and initial filter examples seed disabled. A large directory does not expand scan scope: only database-enabled, nonretired boards are requested, subject to the invocation request cap.

For a reviewed directory change, edit the seed directory, run `yarn collect:config validate`, generate an empty data migration with `yarn db:generate --custom --name directory_update`, and put the reviewed output of `yarn collect:config seed-sql` into that pending SQL migration. Keep the new journal entry later than the current applied history; do not rewrite applied migrations. Test the migration in an isolated database before applying it. These commands do not probe employer boards.

The SQL represents the **complete directory**, not a partial import: missing identities retire and disable existing entries. New identities start disabled; metadata updates preserve unchanged operator choices; explicitly reintroduced retired identities start disabled. Empty input retires everything. Jobs, observed outcomes and suppressions are never deleted by a directory update. Filter seeds insert missing disabled examples only and never overwrite database-edited filters. Deleting a filter seed does not delete its database row; filter administration is explicit.

- JSON seed files contain arrays of boards/searches. Unknown fields, missing required fields, wrong types, duplicate JSON object keys (even escaped equivalents), duplicate identities and duplicate normalized phrases/countries/work styles are rejected.
- Only `ashby` and `greenhouse` are supported. Lever and arbitrary URL targets are rejected. Board slugs and search IDs start with an ASCII alphanumeric character and contain only ASCII alphanumerics, `-` or `_`, up to 80 characters. No dots, paths, encodings, query strings or URL targets.
- `boardKey(board)` is exactly `provider:slug`. `boardUrl(provider, slug)` constructs exactly `https://jobs.ashbyhq.com/{slug}` or `https://boards.greenhouse.io/{slug}`. Contributed `boardUrl` must equal that value byte-for-byte. Outbound requests must use validated provider/slug construction, **never contributed URLs**, including provenance URLs. Attribution URLs are metadata only.
- Limits: 1 MiB per JSON file, 16 nesting levels, 500 boards, 50 searches, 30 phrases per phrase list, 120 characters per phrase, 200 per company/search name, 2 countries and 3 work styles. Board provenance requires an HTTPS attribution URL (up to 2048 characters, no credentials), nullable full lowercase commit hash, nullable valid `YYYY-MM-DD` crawl date and nullable license label (up to 120 characters).
- Searches require `id`, `name`, boolean `enabled`, a nonempty `titlePhrases` array, `countries`, `locationPhrases`, and boolean `allowUnknownLocation`. Only exact US/USA/United States/United States of America and CA/CAN/Canada aliases are supported in search countries (case/whitespace normalized). `workArrangements` and `allowUnknownWorkArrangement` may be omitted, defaulting to `[]` and `false`; otherwise they must have the correct types. Work styles are `remote`, `hybrid`, `onsite`.
- Within a search: any whole title phrase **AND** any configured structured country or explicit location phrase **AND** the optional work-style filter. Matching is case-insensitive with Unicode/whitespace/punctuation normalization and word boundaries (`AI` does not match `paid`). Enabled searches are OR'd, yielding their IDs in configuration order.
- Country matching uses reported structured country facts, never description text. Every reported location is considered. Location phrases are explicit operator alternatives to country matching, not inferred eligibility; e.g. configuring `remote` as a location phrase deliberately admits that reported text without claiming a country. Both location criteria arrays empty explicitly means unrestricted geography (including unknown). Otherwise unknown geography requires `allowUnknownLocation: true`, and only when **no** usable geographic fact exists anywhere on the job. A known foreign country/city/region is never made unknown just because it fails the filters. Remote/work-style/global-only labels establish no country.
- An empty work-style list means no work-style filter; otherwise an unknown arrangement requires `allowUnknownWorkArrangement: true`. A known excluded arrangement never passes via the unknown option. No work authorization, sponsorship or personal eligibility is inferred.
- `normalizeCountry` canonicalizes US/Canada aliases and preserves other nonempty countries as uppercase reported facts, rather than discarding foreign countries as unknown. `locationText(job)` retains all reported location text/city/region/country fields for storage/filtering, not descriptions or inferred geography.

## Contributions

Propose candidate records and their explicit directory migration through a reviewed pull request, with source provenance, attribution and original crawl date. Keep candidates disabled, preserve upstream attribution, run validation/matching and migration gates, and obtain maintainer review before an operator enables anything. A successful API response is not certification or a grant of job-content rights. Do not sweep the upstream directory, import Lever, or replace the pinned source without an explicit decision.

## Upstream license notice (verbatim)

```text
Creative Commons Attribution 4.0 International (CC BY 4.0)

Copyright (c) 2026 LastRound AI

The datasets and documentation in this repository are licensed under the
Creative Commons Attribution 4.0 International License.

You are free to share and adapt the material for any purpose, including
commercially, provided you give appropriate credit to LastRound AI and link to
https://lastroundai.com/blog/salary-transparency-study-2026

Full licence text: https://creativecommons.org/licenses/by/4.0/legalcode

Contact: contact@lastroundai.com
```
