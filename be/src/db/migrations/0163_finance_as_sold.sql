-- Give up rather than queue: every read of these tables waits behind an ALTER that is itself waiting on a slow request.
-- The migrator runs all that is pending in one transaction, so this holds for 0164 too, and giving up undoes the lot.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "client_packages" ADD COLUMN "sold_location_id" uuid;--> statement-breakpoint
ALTER TABLE "client_packages" ADD COLUMN "sold_add_on_sgd" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "purchases" ADD COLUMN "corporate_package_id" uuid;--> statement-breakpoint
ALTER TABLE "purchases" ADD COLUMN "corrected_sgd" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "purchases" ADD COLUMN "sold_location_id" uuid;--> statement-breakpoint
ALTER TABLE "stripe_payments" ADD COLUMN "refund_reversals" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
-- The indexes are on the columns above, so they cannot come first; they come before the keys, which lock two tables more.
CREATE INDEX "client_packages_sold_location_id_fk_idx" ON "client_packages" USING btree ("sold_location_id");--> statement-breakpoint
CREATE INDEX "purchases_corporate_package_id_fk_idx" ON "purchases" USING btree ("corporate_package_id");--> statement-breakpoint
CREATE INDEX "purchases_sold_location_id_fk_idx" ON "purchases" USING btree ("sold_location_id");--> statement-breakpoint
ALTER TABLE "client_packages" ADD CONSTRAINT "client_packages_sold_location_id_locations_id_fk" FOREIGN KEY ("sold_location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_corporate_package_id_corporate_packages_id_fk" FOREIGN KEY ("corporate_package_id") REFERENCES "public"."corporate_packages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_sold_location_id_locations_id_fk" FOREIGN KEY ("sold_location_id") REFERENCES "public"."locations"("id") ON DELETE restrict ON UPDATE no action;
