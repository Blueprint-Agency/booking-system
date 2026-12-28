CREATE TYPE "public"."operator_second_factor" AS ENUM('email', 'authenticator');--> statement-breakpoint
ALTER TYPE "public"."auth_event_kind" ADD VALUE 'two_factor_enrolled';--> statement-breakpoint
ALTER TYPE "public"."auth_event_kind" ADD VALUE 'backup_code_used';--> statement-breakpoint
ALTER TYPE "public"."auth_event_kind" ADD VALUE 'backup_codes_regenerated';--> statement-breakpoint
ALTER TYPE "public"."auth_event_kind" ADD VALUE 'two_factor_reset';--> statement-breakpoint
ALTER TABLE "platform_auth_sessions" ADD COLUMN "second_factor" "operator_second_factor";
