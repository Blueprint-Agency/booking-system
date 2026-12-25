import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { zValidator } from '@hono/zod-validator'
import { tenantId } from '../../../middleware/tenant'
import { readBusinessDetails, saveBusinessDetails } from '../../../services/tenants/business-details'
import {
  LOGO_MAX_BYTES,
  LOGO_TOO_LARGE,
  readStudioLogo,
  removeStudioLogo,
  setStudioLogo,
} from '../../../services/tenants/logo'
import { ERROR_CODES } from '../../../shared/error-codes'
import { businessDetailsBody, businessDetailsInput, serializeBusinessDetails } from '../../business-details'
import { MULTIPART_ENVELOPE_BYTES, uploadedFile } from '../../uploaded-file'

/**
 * The studio's own settings. Today its Business details: the
 * Business name it trades under, what its Receipts print beside it and the
 * prefix their numbers carry, with the number the next Receipt will take.
 * Saving them reaches only Receipts issued afterwards. Its logo is beside them,
 * uploaded and removed on its own.
 */
const app = new Hono()
  .get('/business-details', async c => c.json(serializeBusinessDetails(await readBusinessDetails(tenantId(c)))))
  .put('/business-details', zValidator('json', businessDetailsBody), async c => {
    const view = await saveBusinessDetails(tenantId(c), businessDetailsInput(c.req.valid('json')))
    return c.json(serializeBusinessDetails(view))
  })
  .get('/logo', async c => c.json({ logo_url: await readStudioLogo(tenantId(c)) }))
  .post(
    '/logo',
    bodyLimit({
      maxSize: LOGO_MAX_BYTES + MULTIPART_ENVELOPE_BYTES,
      onError: c => c.json({ error: ERROR_CODES.image_too_large, message: LOGO_TOO_LARGE }, 413),
    }),
    async c => {
      const file = await uploadedFile(c, { code: 'image_required', message: 'Attach a PNG or JPG picture.' })
      const logoUrl = await setStudioLogo(tenantId(c), {
        contentType: file.type,
        bytes: new Uint8Array(await file.arrayBuffer()),
      })
      c.set('auditTarget', { table: 'tenant_settings', id: tenantId(c) })
      return c.json({ logo_url: logoUrl })
    },
  )
  .delete('/logo', async c => {
    await removeStudioLogo(tenantId(c))
    c.set('auditTarget', { table: 'tenant_settings', id: tenantId(c) })
    return c.json({ logo_url: null })
  })

export default app
