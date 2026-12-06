CREATE TABLE "objections" (
	"id" serial PRIMARY KEY NOT NULL,
	"applicant_id" text NOT NULL,
	"shift" integer NOT NULL,
	"question" integer NOT NULL,
	"order_id" text NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"gateway_txn_id" text,
	"resolution" text,
	"refund_id" text,
	"refund_status" text DEFAULT 'none' NOT NULL,
	"refunded_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "objections" ADD CONSTRAINT "objections_applicant_id_applicants_applicant_id_fk" FOREIGN KEY ("applicant_id") REFERENCES "public"."applicants"("applicant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "objections_order_idx" ON "objections" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "objections_refund_idx" ON "objections" USING btree ("refund_id");--> statement-breakpoint
CREATE UNIQUE INDEX "objections_once_idx" ON "objections" USING btree ("applicant_id","shift","question");--> statement-breakpoint
CREATE INDEX "objections_review_idx" ON "objections" USING btree ("shift","question");