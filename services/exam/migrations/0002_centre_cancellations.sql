CREATE TABLE "centre_cancellations" (
	"run_id" uuid PRIMARY KEY NOT NULL,
	"previous_run_id" uuid NOT NULL,
	"centre" text NOT NULL,
	"reason" text NOT NULL,
	"requested_by" text NOT NULL,
	"moved" integer NOT NULL,
	"cursor" text,
	"done" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "centre_cancellations_centre_unique" UNIQUE("centre")
);
--> statement-breakpoint
ALTER TABLE "centre_cancellations" ADD CONSTRAINT "centre_cancellations_run_id_allocation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."allocation_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "centre_cancellations" ADD CONSTRAINT "centre_cancellations_previous_run_id_allocation_runs_id_fk" FOREIGN KEY ("previous_run_id") REFERENCES "public"."allocation_runs"("id") ON DELETE no action ON UPDATE no action;