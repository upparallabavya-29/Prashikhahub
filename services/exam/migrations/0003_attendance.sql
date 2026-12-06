CREATE TABLE "attendance_marks" (
	"applicant_id" text NOT NULL,
	"centre" text NOT NULL,
	"status" text NOT NULL,
	"marked_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_marks_applicant_id_marked_at_status_pk" PRIMARY KEY("applicant_id","marked_at","status")
);
--> statement-breakpoint
CREATE TABLE "attendance_state" (
	"applicant_id" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"marked_at" timestamp with time zone NOT NULL
);
