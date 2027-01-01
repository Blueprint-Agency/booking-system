ALTER TABLE "stripe_payments" ADD COLUMN "fee_sgd" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "stripe_payments" ADD COLUMN "fee_next_try_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "stripe_payments_fee_missing_idx" ON "stripe_payments" USING btree ("tenant_id","created_at") WHERE "stripe_payments"."provider" = 'stripe' AND "stripe_payments"."fee_sgd" IS NULL;