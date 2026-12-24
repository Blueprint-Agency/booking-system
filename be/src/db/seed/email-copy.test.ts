import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { buildEmailTemplates } from './email-copy'

/**
 * The old stored copy is frozen (`./email-copy.ts`): the tests of the
 * migrations that rewrote `email_templates` compare against it, so an edit
 * meant for today's emails (`services/notifications/email-copy.ts`) would break
 * them, or worse, quietly change what they prove. Goes with the table.
 */
test('the frozen copy of the stored templates has not changed', () => {
  const templates = buildEmailTemplates({
    clientUrl: 'https://app.test',
    portalUrl: 'https://portal.test',
    studio: { name: '{{studio_name}}', footer: 'One Test Street.' },
  })
  assert.equal(
    createHash('sha256').update(JSON.stringify(templates)).digest('hex'),
    '6dd681849e3bee4b059a9bd7d8c8f078b52d5e35f6004568f3d618ebcb7f501d',
    "this is not today's wording: change services/notifications/email-copy.ts instead",
  )
})
