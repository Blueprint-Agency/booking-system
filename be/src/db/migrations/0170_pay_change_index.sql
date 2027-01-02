-- Give up rather than queue: audit rows are written by nearly every request, and each waits behind this.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- Finance marks the rows whose pay was changed, and read the whole audit log to find them.
CREATE INDEX "audit_log_pay_change_idx" ON "audit_log" USING btree ("tenant_id","target_id") WHERE "audit_log"."payload"->'detail'->'pay'->'from_sgd' is distinct from "audit_log"."payload"->'detail'->'pay'->'to_sgd';
