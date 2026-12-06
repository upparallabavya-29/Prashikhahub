CREATE TABLE "active_allocation" (
	"id" integer PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	CONSTRAINT "active_allocation_singleton" CHECK ("active_allocation"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "allocation_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" serial NOT NULL,
	"capacity_version_id" integer NOT NULL,
	"shift_policy" text NOT NULL,
	"status" text NOT NULL,
	"algorithm_version" text NOT NULL,
	"input_hash" text,
	"output_hash" text,
	"applicant_count" integer,
	"report" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "capacity_versions" (
	"id" serial PRIMARY KEY NOT NULL,
	"label" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "centre_capacity" (
	"version_id" integer NOT NULL,
	"centre" text NOT NULL,
	"district" text NOT NULL,
	"shift" integer NOT NULL,
	"seats_b" integer NOT NULL,
	"seats_g" integer NOT NULL,
	"seats_s" integer NOT NULL,
	"seats_u" integer NOT NULL,
	CONSTRAINT "centre_capacity_version_id_centre_shift_pk" PRIMARY KEY("version_id","centre","shift"),
	CONSTRAINT "centre_capacity_shift" CHECK ("centre_capacity"."shift" between 1 and 3),
	CONSTRAINT "centre_capacity_seats" CHECK (least("centre_capacity"."seats_b", "centre_capacity"."seats_g", "centre_capacity"."seats_s", "centre_capacity"."seats_u") >= 0)
);
--> statement-breakpoint
CREATE TABLE "eligible_applicants" (
	"applicant_id" text PRIMARY KEY NOT NULL,
	"applied_at" bigint NOT NULL,
	"preference_1" text NOT NULL,
	"preference_2" text NOT NULL,
	"preference_3" text NOT NULL,
	"needs_ground_floor" boolean NOT NULL,
	"needs_scribe" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "seat_assignments" (
	"run_id" uuid NOT NULL,
	"applicant_id" text NOT NULL,
	"centre" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_type" text NOT NULL,
	"seat_no" integer NOT NULL,
	"preference_rank" integer NOT NULL,
	"refused" boolean NOT NULL,
	CONSTRAINT "seat_assignments_run_id_applicant_id_pk" PRIMARY KEY("run_id","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"consumer" text NOT NULL,
	"message_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_message_id_pk" PRIMARY KEY("consumer","message_id")
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"id" uuid NOT NULL,
	"type" text NOT NULL,
	"envelope" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	CONSTRAINT "outbox_id_unique" UNIQUE("id")
);
--> statement-breakpoint
ALTER TABLE "active_allocation" ADD CONSTRAINT "active_allocation_run_id_allocation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."allocation_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "allocation_runs" ADD CONSTRAINT "allocation_runs_capacity_version_id_capacity_versions_id_fk" FOREIGN KEY ("capacity_version_id") REFERENCES "public"."capacity_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "centre_capacity" ADD CONSTRAINT "centre_capacity_version_id_capacity_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."capacity_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seat_assignments" ADD CONSTRAINT "seat_assignments_run_id_allocation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."allocation_runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seat_assignments" ADD CONSTRAINT "seat_assignments_applicant_id_eligible_applicants_applicant_id_fk" FOREIGN KEY ("applicant_id") REFERENCES "public"."eligible_applicants"("applicant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "seat_assignments_seat_idx" ON "seat_assignments" USING btree ("run_id","centre","shift","seat_no");--> statement-breakpoint
CREATE INDEX "outbox_unsent_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."sent_at" is null;