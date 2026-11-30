-- Consolidated development collection baseline after 0000_resume_documents.
-- Databases with the superseded collection history require an explicit development reset;
-- this is not an incremental upgrade from those migrations.
CREATE TABLE "collection_boards" (
	"source" text PRIMARY KEY NOT NULL,
	"config" jsonb NOT NULL,
	"verified_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_status" text NOT NULL,
	"last_message" text
);
--> statement-breakpoint
CREATE TABLE "collection_employers" (
	"source" text PRIMARY KEY NOT NULL,
	"board" jsonb NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"retired" boolean DEFAULT false NOT NULL,
	"last_attempted_at" timestamp with time zone,
	CONSTRAINT "collection_employers_identity" CHECK (coalesce(
        jsonb_typeof("collection_employers"."board") = 'object'
        AND jsonb_typeof("collection_employers"."board"->'provider') = 'string'
        AND "collection_employers"."board"->>'provider' IN ('ashby', 'greenhouse')
        AND jsonb_typeof("collection_employers"."board"->'slug') = 'string'
        AND "collection_employers"."board"->>'slug' ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$'
        AND "collection_employers"."source" = ("collection_employers"."board"->>'provider') || ':' || ("collection_employers"."board"->>'slug')
        AND jsonb_typeof("collection_employers"."board"->'boardUrl') = 'string'
        AND "collection_employers"."board"->>'boardUrl' = CASE "collection_employers"."board"->>'provider'
          WHEN 'ashby' THEN 'https://jobs.ashbyhq.com/'
          WHEN 'greenhouse' THEN 'https://boards.greenhouse.io/'
        END || ("collection_employers"."board"->>'slug')
        AND NOT ("collection_employers"."board" ? 'enabled'), false)),
	CONSTRAINT "collection_employers_retired_disabled" CHECK (NOT "collection_employers"."retired" OR NOT "collection_employers"."enabled")
);
--> statement-breakpoint
CREATE TABLE "collection_jobs" (
	"source" text NOT NULL,
	"source_job_id" text NOT NULL,
	"provider" text NOT NULL,
	"title" text NOT NULL,
	"company" text NOT NULL,
	"location_text" text NOT NULL,
	"payload" jsonb NOT NULL,
	"matched_search_ids" jsonb NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"first_observed_at" timestamp with time zone NOT NULL,
	"last_observed_at" timestamp with time zone NOT NULL,
	"inactive_at" timestamp with time zone,
	CONSTRAINT "collection_jobs_source_source_job_id_pk" PRIMARY KEY("source","source_job_id")
);
--> statement-breakpoint
CREATE TABLE "collection_provider_cooldowns" (
	"provider" text PRIMARY KEY NOT NULL,
	"blocked_until" timestamp with time zone NOT NULL,
	CONSTRAINT "collection_provider_cooldowns_provider" CHECK ("collection_provider_cooldowns"."provider" IN ('ashby', 'greenhouse'))
);
--> statement-breakpoint
CREATE TABLE "collection_reservations" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"account" text NOT NULL,
	"period" text NOT NULL,
	"search_id" text NOT NULL,
	"reserved" integer NOT NULL,
	"returned" integer,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "collection_reservation_bound" CHECK ("collection_reservations"."reserved" BETWEEN 1 AND 100 AND ("collection_reservations"."returned" IS NULL OR "collection_reservations"."returned" BETWEEN 0 AND "collection_reservations"."reserved"))
);
--> statement-breakpoint
CREATE TABLE "collection_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	"config" jsonb NOT NULL,
	"report" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "collection_searches" (
	"id" text PRIMARY KEY NOT NULL,
	"config" jsonb NOT NULL,
	CONSTRAINT "collection_searches_identity" CHECK (coalesce(
        jsonb_typeof("collection_searches"."config") = 'object'
        AND jsonb_typeof("collection_searches"."config"->'id') = 'string'
        AND "collection_searches"."id" ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$'
        AND "collection_searches"."config"->>'id' = "collection_searches"."id"
        AND jsonb_typeof("collection_searches"."config"->'enabled') = 'boolean', false))
);
--> statement-breakpoint
CREATE TABLE "collection_suppressions" (
	"source" text NOT NULL,
	"source_job_id" text NOT NULL,
	"deleted_at" timestamp with time zone NOT NULL,
	CONSTRAINT "collection_suppressions_source_source_job_id_pk" PRIMARY KEY("source","source_job_id")
);
--> statement-breakpoint
CREATE TABLE "collection_usage" (
	"account" text NOT NULL,
	"period" text NOT NULL,
	"used" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "collection_usage_account_period_pk" PRIMARY KEY("account","period"),
	CONSTRAINT "collection_usage_free_cap" CHECK ("collection_usage"."used" >= 0 AND "collection_usage"."used" <= 500)
);
--> statement-breakpoint
ALTER TABLE "collection_reservations" ADD CONSTRAINT "collection_reservations_run_id_collection_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."collection_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "collection_jobs_observed_idx" ON "collection_jobs" USING btree ("active","last_observed_at","source","source_job_id");--> statement-breakpoint
CREATE INDEX "collection_runs_started_idx" ON "collection_runs" USING btree ("started_at");
--> statement-breakpoint
-- Complete reviewed directory; retire removals without touching jobs or observed outcomes.
UPDATE "collection_employers" SET "retired" = true, "enabled" = false WHERE "source" NOT IN (E'ashby:ashby', E'ashby:linear', E'ashby:notion', E'ashby:openai', E'greenhouse:anthropic', E'greenhouse:figma', E'greenhouse:stripe');
--> statement-breakpoint
INSERT INTO "collection_employers" ("source", "board", "enabled", "retired") VALUES
(E'ashby:ashby', E'{"provider":"ashby","slug":"ashby","company":"Ashby","boardUrl":"https://jobs.ashbyhq.com/ashby","provenance":{"url":"https://github.com/fyrosofttech/lastroundai-hiring-data/blob/2816bfadd65b7bbec23701dd036bcc7496c729db/ats-directory/lastroundai-ats-company-directory-2026-08.csv","commit":"2816bfadd65b7bbec23701dd036bcc7496c729db","lastCrawled":"2026-07-12","license":"CC BY 4.0"}}'::jsonb, false, false),
(E'ashby:linear', E'{"provider":"ashby","slug":"linear","company":"Linear","boardUrl":"https://jobs.ashbyhq.com/linear","provenance":{"url":"https://github.com/fyrosofttech/lastroundai-hiring-data/blob/2816bfadd65b7bbec23701dd036bcc7496c729db/ats-directory/lastroundai-ats-company-directory-2026-08.csv","commit":"2816bfadd65b7bbec23701dd036bcc7496c729db","lastCrawled":"2026-07-17","license":"CC BY 4.0"}}'::jsonb, false, false),
(E'ashby:notion', E'{"provider":"ashby","slug":"notion","company":"Notion","boardUrl":"https://jobs.ashbyhq.com/notion","provenance":{"url":"https://github.com/fyrosofttech/lastroundai-hiring-data/blob/2816bfadd65b7bbec23701dd036bcc7496c729db/ats-directory/lastroundai-ats-company-directory-2026-08.csv","commit":"2816bfadd65b7bbec23701dd036bcc7496c729db","lastCrawled":"2026-07-17","license":"CC BY 4.0"}}'::jsonb, false, false),
(E'ashby:openai', E'{"provider":"ashby","slug":"openai","company":"OpenAI","boardUrl":"https://jobs.ashbyhq.com/openai","provenance":{"url":"https://github.com/fyrosofttech/lastroundai-hiring-data/blob/2816bfadd65b7bbec23701dd036bcc7496c729db/ats-directory/lastroundai-ats-company-directory-2026-08.csv","commit":"2816bfadd65b7bbec23701dd036bcc7496c729db","lastCrawled":"2026-07-17","license":"CC BY 4.0"}}'::jsonb, false, false),
(E'greenhouse:anthropic', E'{"provider":"greenhouse","slug":"anthropic","company":"Anthropic","boardUrl":"https://boards.greenhouse.io/anthropic","provenance":{"url":"https://github.com/fyrosofttech/lastroundai-hiring-data/blob/2816bfadd65b7bbec23701dd036bcc7496c729db/ats-directory/lastroundai-ats-company-directory-2026-08.csv","commit":"2816bfadd65b7bbec23701dd036bcc7496c729db","lastCrawled":"2026-07-17","license":"CC BY 4.0"}}'::jsonb, false, false),
(E'greenhouse:figma', E'{"provider":"greenhouse","slug":"figma","company":"Figma","boardUrl":"https://boards.greenhouse.io/figma","provenance":{"url":"https://github.com/fyrosofttech/lastroundai-hiring-data/blob/2816bfadd65b7bbec23701dd036bcc7496c729db/ats-directory/lastroundai-ats-company-directory-2026-08.csv","commit":"2816bfadd65b7bbec23701dd036bcc7496c729db","lastCrawled":"2026-07-17","license":"CC BY 4.0"}}'::jsonb, false, false),
(E'greenhouse:stripe', E'{"provider":"greenhouse","slug":"stripe","company":"Stripe","boardUrl":"https://boards.greenhouse.io/stripe","provenance":{"url":"https://github.com/fyrosofttech/lastroundai-hiring-data/blob/2816bfadd65b7bbec23701dd036bcc7496c729db/ats-directory/lastroundai-ats-company-directory-2026-08.csv","commit":"2816bfadd65b7bbec23701dd036bcc7496c729db","lastCrawled":"2026-07-17","license":"CC BY 4.0"}}'::jsonb, false, false)
ON CONFLICT ("source") DO UPDATE SET
  "board" = EXCLUDED."board",
  "enabled" = CASE WHEN "collection_employers"."retired" THEN false ELSE "collection_employers"."enabled" END,
  "retired" = false;
--> statement-breakpoint
-- Examples only: preserve database-edited filters on every subsequent migration.
INSERT INTO "collection_searches" ("id", "config") VALUES
(E'software-us-ca', E'{"id":"software-us-ca","name":"Illustrative software roles — US / Canada","enabled":false,"titlePhrases":["software engineer","software developer"],"countries":["US","CA"],"locationPhrases":[],"allowUnknownLocation":false,"workArrangements":[],"allowUnknownWorkArrangement":false}'::jsonb),
(E'data-us-ca', E'{"id":"data-us-ca","name":"Illustrative data roles — US / Canada","enabled":false,"titlePhrases":["data engineer","data scientist","data analyst"],"countries":["US","CA"],"locationPhrases":[],"allowUnknownLocation":false,"workArrangements":[],"allowUnknownWorkArrangement":false}'::jsonb),
(E'ai-us-ca', E'{"id":"ai-us-ca","name":"Illustrative AI roles — US / Canada","enabled":false,"titlePhrases":["AI","machine learning","artificial intelligence"],"countries":["US","CA"],"locationPhrases":[],"allowUnknownLocation":false,"workArrangements":[],"allowUnknownWorkArrangement":false}'::jsonb)
ON CONFLICT ("id") DO NOTHING;
