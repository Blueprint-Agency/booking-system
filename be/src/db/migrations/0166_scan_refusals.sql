-- The foreign keys lock `bookings` and `tenants` against writes for a moment. Give up rather than queue:
-- every booking write waits behind an ALTER that is itself waiting on a slow request.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "scan_refusals" (
	"tenant_id" uuid NOT NULL,
	"booking_id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"refused_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "scan_refusals" ADD CONSTRAINT "scan_refusals_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scan_refusals" ADD CONSTRAINT "scan_refusals_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scan_refusals_tenant_id_fk_idx" ON "scan_refusals" USING btree ("tenant_id");