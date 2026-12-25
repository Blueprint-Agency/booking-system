ALTER TABLE "bookings" ADD COLUMN "classpass_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bookings" ADD COLUMN "classpass_confirmed_by_staff_id" uuid;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_classpass_confirmed_by_staff_id_staff_users_id_fk" FOREIGN KEY ("classpass_confirmed_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bookings_classpass_confirmed_by_staff_id_fk_idx" ON "bookings" USING btree ("classpass_confirmed_by_staff_id");--> statement-breakpoint
-- Every ClassPass booking made before confirmation existed counts as already
-- seen, so the ClassPass page doesn't list a studio's whole history as New.
-- Who confirmed it is unknown, so it stays null.
UPDATE "bookings" SET "classpass_confirmed_at" = "booked_at" WHERE "source" = 'classpass' AND "classpass_confirmed_at" IS NULL;
