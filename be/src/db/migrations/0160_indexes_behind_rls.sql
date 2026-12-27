-- Give up rather than queue: every read of a table waits behind a DROP INDEX that is itself waiting on a slow request.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Built first, while the old build can still read every table (its writes wait).
-- The dropping, which nobody can read through, is last and takes no time. An
-- index that replaces one of the same name is built under another until then.
CREATE INDEX "client_packages_purchased_idx" ON "client_packages" USING btree ("tenant_id","purchased_at");--> statement-breakpoint
CREATE INDEX "client_packages_trial_idx" ON "client_packages" USING btree ("tenant_id","client_id") WHERE "client_packages"."is_trial";--> statement-breakpoint
CREATE INDEX "classes_ends_at_idx" ON "classes" USING btree ("tenant_id","ends_at");--> statement-breakpoint
CREATE INDEX "pt_sessions_ends_at_idx" ON "pt_sessions" USING btree ("tenant_id","ends_at");--> statement-breakpoint
CREATE INDEX "bookings_check_in_pending_idx" ON "bookings" USING btree ("tenant_id","class_id") WHERE "bookings"."check_in_state" = 'pending';--> statement-breakpoint
CREATE INDEX "purchases_open_idx" ON "purchases" USING btree ("tenant_id") WHERE "purchases"."status" = 'open';--> statement-breakpoint
CREATE INDEX "purchases_refunded_idx" ON "purchases" USING btree ("tenant_id","refunded_at") WHERE "purchases"."status" = 'refunded';--> statement-breakpoint
CREATE INDEX "receipts_issued_idx" ON "receipts" USING btree ("tenant_id","issued_at","number");--> statement-breakpoint
CREATE INDEX "stripe_payments_refund_idx" ON "stripe_payments" USING btree ("tenant_id","purchase_id") WHERE "stripe_payments"."status" = 'refunded' OR "stripe_payments"."refund_requested_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "email_log_outcome_idx" ON "email_log" USING btree ("tenant_id","outcome_at","status","recipient_user_kind","recipient_user_id") WHERE "email_log"."outcome_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "email_log_sent_at_idx" ON "email_log" USING btree ("sent_at") WHERE "email_log"."sent_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "email_log_message_idx" ON "email_log" USING btree ("tenant_id","smtp_message_id") WHERE "email_log"."smtp_message_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "bookings_applied_promo_code_id_fk_new" ON "bookings" USING btree ("applied_promo_code_id") WHERE "bookings"."applied_promo_code_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "bookings_applied_promotion_id_fk_new" ON "bookings" USING btree ("applied_promotion_id") WHERE "bookings"."applied_promotion_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "bookings_classpass_confirmed_by_staff_id_fk_new" ON "bookings" USING btree ("classpass_confirmed_by_staff_id") WHERE "bookings"."classpass_confirmed_by_staff_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "bookings_pt_session_id_fk_new" ON "bookings" USING btree ("pt_session_id") WHERE "bookings"."pt_session_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "bookings_purchase_id_fk_new" ON "bookings" USING btree ("purchase_id") WHERE "bookings"."purchase_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "bookings_workshop_id_fk_new" ON "bookings" USING btree ("workshop_id") WHERE "bookings"."workshop_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "bookings_workshop_tier_id_fk_new" ON "bookings" USING btree ("workshop_tier_id") WHERE "bookings"."workshop_tier_id" IS NOT NULL;--> statement-breakpoint
DROP INDEX "classes_lifecycle_starts_idx";--> statement-breakpoint
DROP INDEX "pt_sessions_lifecycle_starts_idx";--> statement-breakpoint
DROP INDEX "purchases_status_idx";--> statement-breakpoint
DROP INDEX "email_log_status_idx";--> statement-breakpoint
DROP INDEX "bookings_tier_state_idx";--> statement-breakpoint
DROP INDEX "bookings_pt_session_idx";--> statement-breakpoint
DROP INDEX "bookings_check_in_state_idx";--> statement-breakpoint
DROP INDEX "bookings_applied_promo_code_id_fk_idx";--> statement-breakpoint
DROP INDEX "bookings_applied_promotion_id_fk_idx";--> statement-breakpoint
DROP INDEX "bookings_classpass_confirmed_by_staff_id_fk_idx";--> statement-breakpoint
DROP INDEX "bookings_pt_session_id_fk_idx";--> statement-breakpoint
DROP INDEX "bookings_purchase_id_fk_idx";--> statement-breakpoint
DROP INDEX "bookings_workshop_id_fk_idx";--> statement-breakpoint
DROP INDEX "bookings_workshop_tier_id_fk_idx";--> statement-breakpoint
ALTER INDEX "bookings_applied_promo_code_id_fk_new" RENAME TO "bookings_applied_promo_code_id_fk_idx";--> statement-breakpoint
ALTER INDEX "bookings_applied_promotion_id_fk_new" RENAME TO "bookings_applied_promotion_id_fk_idx";--> statement-breakpoint
ALTER INDEX "bookings_classpass_confirmed_by_staff_id_fk_new" RENAME TO "bookings_classpass_confirmed_by_staff_id_fk_idx";--> statement-breakpoint
ALTER INDEX "bookings_pt_session_id_fk_new" RENAME TO "bookings_pt_session_id_fk_idx";--> statement-breakpoint
ALTER INDEX "bookings_purchase_id_fk_new" RENAME TO "bookings_purchase_id_fk_idx";--> statement-breakpoint
ALTER INDEX "bookings_workshop_id_fk_new" RENAME TO "bookings_workshop_id_fk_idx";--> statement-breakpoint
ALTER INDEX "bookings_workshop_tier_id_fk_new" RENAME TO "bookings_workshop_tier_id_fk_idx";
