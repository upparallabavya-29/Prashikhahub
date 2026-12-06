CREATE TABLE "fee_payments" (
	"applicant_id" text PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"gateway_txn_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone,
	CONSTRAINT "fee_payments_status" CHECK ("fee_payments"."status" in ('pending', 'paid', 'failed')),
	CONSTRAINT "fee_payments_paid_has_txn" CHECK ("fee_payments"."status" <> 'paid' or "fee_payments"."gateway_txn_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "payment_notices" (
	"id" serial PRIMARY KEY NOT NULL,
	"order_id" text NOT NULL,
	"txn_id" text,
	"status" text NOT NULL,
	"source" text NOT NULL,
	"outcome" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fee_payments" ADD CONSTRAINT "fee_payments_applicant_id_applicants_applicant_id_fk" FOREIGN KEY ("applicant_id") REFERENCES "public"."applicants"("applicant_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "fee_payments_order_idx" ON "fee_payments" USING btree ("order_id");