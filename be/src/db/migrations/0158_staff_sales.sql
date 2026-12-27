ALTER TYPE "public"."payment_provider" ADD VALUE 'manual';--> statement-breakpoint
ALTER TABLE "client_packages" DROP CONSTRAINT "client_packages_complimentary_free";--> statement-breakpoint
ALTER TABLE "client_packages" ADD CONSTRAINT "client_packages_complimentary_free" CHECK (NOT "client_packages"."complimentary" OR "client_packages"."amount_paid_sgd" = 0);