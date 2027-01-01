-- The new column and the foreign keys lock `cancellations`, `bookings`, `staff_users` and `tenants` against
-- writes for a moment. Give up rather than queue: every booking write waits behind an ALTER that is itself
-- waiting on a slow request.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TYPE "public"."booking_change_actor" AS ENUM('client', 'staff', 'system');--> statement-breakpoint
CREATE TYPE "public"."booking_change_method" AS ENUM('qr', 'code', 'manual', 'client_app', 'system');--> statement-breakpoint
CREATE TYPE "public"."booking_status" AS ENUM('booked', 'attended', 'no_show', 'late_cancel', 'cancelled');--> statement-breakpoint
CREATE TABLE "booking_status_changes" (
	"tenant_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"booking_id" uuid NOT NULL,
	"from_status" "booking_status",
	"to_status" "booking_status" NOT NULL,
	"method" "booking_change_method" NOT NULL,
	"actor" "booking_change_actor" NOT NULL,
	"acted_by_staff_id" uuid,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cancellations" ADD COLUMN "late_cancel" boolean;--> statement-breakpoint
ALTER TABLE "booking_status_changes" ADD CONSTRAINT "booking_status_changes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_status_changes" ADD CONSTRAINT "booking_status_changes_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_status_changes" ADD CONSTRAINT "booking_status_changes_acted_by_staff_id_staff_users_id_fk" FOREIGN KEY ("acted_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "booking_status_changes_booking_created_idx" ON "booking_status_changes" USING btree ("booking_id","created_at");--> statement-breakpoint
CREATE INDEX "booking_status_changes_acted_by_staff_id_fk_idx" ON "booking_status_changes" USING btree ("acted_by_staff_id");--> statement-breakpoint
CREATE INDEX "booking_status_changes_tenant_id_fk_idx" ON "booking_status_changes" USING btree ("tenant_id");--> statement-breakpoint
-- Row-Level Security, written here as well as swept in by `ensureTenantIsolation`
-- on every deploy (src/db/roles.ts), as migration 0103 does. Nothing is
-- backfilled: a booking made before this table shows what its other rows still
-- say (services/bookings/status-history.ts), and nobody is named who was not
-- recorded.
ALTER TABLE "booking_status_changes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "booking_status_changes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "booking_status_changes"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);