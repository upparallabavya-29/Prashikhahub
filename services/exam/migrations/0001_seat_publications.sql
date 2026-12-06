CREATE TABLE "seat_publications" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"cursor" text,
	"done" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "seat_publications" ADD CONSTRAINT "seat_publications_run_id_allocation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."allocation_runs"("id") ON DELETE no action ON UPDATE no action;