import { sql } from 'drizzle-orm'
import type { TestApp } from './harness'

/**
 * Make one email impossible to send at every studio, for a test that the act it
 * announces stands anyway: its `email_log` row is refused, so the sender throws
 * before anything reaches the mailer. Hands back the way to undo it.
 */
export async function refuseMail(harness: TestApp, slug: string): Promise<() => Promise<void>> {
  const name = sql.identifier(`refuse_mail_${slug}`)
  await harness.db.execute(sql`
    CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'mail refused by the test'; END $$`)
  await harness.db.execute(sql`
    CREATE TRIGGER ${name} BEFORE INSERT ON email_log FOR EACH ROW
    WHEN (NEW.template_slug = ${sql.raw(`'${slug}'`)}) EXECUTE FUNCTION ${name}()`)
  return async () => {
    await harness.db.execute(sql`DROP TRIGGER IF EXISTS ${name} ON email_log`)
    await harness.db.execute(sql`DROP FUNCTION IF EXISTS ${name}()`)
  }
}
