ALTER TABLE "applicants" ADD COLUMN "photo_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "applicants" ADD COLUMN "photo_key" text;