CREATE TABLE "fee_waivers" (
	"applicant_id" text PRIMARY KEY NOT NULL,
	"granted_by" text NOT NULL,
	"reason" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL
);
