import cron from 'node-cron'
import { logContext, logger, reportError, runWithLogContext } from '../shared/logger'
import { withTenant } from '../db'
import { listJobTenants, type JobTenant } from '../services/tenants/tenants'
import { releaseExpiredFormerSlugs } from '../services/tenants/former-slugs'
import { suspendEndedTerms } from '../services/tenants/term'
import { SLOT_CRON, isDailySlot } from './local-time'
import { expireStaleSessions, completeEndedPtSessions } from '../services/pt-sessions/cancel'
import { expirePackages, sendLapsingAlerts } from '../services/packages/expire'
import { expireWaitlists } from '../services/waitlist/line'
import { pruneStaffUpdates } from '../services/attention/updates'
import { sendCheckInNags } from '../services/bookings/check-in-nag'
import { sendsScheduledMail } from '../services/notifications/scheduled-mail'
import { loadFeatureFlags } from '../services/feature-flags'
import { captureStripeFees } from '../services/billing/stripe-fees'
import { now } from '../lib/clock'

/** Far past any real run, which takes under a second plus its mail. */
const RUN_LIMIT_MS = 15 * 60_000

/** How long one tick goes on asking Stripe for fees: well inside `RUN_LIMIT_MS`. What is left waits for the next. */
const FEE_RUN_MS = 10 * 60_000

/**
 * Wrap a cron handler so a thrown error (or rejected promise) is caught and
 * logged — instead of bubbling up as an unhandledRejection that could take
 * the process down. A failed run is logged; the schedule keeps ticking, so
 * the next run proceeds normally.
 *
 * The run gets a log context of its own carrying `job`, so every line written
 * inside it says which job wrote it. A run that finished leaves one `info` line
 * with `outcome=ok` — the heartbeat that says the job ran at all.
 *
 * A run still going after `limitMs` is logged as failed and no longer waited
 * for. It is not stopped, but the schedule is `noOverlap`, so a run that never
 * ended would otherwise keep every later tick from running until a restart.
 */
export function safeJob(name: string, fn: () => Promise<unknown> | unknown, limitMs = RUN_LIMIT_MS) {
  return () =>
    runWithLogContext({ job: name }, async () => {
      const start = performance.now()
      let timer: NodeJS.Timeout | undefined
      const overdue = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`cron job still running after ${limitMs} ms`)), limitMs)
      })
      try {
        await Promise.race([fn(), overdue])
        logger.info({ outcome: 'ok', ms: Math.round(performance.now() - start) }, 'cron job ok')
      } catch (err) {
        logger.error({ outcome: 'error', err }, 'cron job failed')
      } finally {
        clearTimeout(timer)
      }
    })
}

/**
 * Run a job once per tenant, each pass inside that tenant's database context.
 *
 * Jobs have no request, so nothing has set `app.tenant_id` for them — and with
 * Row-Level Security live, a job that runs without it reads zero rows and
 * quietly does nothing. The jobs themselves are unchanged cross-tenant sweeps;
 * this is what narrows each sweep to one studio, so per-tenant behaviour comes
 * out of the policy rather than out of every job remembering to filter.
 *
 * One tenant's failure is logged and does not stop the rest — otherwise a single
 * broken studio would freeze every other studio's credit refunds.
 *
 * `due` is what makes a *daily* job tenant-aware in time as well as in data: the
 * cron grid ticks for everyone, and each tenant's own clock decides whether this
 * tick is its moment. Jobs on a fixed interval ("every 5 minutes") pass no `due`
 * and run on every tick, since an interval means the same thing in every zone.
 */
function perTenant(
  name: string,
  fn: () => Promise<unknown> | unknown,
  due?: (tenant: JobTenant, at: Date) => boolean,
) {
  return forEachTenant(
    name,
    tenant =>
      withTenant(tenant.id, async () => {
        await fn()
      }),
    due,
  )
}

/**
 * The fan-out alone, with no context opened: for a job that waits on a vendor
 * between its reads and writes, and so opens its own short `withTenant`s rather
 * than hold one transaction across every call.
 */
function forEachTenant(
  name: string,
  step: (tenant: JobTenant) => Promise<unknown>,
  due?: (tenant: JobTenant, at: Date) => boolean,
) {
  return async () => {
    const at = now()
    for (const tenant of await listJobTenants()) {
      const tenantId = tenant.id
      try {
        // Inside the try: an unknown IANA zone on one tenant's row must not
        // stop the sweep for the others.
        if (due && !due(tenant, at)) continue
        // A context per step, so the Tenant's id is on this step's lines and
        // gone again before the next Tenant's.
        // `job` again because the boot-time sweep runs outside `safeJob`.
        await runWithLogContext({ ...logContext(), job: name, tenantId }, () => step(tenant))
      } catch (err) {
        logger.error({ job: name, tenantId, err }, 'cron job failed for tenant')
      }
    }
  }
}

/** Both wrappers, in the order they have to nest: per-tenant inside the
 *  catch-all, so a thrown error can never reach the cron scheduler. */
export function tenantJob(name: string, fn: () => Promise<unknown> | unknown) {
  return safeJob(name, perTenant(name, fn))
}

/**
 * A job that runs once per tenant per day, at `localHour` on that tenant's own
 * wall clock.
 *
 * A job that only sends mail is `allowed` by `sendsScheduledMail`. Refused, it
 * still ticks and writes the heartbeat the job-stale alert counts.
 *
 * Registered on the shared 15-minute grid rather than as one cron per tenant:
 * the tenant list is re-read on every tick, so a studio created at 3pm has its
 * daily jobs that same night without anyone touching the scheduler.
 */
function dailyTenantJob(
  name: string,
  localHour: number,
  fn: () => Promise<unknown> | unknown,
  allowed: () => boolean = () => true,
) {
  return safeJob(
    name,
    perTenant(name, fn, (tenant, at) => allowed() && isDailySlot(tenant.timezone, localHour, at)),
  )
}

/**
 * Every scheduled job, exactly as a cron tick runs it: the catch-all, the
 * fan-out across tenants, and for a daily job the "is it this tenant's hour?"
 * check, all included. Calling one is one tick, at whatever instant
 * `lib/clock` says — which is how a test fires a job without the scheduler.
 */
export const scheduledJobs = {
  // Every 5 min — auto-expire pending PT requests past their window (refunds credits).
  // Note: no SLA escalation in the simplified flow — admin negotiates via WhatsApp,
  // not in-app, so there's nothing to escalate inside the system.
  expireStaleSessions: tenantJob('expireStaleSessions', expireStaleSessions),

  // No no-show job by design — admin-restructure.md §11: forfeits only fire when
  // admin/instructor manually marks the row `no-show`.

  // Every 5 min — advance scheduled PT requests whose session has ended to `attended`
  completeEndedPtSessions: tenantJob('completeEndedPtSessions', completeEndedPtSessions),

  // Every 5 min — a class waitlist entry still `waiting` when its class starts
  // is `expired` (spec-waitlist.md §6). Reads already treat it so; this makes
  // the stored status agree.
  expireWaitlists: tenantJob('expireWaitlists', expireWaitlists),

  // Every 15 min — a class or private session whose check-in is still pending
  // 24 hours after it ended emails its Instructor alone, once
  // (admin-restructure.md §11; services/bookings/check-in-nag.ts). Not on staging.
  sendCheckInNags: safeJob('sendCheckInNags', perTenant('sendCheckInNags', sendCheckInNags, sendsScheduledMail)),

  // The daily jobs below all ride the same 15-minute grid; the hour named is
  // each tenant's *local* hour, taken from `tenants.timezone`, never from a UTC
  // offset or from the server's (or Postgres's) own clock.

  // Daily 01:00 tenant-local — package expiry
  expirePackages: dailyTenantJob('expirePackages', 1, expirePackages),

  // Daily 03:00 tenant-local — staff Updates older than 90 days are deleted;
  // the list stays relevant and the table small. Needs action items need no job:
  // they are derived.
  pruneStaffUpdates: dailyTenantJob('pruneStaffUpdates', 3, pruneStaffUpdates),

  // Daily 08:00 tenant-local — lapsing-package reminders. Not on staging.
  sendLapsingAlerts: dailyTenantJob('sendLapsingAlerts', 8, sendLapsingAlerts, sendsScheduledMail),

  // Nightly, platform-wide — release renamed studios' old slugs whose redirect
  // window has ended. Not per tenant: `former_slugs` is platform data with no
  // `tenant_id`, and an expired row already counts for nothing, so the hour
  // only decides when the dead row is swept.
  releaseExpiredFormerSlugs: safeJob('releaseExpiredFormerSlugs', releaseExpiredFormerSlugs),

  // Every 15 min, platform-wide — write `suspended` onto every studio whose Term
  // has ended, on its own clock. Not per tenant: `tenants` is platform data with
  // no policy, and one statement decides every zone. Nothing waits on it — a
  // studio counts as suspended from the moment its Term ends (`effectiveStatus`)
  // — so the grid only decides how soon the stored status catches up.
  suspendEndedTerms: safeJob('suspendEndedTerms', suspendEndedTerms),

  // Every 15 min — read what Stripe charged for each payment whose Stripe Fee is
  // not recorded yet, newest first (services/billing/stripe-fees.ts). Past
  // payments are filled the same way, a batch a tick.
  captureStripeFees: safeJob('captureStripeFees', () => {
    const until = Date.now() + FEE_RUN_MS
    return forEachTenant('captureStripeFees', tenant => captureStripeFees(tenant.id, { until }))()
  }),
}

/** When each job ticks, in UTC. Keyed by `scheduledJobs`, so a job with no schedule does not compile. */
const SCHEDULES: Record<keyof typeof scheduledJobs, string> = {
  expireStaleSessions: '*/5 * * * *',
  completeEndedPtSessions: '*/5 * * * *',
  expireWaitlists: '*/5 * * * *',
  sendCheckInNags: SLOT_CRON,
  expirePackages: SLOT_CRON,
  pruneStaffUpdates: SLOT_CRON,
  sendLapsingAlerts: SLOT_CRON,
  releaseExpiredFormerSlugs: '0 3 * * *',
  suspendEndedTerms: SLOT_CRON,
  captureStripeFees: SLOT_CRON,
}

/** Seconds between two jobs due in the same minute. A run with nothing to do takes a fraction of one. */
const APART_S = 4

/**
 * `schedule`, starting some seconds into its minute, behind the job before it
 * in the list: all ten at once took ten connections and the server's one core
 * from requests. Past the fifteenth job the seconds start again at nought,
 * because node-cron refuses a sixtieth and no later job would be registered.
 */
export const startingApart = (schedule: string, position: number): string => `${(position * APART_S) % 60} ${schedule}`

/** What `registerJobs` hands to the scheduler: each job's name and when it ticks. */
export const jobCrons = (Object.keys(SCHEDULES) as Array<keyof typeof SCHEDULES>).map((name, i) => ({
  name,
  cron: startingApart(SCHEDULES[name], i),
}))

export async function registerJobs() {
  // First, and needing no database: one that is briefly away at boot must not
  // leave a server that answers requests and never runs a job.
  // `noOverlap`: a tick that finds the job's last run still going is skipped.
  for (const job of jobCrons) {
    cron.schedule(job.cron, scheduledJobs[job.name], { name: job.name, noOverlap: true, timezone: 'UTC' })
  }

  // Prime the feature-flag cache — per tenant, since a flag is a tenant's own
  // answer and the cache is keyed on it.
  try {
    await perTenant('loadFeatureFlags', loadFeatureFlags)()
  } catch (err) {
    reportError(err, 'feature flags not loaded: each reads as off until a restart', { scope: 'boot' })
  }
}
