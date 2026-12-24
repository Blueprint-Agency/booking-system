import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import { sql } from 'drizzle-orm'
import * as schema from '../schema'
import { tenantOrigin } from '../../lib/allowed-origins'
import { buildEmailTemplates } from './email-copy'
import { provisioningFor } from './provisioning'
import type { SeededTenant } from './tenants'

/** Anything that can run a statement: the pool, or a transaction on it. */
type TemplateWriter = Pick<PostgresJsDatabase<typeof schema>, 'execute'>

/**
 * **Test fixture.** Write the `email_templates` rows a studio was given when it
 * was created, before emails were rendered from code
 * (`services/notifications/email-copy.ts`).
 *
 * No product code calls this, and nothing reads the rows it writes. The older
 * studios still hold them until a later deploy drops the table, and the tests
 * of the migrations that rewrote them need studios that look like those. It
 * goes, with `./email-copy.ts` beside it, when the table does.
 */
export async function seedEmailTemplates(db: TemplateWriter, tenant: SeededTenant) {
  const clientUrl = tenantOrigin('client', tenant.slug)
  const portalUrl = tenantOrigin('portal', tenant.slug)
  if (!clientUrl || !portalUrl) {
    // Invariant: `FRONTEND_URLS` names a wildcard per app — boot checks it (`lib/allowed-origins.ts`).
    throw new Error(
      `cannot seed email templates for ${tenant.slug}: this environment configures no tenant ` +
        `origin wildcard for the ${clientUrl ? 'portal' : 'client'} app, so there is no honest ` +
        'URL to bake into the copy. Set FRONTEND_URLS.',
    )
  }

  const templates = buildEmailTemplates({
    clientUrl,
    portalUrl,
    // The name as the rows held it, a placeholder, and the premises of a fixture that has some.
    studio: { name: '{{studio_name}}', footer: provisioningFor({ id: tenant.id })?.emailFooter },
  })
  for (const t of templates) {
    await db.execute(sql`
      INSERT INTO email_templates (tenant_id, slug, subject, body_html)
      VALUES (${tenant.id}::uuid, ${t.slug}, ${t.subject}, ${t.bodyHtml})
      ON CONFLICT (tenant_id, slug) DO UPDATE
        SET subject = EXCLUDED.subject,
            body_html = EXCLUDED.body_html,
            updated_at = now()
    `)
  }
}
