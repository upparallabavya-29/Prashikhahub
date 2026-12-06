CREATE TABLE "admit_cards" (
	"ordinal" bigserial NOT NULL,
	"applicant_id" text PRIMARY KEY NOT NULL,
	"desired_version" integer NOT NULL,
	"ready_version" integer,
	"input_hash" text NOT NULL,
	"object_key" text,
	"checksum" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admit_cards_ordinal_unique" UNIQUE("ordinal")
);
--> statement-breakpoint
CREATE TABLE "card_audit" (
	"id" serial PRIMARY KEY NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"applicant_id" text NOT NULL,
	"action" text NOT NULL,
	"version" integer NOT NULL,
	"detail" jsonb
);
--> statement-breakpoint
CREATE TABLE "subjects" (
	"applicant_id" text PRIMARY KEY NOT NULL,
	"full_name" text,
	"date_of_birth" text,
	"photo_version" integer DEFAULT 1 NOT NULL,
	"photo_key" text,
	"centre" text,
	"shift" integer,
	"seat_no" integer,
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
CREATE INDEX "admit_cards_pending_idx" ON "admit_cards" USING btree ("ordinal") WHERE "admit_cards"."ready_version" is null;--> statement-breakpoint
CREATE INDEX "outbox_unsent_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."sent_at" is null;