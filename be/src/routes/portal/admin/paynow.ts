import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { tenantId } from '../../../middleware/tenant'
import { ERROR_CODES } from '../../../shared/error-codes'
import { providerAccountStatus } from '../../../services/billing/provider-credentials'
import {
  PAYNOW_QR_MAX_BYTES,
  PAYNOW_QR_TOO_LARGE,
  readPaynowSettings,
  savePaynowSettings,
  setPaynowQr,
  type PaynowSettings,
} from '../../../services/paynow/settings'
import {
  confirmPaynowPayment,
  listDecidedPaynowPayments,
  listPendingPaynowPayments,
  paynowTotalSgd,
  refundPaynowPayment,
  rejectPaynowPayment,
} from '../../../services/paynow/payments'
import { undoPaynowConfirmation } from '../../../services/paynow/undo'
import { MULTIPART_ENVELOPE_BYTES, uploadedFile } from '../../uploaded-file'
import { paynowPaymentView } from './paynow-view'

const idParam = z.object({ id: z.string().uuid() })
const reasonBody = z.object({ reason: z.string().min(1).max(500) })

const settingsBody = z.object({
  enabled: z.boolean(),
  whatsapp_number: z.string().max(40).nullable(),
  whatsapp_message: z.string().max(2000).nullable(),
})

const settingsView = async (tid: string, s: PaynowSettings) => ({
  enabled: s.enabled,
  qr_url: s.qrUrl,
  whatsapp_number: s.whatsappNumber,
  whatsapp_message: s.whatsappMessage,
  // Whether members can pay by card as well: the page says which ways of paying the studio has.
  card_payments: (await providerAccountStatus(tid)).configured,
})

/**
 * PayNow paid straight to the studio: the payments members say they made, for
 * staff to confirm, and the studio's own settings for it (the switch, the QR,
 * the WhatsApp number and message).
 */
const app = new Hono()
  .get('/payments', async c => {
    const tid = tenantId(c)
    const [pending, decided] = await Promise.all([listPendingPaynowPayments(tid), listDecidedPaynowPayments(tid)])
    return c.json({
      pending: pending.map(paynowPaymentView),
      pending_sgd: paynowTotalSgd(pending),
      decided: decided.map(paynowPaymentView),
    })
  })
  // The money is in the studio's account: record it and grant what was bought.
  .post('/payments/:id/confirm', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    await confirmPaynowPayment(tenantId(c), id, c.get('staffUserId'))
    c.set('auditTarget', { table: 'paynow_payments', id })
    return c.json({ confirmed: true })
  })
  .post('/payments/:id/reject', zValidator('param', idParam), zValidator('json', reasonBody), async c => {
    const { id } = c.req.valid('param')
    await rejectPaynowPayment(tenantId(c), id, c.req.valid('json').reason, c.get('staffUserId'))
    c.set('auditTarget', { table: 'paynow_payments', id })
    return c.json({ rejected: true })
  })
  // Confirmed by mistake: takes back what it granted, and the payment waits on staff again.
  .post('/payments/:id/undo', zValidator('param', idParam), async c => {
    const { id } = c.req.valid('param')
    await undoPaynowConfirmation(tenantId(c), id, c.get('staffUserId'))
    c.set('auditTarget', { table: 'paynow_payments', id })
    return c.json({ undone: true })
  })
  // Records money the studio has already sent back itself.
  .post('/payments/:id/refund', zValidator('param', idParam), zValidator('json', reasonBody), async c => {
    const { id } = c.req.valid('param')
    await refundPaynowPayment(tenantId(c), id, c.req.valid('json').reason, c.get('staffUserId'))
    c.set('auditTarget', { table: 'paynow_payments', id })
    return c.json({ refunded: true })
  })
  .get('/settings', async c => c.json(await settingsView(tenantId(c), await readPaynowSettings(tenantId(c)))))
  .put('/settings', zValidator('json', settingsBody), async c => {
    const body = c.req.valid('json')
    const saved = await savePaynowSettings(
      tenantId(c),
      { enabled: body.enabled, whatsappNumber: body.whatsapp_number, whatsappMessage: body.whatsapp_message },
      c.get('staffUserId'),
    )
    c.set('auditTarget', { table: 'tenant_paynow_settings', id: tenantId(c) })
    return c.json(await settingsView(tenantId(c), saved))
  })
  .post(
    '/settings/qr',
    bodyLimit({
      maxSize: PAYNOW_QR_MAX_BYTES + MULTIPART_ENVELOPE_BYTES,
      onError: c => c.json({ error: ERROR_CODES.image_too_large, message: PAYNOW_QR_TOO_LARGE }, 413),
    }),
    async c => {
      const file = await uploadedFile(c, { code: 'image_required', message: 'Attach a JPG, PNG or WebP picture.' })
      const saved = await setPaynowQr(
        tenantId(c),
        { contentType: file.type, bytes: new Uint8Array(await file.arrayBuffer()) },
        c.get('staffUserId'),
      )
      c.set('auditTarget', { table: 'tenant_paynow_settings', id: tenantId(c) })
      return c.json(await settingsView(tenantId(c), saved))
    },
  )

export default app
