CREATE TABLE "collection_request_budget" (
	"id" integer PRIMARY KEY NOT NULL,
	"hour_started_at" timestamp with time zone NOT NULL,
	"attempts" integer NOT NULL,
	"enable_attempts" integer NOT NULL,
	CONSTRAINT "collection_request_budget_single_row" CHECK ("collection_request_budget"."id" = 1),
	CONSTRAINT "collection_request_budget_bounds" CHECK ("collection_request_budget"."attempts" BETWEEN 1 AND 50
        AND "collection_request_budget"."enable_attempts" BETWEEN 0 AND least("collection_request_budget"."attempts", 10))
);
--> statement-breakpoint
ALTER TABLE "collection_employers" ADD COLUMN "sync_requested_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "collection_employers_pending_sync_idx" ON "collection_employers" USING btree ("sync_requested_at","source") WHERE "collection_employers"."enabled" AND NOT "collection_employers"."retired" AND "collection_employers"."sync_requested_at" IS NOT NULL;