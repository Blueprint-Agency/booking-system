ALTER TABLE "clients" ADD COLUMN "booking_banned_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "clients" ADD COLUMN "booking_ban_reason" text;
