CREATE TABLE "card_status" (
	"applicant_id" text PRIMARY KEY NOT NULL,
	"current_version" integer DEFAULT 0 NOT NULL,
	"invalidated_up_to" integer DEFAULT 0 NOT NULL,
	"centre" text,
	"shift" integer,
	"masked_name" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "result_rows" (
	"revision" integer NOT NULL,
	"applicant_id" text NOT NULL,
	"date_of_birth" text NOT NULL,
	"shift" integer NOT NULL,
	"raw_quarters" integer NOT NULL,
	"normalised" double precision NOT NULL,
	"rank" integer NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"release_id" integer NOT NULL,
	"explanation" jsonb,
	CONSTRAINT "result_rows_revision_applicant_id_pk" PRIMARY KEY("revision","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "revisions" (
	"revision" integer PRIMARY KEY NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"total" integer NOT NULL,
	"received" bigint DEFAULT 0 NOT NULL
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
CREATE INDEX "result_rows_applicant_idx" ON "result_rows" USING btree ("applicant_id");--> statement-breakpoint
CREATE INDEX "outbox_unsent_idx" ON "outbox" USING btree ("seq") WHERE "outbox"."sent_at" is null;