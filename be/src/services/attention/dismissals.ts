import { and, eq, gt } from 'drizzle-orm'
import { db } from '../../db'
import { attentionDismissals } from '../../db/schema/attention'
import { auditLog } from '../../db/schema/ledger'
import { now as clockNow } from '../../lib/clock'
import { AppError, ForbiddenError, NotFoundError } from '../../shared/errors'
import { contextFor, type AttentionCaller } from './index'
import { providers } from './registry'

/**
 * Dismissals: the studio's decision that a dismissable Attention
 * item needs nothing done. It hides the item for every admin, is recorded once
 * per item, and is audited under the admin's name. The admin who made it can
 * take it back for a few minutes (`undoDismissal`); after that it stands.
 */

/** The panel offers Undo for some seconds; this leaves room for a slow request, and no more. */
const UNDO_FOR_MS = 5 * 60 * 1000

type Dismissal = { kind: string; subjectId: string }

const recordAct = (caller: AttentionCaller, action: string, d: Dismissal) =>
  db.insert(auditLog).values({
    tenantId: caller.tenantId,
    actorStaffId: caller.staffId,
    actorType: 'staff',
    action,
    targetTable: 'attention_dismissals',
    targetId: d.subjectId,
    payload: { kind: d.kind, subject_id: d.subjectId },
  })

/**
 * Dismiss one item. `403` for a caller who is not an admin; `422
 * not_dismissable` for a kind that is not (the route has already refused a kind
 * the registry does not hold, as an invalid request); `404` when the
 * item is not open now (never was, resolved, or already dismissed).
 */
export async function dismissItem(caller: AttentionCaller, input: Dismissal): Promise<void> {
  if (caller.role !== 'admin') throw new ForbiddenError('forbidden_role')
  const provider = providers.find(p => p.kind === input.kind)
  if (!provider || !provider.dismissLabel || !provider.isOpen) throw new AppError(422, 'not_dismissable')

  const ctx = await contextFor(caller)
  if (!provider.appliesTo(ctx) || !(await provider.isOpen(ctx, input.subjectId))) throw new NotFoundError('not_found')

  const inserted = await db
    .insert(attentionDismissals)
    .values({
      tenantId: caller.tenantId,
      kind: provider.kind,
      subjectId: input.subjectId,
      dismissedByStaffId: caller.staffId,
      dismissedAt: ctx.now,
    })
    .onConflictDoNothing()
    .returning({ id: attentionDismissals.id })
  // Dismissed a moment ago by someone else: no longer open.
  if (inserted.length === 0) throw new NotFoundError('not_found')

  await recordAct(caller, 'attention.dismissed', input)
}

/**
 * Take back a dismissal the caller made a moment ago: the item is open again
 * for every admin, if its situation still holds. `404` when there is none of
 * theirs from the last few minutes.
 */
export async function undoDismissal(caller: AttentionCaller, input: Dismissal): Promise<void> {
  if (caller.role !== 'admin') throw new ForbiddenError('forbidden_role')
  const undone = await db
    .delete(attentionDismissals)
    .where(
      and(
        eq(attentionDismissals.tenantId, caller.tenantId),
        eq(attentionDismissals.kind, input.kind),
        eq(attentionDismissals.subjectId, input.subjectId),
        eq(attentionDismissals.dismissedByStaffId, caller.staffId),
        gt(attentionDismissals.dismissedAt, new Date(clockNow().getTime() - UNDO_FOR_MS)),
      ),
    )
    .returning({ id: attentionDismissals.id })
  if (undone.length === 0) throw new NotFoundError('not_found')

  await recordAct(caller, 'attention.dismissal_undone', input)
}
