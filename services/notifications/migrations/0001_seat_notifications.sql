DROP INDEX "notifications_candidate_revision_uq";--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "kind" text DEFAULT 'result' NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "detail" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "notifications_candidate_kind_revision_uq" ON "notifications" USING btree ("applicant_id","kind","revision");