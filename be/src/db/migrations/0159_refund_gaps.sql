ALTER TABLE "stripe_payments" ADD COLUMN "part_refunds" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "stripe_payments" ADD COLUMN "dispute_id" text;--> statement-breakpoint
ALTER TABLE "stripe_payments" ADD COLUMN "dispute_status" text;--> statement-breakpoint
ALTER TABLE "stripe_payments" ADD COLUMN "disputed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "stripe_payments" ADD COLUMN "dispute_due_at" timestamp with time zone;