CREATE TYPE "public"."payment_provider" AS ENUM('stripe', 'paynow');--> statement-breakpoint
CREATE TYPE "public"."paynow_payment_status" AS ENUM('awaiting', 'submitted', 'confirmed', 'rejected', 'cancelled');--> statement-breakpoint
CREATE TABLE "paynow_payments" (
	"tenant_id" uuid NOT NULL,
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"purchase_id" uuid NOT NULL,
	"amount_sgd" numeric(10, 2) NOT NULL,
	"status" "paynow_payment_status" DEFAULT 'awaiting' NOT NULL,
	"submitted_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	"decided_by_staff_id" uuid,
	"reject_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tenant_paynow_settings" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"qr_r2_key" text,
	"whatsapp_number" text,
	"whatsapp_message" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by_staff_id" uuid
);
--> statement-breakpoint
ALTER TABLE "stripe_payments" ADD COLUMN "provider" "payment_provider" DEFAULT 'stripe' NOT NULL;--> statement-breakpoint
ALTER TABLE "paynow_payments" ADD CONSTRAINT "paynow_payments_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paynow_payments" ADD CONSTRAINT "paynow_payments_purchase_id_purchases_id_fk" FOREIGN KEY ("purchase_id") REFERENCES "public"."purchases"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "paynow_payments" ADD CONSTRAINT "paynow_payments_decided_by_staff_id_staff_users_id_fk" FOREIGN KEY ("decided_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_paynow_settings" ADD CONSTRAINT "tenant_paynow_settings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_paynow_settings" ADD CONSTRAINT "tenant_paynow_settings_updated_by_staff_id_staff_users_id_fk" FOREIGN KEY ("updated_by_staff_id") REFERENCES "public"."staff_users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "paynow_payments_purchase_id_fk_idx" ON "paynow_payments" USING btree ("purchase_id");--> statement-breakpoint
CREATE INDEX "paynow_payments_decided_by_staff_id_fk_idx" ON "paynow_payments" USING btree ("decided_by_staff_id");--> statement-breakpoint
CREATE UNIQUE INDEX "paynow_payments_purchase_unique" ON "paynow_payments" USING btree ("tenant_id","purchase_id");--> statement-breakpoint
CREATE INDEX "paynow_payments_status_idx" ON "paynow_payments" USING btree ("tenant_id","status","submitted_at");--> statement-breakpoint
CREATE INDEX "tenant_paynow_settings_updated_by_staff_id_fk_idx" ON "tenant_paynow_settings" USING btree ("updated_by_staff_id");
