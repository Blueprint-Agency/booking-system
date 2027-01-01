-- Who processed each sale: nullable, and nothing is backfilled. A sale nobody
-- was chosen for reads as its customer's where they bought it themselves, and as
-- Not set otherwise (services/billing/sale-processor.ts). The build still serving
-- goes on inserting sales without these columns.
--
-- It locks the four tables and `staff_users` against writes for a moment. Give up
-- rather than queue: every booking write waits behind an ALTER that is itself
-- waiting on a slow request.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TYPE "public"."sale_processor" AS ENUM('customer', 'staff');--> statement-breakpoint
ALTER TABLE "merch_orders" ADD COLUMN "processed_by" "sale_processor";--> statement-breakpoint
ALTER TABLE "merch_orders" ADD COLUMN "processed_by_staff_id" uuid;--> statement-breakpoint
ALTER TABLE "client_packages" ADD COLUMN "processed_by" "sale_processor";--> statement-breakpoint
ALTER TABLE "client_packages" ADD COLUMN "processed_by_staff_id" uuid;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "processed_by" "sale_processor";--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "processed_by_staff_id" uuid;--> statement-breakpoint
ALTER TABLE "purchases" ADD COLUMN "processed_by" "sale_processor";--> statement-breakpoint
ALTER TABLE "purchases" ADD COLUMN "processed_by_staff_id" uuid;--> statement-breakpoint
ALTER TABLE "merch_orders" ADD CONSTRAINT "merch_orders_processed_by_staff_id_staff_users_id_fk" FOREIGN KEY ("processed_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_packages" ADD CONSTRAINT "client_packages_processed_by_staff_id_staff_users_id_fk" FOREIGN KEY ("processed_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_processed_by_staff_id_staff_users_id_fk" FOREIGN KEY ("processed_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_processed_by_staff_id_staff_users_id_fk" FOREIGN KEY ("processed_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "merch_orders_processed_by_staff_id_fk_idx" ON "merch_orders" USING btree ("processed_by_staff_id") WHERE "merch_orders"."processed_by_staff_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "client_packages_processed_by_staff_id_fk_idx" ON "client_packages" USING btree ("processed_by_staff_id") WHERE "client_packages"."processed_by_staff_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "bookings_processed_by_staff_id_fk_idx" ON "bookings" USING btree ("processed_by_staff_id") WHERE "bookings"."processed_by_staff_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "purchases_processed_by_staff_id_fk_idx" ON "purchases" USING btree ("processed_by_staff_id") WHERE "purchases"."processed_by_staff_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "merch_orders" ADD CONSTRAINT "merch_orders_processed_by_shape" CHECK (("merch_orders"."processed_by" IS NOT DISTINCT FROM 'staff') = ("merch_orders"."processed_by_staff_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "client_packages" ADD CONSTRAINT "client_packages_processed_by_shape" CHECK (("client_packages"."processed_by" IS NOT DISTINCT FROM 'staff') = ("client_packages"."processed_by_staff_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_processed_by_shape" CHECK (("bookings"."processed_by" IS NOT DISTINCT FROM 'staff') = ("bookings"."processed_by_staff_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_processed_by_shape" CHECK (("purchases"."processed_by" IS NOT DISTINCT FROM 'staff') = ("purchases"."processed_by_staff_id" IS NOT NULL));