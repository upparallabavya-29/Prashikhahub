CREATE TABLE "answer_keys" (
	"id" serial PRIMARY KEY NOT NULL,
	"shift" integer NOT NULL,
	"version" integer NOT NULL,
	"answers" jsonb NOT NULL,
	"reason" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "answer_keys_shift_version" UNIQUE("shift","version")
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" serial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"level" text NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"detail" jsonb
);
--> statement-breakpoint
CREATE TABLE "key_release_items" (
	"release_id" integer NOT NULL,
	"shift" integer NOT NULL,
	"answer_key_id" integer NOT NULL,
	CONSTRAINT "key_release_items_release_id_shift_pk" PRIMARY KEY("release_id","shift")
);
--> statement-breakpoint
CREATE TABLE "key_releases" (
	"id" serial PRIMARY KEY NOT NULL,
	"label" text NOT NULL,
	"reason" text NOT NULL,
	"normalisation_version" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "release_results" (
	"release_id" integer NOT NULL,
	"applicant_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"shift" integer NOT NULL,
	"answer_key_id" integer NOT NULL,
	"normalisation_version" text NOT NULL,
	"raw_quarters" integer NOT NULL,
	"normalised_centi" integer NOT NULL,
	"rank" integer,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	CONSTRAINT "release_results_release_id_applicant_id_pk" PRIMARY KEY("release_id","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "release_stats" (
	"release_id" integer NOT NULL,
	"shift" integer NOT NULL,
	"n" integer NOT NULL,
	"sum_q" bigint NOT NULL,
	"sum_sq_q" bigint NOT NULL,
	"mean" double precision NOT NULL,
	"sd" double precision NOT NULL,
	CONSTRAINT "release_stats_release_id_shift_pk" PRIMARY KEY("release_id","shift")
);
--> statement-breakpoint
CREATE TABLE "result_revisions" (
	"revision" serial PRIMARY KEY NOT NULL,
	"release_id" integer NOT NULL,
	"reason" text NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"emit_cursor" text,
	"emit_done" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "revision_explanations" (
	"revision" integer NOT NULL,
	"applicant_id" text NOT NULL,
	"explanation" jsonb NOT NULL,
	CONSTRAINT "revision_explanations_revision_applicant_id_pk" PRIMARY KEY("revision","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "scan_batches" (
	"batch_id" text PRIMARY KEY NOT NULL,
	"hub_id" text NOT NULL,
	"manifest" jsonb NOT NULL,
	"sheet_count" integer NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"ingested_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "scan_outcomes" (
	"batch_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"outcome" text NOT NULL,
	CONSTRAINT "scan_outcomes_batch_id_sheet_id_pk" PRIMARY KEY("batch_id","sheet_id")
);
--> statement-breakpoint
CREATE TABLE "scan_parts" (
	"batch_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"part" text NOT NULL,
	"sha256" text NOT NULL,
	"bytes" integer NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scan_parts_batch_id_sheet_id_part_pk" PRIMARY KEY("batch_id","sheet_id","part")
);
--> statement-breakpoint
CREATE TABLE "scores" (
	"sheet_id" text NOT NULL,
	"answer_key_id" integer NOT NULL,
	"applicant_id" text NOT NULL,
	"shift" integer NOT NULL,
	"quarters" integer NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"dropped" integer NOT NULL,
	"scored_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "scores_sheet_id_answer_key_id_pk" PRIMARY KEY("sheet_id","answer_key_id")
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"ordinal" bigserial NOT NULL,
	"sheet_id" text PRIMARY KEY NOT NULL,
	"applicant_id" text NOT NULL,
	"shift" integer NOT NULL,
	"batch_id" text NOT NULL,
	"image_key" text NOT NULL,
	"image_sha256" text NOT NULL,
	"answers" text,
	"status" text NOT NULL,
	"note" text,
	"resolved_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sheets_ordinal_unique" UNIQUE("ordinal")
);
--> statement-breakpoint
CREATE TABLE "subjects" (
	"applicant_id" text PRIMARY KEY NOT NULL,
	"full_name" text,
	"date_of_birth" text,
	"shift" integer,
	"centre" text,
	"seat_run_seq" integer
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
ALTER TABLE "key_release_items" ADD CONSTRAINT "key_release_items_release_id_key_releases_id_fk" FOREIGN KEY ("release_id") REFERENCES "public"."key_releases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "key_release_items" ADD CONSTRAINT "key_release_items_answer_key_id_answer_keys_id_fk" FOREIGN KEY ("answer_key_id") REFERENCES "public"."answer_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_results" ADD CONSTRAINT "release_results_release_id_key_releases_id_fk" FOREIGN KEY ("release_id") REFERENCES "public"."key_releases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_results" ADD CONSTRAINT "release_results_answer_key_id_answer_keys_id_fk" FOREIGN KEY ("answer_key_id") REFERENCES "public"."answer_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_stats" ADD CONSTRAINT "release_stats_release_id_key_releases_id_fk" FOREIGN KEY ("release_id") REFERENCES "public"."key_releases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "result_revisions" ADD CONSTRAINT "result_revisions_release_id_key_releases_id_fk" FOREIGN KEY ("release_id") REFERENCES "public"."key_releases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "revision_explanations" ADD CONSTRAINT "revision_explanations_revision_result_revisions_revision_fk" FOREIGN KEY ("revision") REFERENCES "public"."result_revisions"("revision") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scan_parts" ADD CONSTRAINT "scan_parts_batch_id_scan_batches_batch_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."scan_batches"("batch_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_answer_key_id_answer_keys_id_fk" FOREIGN KEY ("answer_key_id") REFERENCES "public"."answer_keys"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "release_results_rank_idx" ON "release_results" USING btree ("release_id","rank");--> statement-breakpoint
CREATE INDEX "scores_key_idx" ON "scores" USING btree ("answer_key_id");--> statement-breakpoint
CREATE INDEX "sheets_applicant_idx" ON "sheets" USING btree ("applicant_id");--> statement-breakpoint
CREATE INDEX "sheets_status_idx" ON "sheets" USING btree ("status");--> statement-breakpoint
CREATE INDEX "outbox_unsent_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."sent_at" is null;