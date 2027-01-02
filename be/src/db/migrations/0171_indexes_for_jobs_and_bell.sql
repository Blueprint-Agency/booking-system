-- Writes to the two tables wait while their indexes are built, a few milliseconds
-- each, and reads do not. Give up rather than queue behind a slow request.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE INDEX "pt_requests_scheduled_idx" ON "pt_requests" USING btree ("tenant_id") WHERE "pt_requests"."status" = 'scheduled';--> statement-breakpoint
CREATE INDEX "stripe_payments_disputed_idx" ON "stripe_payments" USING btree ("tenant_id") WHERE "stripe_payments"."dispute_status" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "stripe_payments_reversed_idx" ON "stripe_payments" USING btree ("tenant_id") WHERE "stripe_payments"."refund_reversals" <> '[]'::jsonb;