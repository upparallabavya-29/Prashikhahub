CREATE TABLE "applicants" (
	"applicant_id" text PRIMARY KEY NOT NULL,
	"full_name" text NOT NULL,
	"date_of_birth" date NOT NULL,
	"applied_at" bigint NOT NULL,
	"preference_1" text NOT NULL,
	"preference_2" text NOT NULL,
	"preference_3" text NOT NULL,
	"needs_ground_floor" boolean NOT NULL,
	"needs_scribe" boolean NOT NULL,
	"fee_status" text NOT NULL,
	"eligibility_announced" boolean DEFAULT false NOT NULL,
	CONSTRAINT "applicants_fee_status" CHECK ("applicants"."fee_status" in ('unpaid', 'paid', 'waived'))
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
CREATE INDEX "applicants_to_announce_idx" ON "applicants" USING btree ("applicant_id") WHERE "applicants"."fee_status" <> 'unpaid' and not "applicants"."eligibility_announced";--> statement-breakpoint
CREATE INDEX "outbox_unsent_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."sent_at" is null;