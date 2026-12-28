# Research: security checklist for a multi-tenant SaaS booking platform

**Question.** What goes wrong most often in a multi-tenant booking platform on this kind of stack, and what should an auditor check?

**Answer.** Work through the 14 groups below. Each item says what goes wrong, how to check it, what passing looks like, and where the rule comes from. The version tables at the end list the advisories to compare against installed versions.

**Scope.** This is a generic checklist. It records no audit result. The stack it assumes: Hono, Drizzle, Postgres Row-Level Security (RLS), self-hosted Better Auth, one Stripe account per tenant, Resend, Cloudflare R2, Docker behind Traefik v3 on Ubuntu, Tailscale, GitHub Actions from a public repository, and Next.js App Router on Vercel.

**Sources.** Primary sources only, read on 2026-12-28. Advisory ranges come from the GitHub Advisory Database, each project's own security advisories, and the PostgreSQL, Node.js and Tailscale security pages. Items marked **(inference)** apply a sourced rule to this stack; the source does not state the exact check. [What could not be verified](#what-could-not-be-verified) lists the gaps.

**Keep results out of this file.** The repository is public. Record findings, hostnames and versions in a private place.

## Start here: minimum versions

An installed version at or above these contains every fix listed in the [advisory tables](#advisories-by-package).

| Component | Minimum | Notes |
|---|---|---|
| `next` | 16.5.2, or 15.5.31 | Version 15 gets security releases until 2027-01-31. Version 14 and older are unsupported ([policy](https://nextjs.org/support-policy)) |
| `better-auth` and `@better-auth/*` | 1.7.16 | Upgrade the adapters and plugins together |
| `hono` | 4.13.28, or 5.0.5 | |
| `@hono/node-server` | 1.19.20, or 2.1.13 | |
| `drizzle-orm` | 0.45.2 | 1.0 beta line: 1.0.0-beta.20 |
| `react-server-dom-*` | 19.0.9, 19.1.10, 19.2.9 or 19.3.1 | Next.js bundles its own copy, so check `next` first |
| `sharp` | 0.35.5 | Usually pulled in by `next` |
| PostgreSQL | 18.7, 17.12, 16.16 or 15.20 | 14.25 has the November fixes, but version 14 is past its five-year support window ([policy](https://www.postgresql.org/support/versioning/)) |
| Node.js | 26.15.1, 24.24.0 or 22.24.0 | |
| Traefik | 3.8.3, or 3.7.23 | 3.0 to 3.6 no longer get security fixes ([policy](https://doc.traefik.io/traefik/deprecation/releases/)) |
| Docker Engine | 29.10.1 | |
| containerd | 2.4.4, 2.3.9 or 2.0.15 | |
| runc | 1.6.1, 1.5.4 or 1.4.5 | |
| Tailscale | 1.104.4 | For a Linux host that uses Tailscale SSH or Serve |

Check what is **running**, not the range in `package.json`: `npm ls <package>` against the deployed lockfile, `node --version` inside the container, `SELECT version()`, `docker version`, `traefik version`, `tailscale version`.

## 1. Tenant isolation

**T1. The app connects as a role that bypasses RLS.**
- Wrong: superusers and `BYPASSRLS` roles always skip policies, and table owners normally do too. Every policy is then decoration.
- Check: on the app's own connection, run `SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user;` and compare `pg_class.relowner`. Also check membership of any owning role (`pg_auth_members`).
- Pass: both flags are false, the role owns no tenant table, and it cannot `SET ROLE` to one that does.
- Source: [PostgreSQL, Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)

**T2. A tenant table has no RLS or no policy.**
- Wrong: a new table ships without `ENABLE ROW LEVEL SECURITY` and is readable across tenants.
- Check: list every table with a tenant column and compare it with `pg_class.relrowsecurity`, `relforcerowsecurity` and `pg_policies`. Then list the tables **without** a tenant column and justify each one.
- Pass: the comparison is automated and fails the build on a gap. `FORCE` is on, or the owner role is never used on a request path.
- Source: [OWASP Multi-Tenant Security](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html)

**T3. Policies combine in a way nobody intended.**
- Wrong: permissive policies are joined with `OR`, so one broad policy cancels a strict one. A policy with `USING (true)` for a side case opens the table.
- Check: read `pg_policies` per table. Look at `permissive`, `cmd`, `roles`, `qual` and `with_check`.
- Pass: one tenant predicate per table, or `RESTRICTIVE` for the extra rule. Writes are covered by `WITH CHECK`, or by `USING` where no `WITH CHECK` is given.
- Source: [PostgreSQL, CREATE POLICY](https://www.postgresql.org/docs/current/sql-createpolicy.html)

**T4. Tenant context leaks through the connection pool.**
- Wrong: a plain `SET` lasts for the session, so the next request on that connection inherits another tenant.
- Check: search for every write of the tenant setting. It must be `SET LOCAL` or `set_config(name, value, true)`, inside a transaction. Run two tenants through a pool of one connection.
- Pass: only transaction-local settings. With no context set, a query returns no rows or fails.
- Source: [set_config](https://www.postgresql.org/docs/current/functions-admin.html), [OWASP Multi-Tenant Security](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html)

**T5. The tenant comes from input the caller controls.**
- Wrong: a header, path or body names the tenant and the server believes it.
- Check: replay a valid session of tenant A with tenant B's slug or header, with and without an `Origin`.
- Pass: the tenant is checked against the session's own membership. A mismatch is refused.
- Source: [OWASP Multi-Tenant Security](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html), ASVS 5.0 V8.4.1

**T6. Views and functions run with their owner's rights.**
- Wrong: a view applies the policies of the view **owner** unless `security_invoker` is set. A `SECURITY DEFINER` function runs as its owner, and `PUBLIC` may execute it by default.
- Check: list views and `pg_proc.prosecdef`. Look at `search_path` in `proconfig` and at the `EXECUTE` grants.
- Pass: views use `security_invoker = true`. Definer functions pin `search_path`, check the tenant themselves, and have `EXECUTE` revoked from `PUBLIC`.
- Source: [CREATE VIEW](https://www.postgresql.org/docs/current/sql-createview.html), [CREATE FUNCTION](https://www.postgresql.org/docs/current/sql-createfunction.html)

**T7. Constraints cross the tenant line.**
- Wrong: unique, primary key and foreign key checks always bypass RLS. A global unique email reveals that another tenant has that member. A plain foreign key lets a row point at another tenant's row.
- Check: list unique indexes and foreign keys on tenant tables that leave out the tenant column.
- Pass: unique keys and foreign keys include the tenant column, or the exception is written down.
- Source: [PostgreSQL, Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)

**T8. Jobs, caches and exports skip the tenant.**
- Wrong: a cron job, cache key, export or email batch works across tenants because no request set the context.
- Check: list every scheduled job, in-memory cache and cross-tenant connection. Read each cache key.
- Pass: every job is labelled global, per-tenant or explicitly cross-tenant. Cache keys include the tenant wherever the value or permission varies by tenant.
- Source: [OWASP Multi-Tenant Security](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html)

**T9. Isolation is tested with the wrong role.**
- Wrong: tests connect as the owner, so a missing filter passes.
- Check: read the test database URL and the role behind it.
- Pass: tests use the production role, connection path and pooling mode. They include negative cases: read, update, delete and insert against another tenant.
- Source: [OWASP Multi-Tenant Security](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html)

**T10. Postgres itself has an RLS bug.**
- Wrong: before 18.7, 17.12, 16.16, 15.20 and 14.25, `INSERT ... ON CONFLICT DO UPDATE` could read every row despite RLS (CVE-2026-120154).
- Check: `SELECT version();`
- Pass: at or above the fixed minor release.
- Source: [CVE-2026-120154](https://www.postgresql.org/support/security/CVE-2026-120154/)

## 2. Authentication and sessions

**A1. Bearer tokens sit in `localStorage`.**
- Wrong: any script on the page can read the token, so one cross-site scripting (XSS) bug steals sessions. OWASP says not to keep session identifiers there. ASVS 5.0 V14.3.3 does allow session tokens in browser storage, so this is a risk to weigh, not an automatic failure.
- Check: list the keys the app writes to browser storage, and everything that can run script on that origin.
- Pass: either an `HttpOnly` cookie or backend-for-frontend design, or a written decision backed by a strict Content Security Policy (F1), short sessions, server-side revocation, and no third-party script on signed-in pages.
- Source: [OWASP HTML5 Security](https://cheatsheetseries.owasp.org/cheatsheets/HTML5_Security_Cheat_Sheet.html), [Better Auth bearer plugin](https://better-auth.com/docs/plugins/bearer), which says to use it "cautiously"

**A2. Tokens travel in URLs.**
- Wrong: URLs end up in logs, history and `Referer` headers.
- Check: search for session tokens in query strings, including impersonation hand-offs, downloads and calendar feeds.
- Pass: session tokens only in a header or cookie. Any unavoidable link token is single-purpose, short-lived and revocable.
- Source: [RFC 6750 section 5.3](https://www.rfc-editor.org/rfc/rfc6750#section-5.3), ASVS 5.0 V14.2.1

**A3. Two-factor covers only some ways in.**
- Wrong: Better Auth challenges only `/sign-in/email`, `/sign-in/username` and `/sign-in/phone-number` by default. Email code, magic link, social and passkey sign-in are **not** challenged.
- Check: turn on 2FA for a test account, then sign in through every enabled method. Do the same after a password reset.
- Pass: every method is challenged, or the unchallenged ones are switched off for accounts that need 2FA.
- Source: [Better Auth 2FA](https://better-auth.com/docs/plugins/2fa), [OWASP MFA](https://cheatsheetseries.owasp.org/cheatsheets/Multifactor_Authentication_Cheat_Sheet.html)

**A4. Email codes can be guessed or read.**
- Wrong: six digits is a small space. Better Auth stores email codes in **plain text** by default, so a database read gives live codes. Before 1.7.16, parallel guesses could beat the attempt limit.
- Check: the `storeOTP`, `expiresIn` and `allowedAttempts` options. Send 50 wrong guesses at the same moment.
- Pass: codes hashed, valid for 10 minutes or less, usable once, 3 to 5 attempts, and a limit per account as well as per IP address.
- Source: [Better Auth email OTP](https://better-auth.com/docs/plugins/email-otp), [GHSA-2f9c-7xj7-gh55](https://github.com/better-auth/better-auth/security/advisories/GHSA-2f9c-7xj7-gh55), ASVS 5.0 V6.5.1, V6.5.5, V6.6.3

**A5. An attacker registers the victim's address first.**
- Wrong: someone signs up with the victim's email and their own password. The owner later signs in with a code, which verifies the account, and the attacker's password starts working. Fixed in 1.6.22.
- Check: the installed version, then repeat the sequence on a test account.
- Pass: the first proof of mailbox control removes the unverified password and sessions.
- Source: [GHSA-qq9h-g4jm-xgf3](https://github.com/advisories/GHSA-qq9h-g4jm-xgf3)

**A6. Rate limits count the wrong address.**
- Wrong: Better Auth reads `X-Forwarded-For` by default, which a client can send. Without `trustedProxies`, requests with several addresses share one counter. If the frontend calls from a server, all users may share one address.
- Check: send a forged `X-Forwarded-For` and see which address is counted. Read `ipAddressHeaders` and `trustedProxies`.
- Pass: only the real proxy addresses are trusted, a forged header changes nothing, and the backend is reachable only through the proxy.
- Source: [Better Auth rate limit](https://better-auth.com/docs/concepts/rate-limit)

**A7. Direct `auth.api` calls skip protections.**
- Wrong: calls to `auth.api.*` skip the CSRF, origin and callback URL checks that `auth.handler` runs.
- Check: list the `auth.api` calls that a user can reach. See whether each one validates redirect URLs and has its own rate limit.
- Pass: each has equivalent checks. `disableCSRFCheck` and `disableOriginCheck` are not set.
- Source: [Better Auth security](https://better-auth.com/docs/reference/security)

**A8. Trusted origins are too wide.**
- Wrong: a wildcard origin covers hosts you do not control, and callbacks redirect to them.
- Check: read `trustedOrigins`, `baseURL` and `allowedHosts`. Try a callback URL on an outside host and on a preview host.
- Pass: `baseURL` is set explicitly, origins are exact or limited to hosts you own, and production does not trust preview or localhost origins.
- Source: [Better Auth options](https://better-auth.com/docs/reference/options)

**A9. Sessions outlive the account.**
- Wrong: a password reset, role change, ban or deletion leaves old sessions working. With `cookieCache`, a revoked session works until the cache expires.
- Check: sign in on two devices, then reset the password, remove the staff member, and delete the user. Reuse the old token each time.
- Pass: the old token fails at once. `revokeSessionsOnPasswordReset` is on. Inactivity and absolute lifetimes are written down.
- Source: [Better Auth sessions](https://better-auth.com/docs/concepts/session-management), ASVS 5.0 V7.3.1, V7.3.2, V7.4.1 to V7.4.3

**A10. Impersonation is open-ended or invisible.**
- Wrong: an operator session looks like the user's own. Actions are blamed on the user.
- Check: who can start it, for how long, whether it can reach an admin account, change credentials or start another impersonation, and whether both identities are logged. The library default is one hour, and other admins are off limits.
- Pass: restricted role, short life, visible banner, credential and payment changes blocked, audit row with both actor and subject. **(inference** beyond the defaults)
- Source: [Better Auth admin plugin](https://better-auth.com/docs/plugins/admin), ASVS 5.0 V8.3.3

**A11. Separate user pools mix.**
- Wrong: a member token is accepted on a staff route, or a tenant's staff token on the platform operator's routes.
- Check: send each pool's token to every other pool's routes. Compare secrets, cookie names and base paths.
- Pass: refused everywhere, and each pool has its own secret or purpose key. **(inference)**
- Source: [API2:2023 and API5:2023](https://owasp.org/API-Security/editions/2023/en/0x11-t10/)

**A12. Responses reveal who has an account.**
- Wrong: sign-in, sign-up, reset and code requests answer differently, or faster, for unknown addresses.
- Check: compare status, body and timing for known and unknown addresses.
- Pass: the same message and similar timing.
- Source: [OWASP Forgot Password](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html), ASVS 5.0 V6.3.8

**A13. Weak password handling.**
- Wrong: common passwords are accepted, or hashing is weak.
- Check: the hash function and cost, the minimum length, and whether breached or common passwords are refused.
- Pass: Argon2id, or scrypt with N of 2^17, r of 8 and p of 1. Bcrypt only for legacy hashes, with cost 10 or more and the 72-byte limit handled. At least the top 3000 common passwords are refused.
- Source: [OWASP Password Storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html), ASVS 5.0 V6.2.4

**A14. Sensitive changes need no fresh proof.**
- Wrong: a stolen session can change the email, password or 2FA, or reveal payment keys.
- Check: try each with an old session.
- Pass: full re-authentication first, and a notice to the old address.
- Source: ASVS 5.0 V7.5.1, [OWASP MFA](https://cheatsheetseries.owasp.org/cheatsheets/Multifactor_Authentication_Cheat_Sheet.html)

## 3. Authorization

**Z1. An ID in the URL opens someone else's record.** This is API1:2023, the first item in the OWASP API list.
- Wrong: the query filters by tenant but not by owner, so a member reads another member's booking in the same tenant. RLS on the tenant does not catch this.
- Check: for every route that takes an ID, call it as another user of the same tenant and as a user of another tenant.
- Pass: 403 or 404 in both cases. IDs being hard to guess does not count.
- Source: [API1:2023](https://owasp.org/API-Security/editions/2023/en/0xa1-broken-object-level-authorization/), ASVS 5.0 V8.2.2

**Z2. A route has no role check.**
- Wrong: an instructor reaches an admin route because one router was mounted outside the guard.
- Check: generate the route list from the app and call every route with no token and with each role.
- Pass: deny by default, and a test that fails when a new route has no declared role.
- Source: [API5:2023](https://owasp.org/API-Security/editions/2023/en/0xa5-broken-function-level-authorization/)

**Z3. Router quirks skip the middleware.**
- Wrong: many 2026 Hono advisories are the same bug: a wildcard, `mount()` or constrained parameter lets a handler run without its middleware.
- Check: the installed version, then search for `app.mount(`, `except(`, and parameters with a pattern such as `:id{...}`. Try trailing slashes, `%2e%2e`, `%5C`, `%0A` and double slashes against guarded routes.
- Pass: patched version. Guards are applied on the router that owns the handlers, not only on an outer path.
- Source: [GHSA-h7mg-cq63-vhpq](https://github.com/advisories/GHSA-h7mg-cq63-vhpq), [GHSA-4m76-xfj5-7975](https://github.com/advisories/GHSA-4m76-xfj5-7975), [GHSA-4g8q-x826-x59j](https://github.com/honojs/hono/security/advisories/GHSA-4g8q-x826-x59j)

**Z4. The API accepts or returns too many fields.**
- Wrong: an update spreads the request body into the row, so a caller sets `role`, `tenant_id`, `price` or `credits`. Or a response returns the whole row, with hashes and internal notes.
- Check: add unexpected fields to each write. Compare each response with what the screen needs.
- Pass: named fields in, named fields out. Unknown keys are dropped or refused.
- Source: [API3:2023](https://owasp.org/API-Security/editions/2023/en/0xa3-broken-object-property-level-authorization/), [OWASP Mass Assignment](https://cheatsheetseries.owasp.org/cheatsheets/Mass_Assignment_Cheat_Sheet.html)

**Z5. The frontend is the only guard.**
- Wrong: the UI hides a button or the Next.js proxy redirects, but the API allows the call.
- Check: call the API directly for every hidden action.
- Pass: the decision is made on the backend.
- Source: ASVS 5.0 V8.3.1

**Z6. Booking and credit rules lose a race.**
- Wrong: two requests take the last spot, spend the same credit or redeem the same code.
- Check: fire 20 parallel requests at booking, cancelling, credit use, promo codes and refunds.
- Pass: the count is exact. A row lock, unique constraint or conditional update enforces it inside one transaction.
- Source: ASVS 5.0 V2.3.3, V2.3.4, V15.4.2

**Z7. Platform operator access is too easy.**
- Wrong: one operator login reaches every tenant.
- Check: how that portal is reached, and which factors it needs.
- Pass: 2FA is mandatory, access is audited, and network location is not the only control.
- Source: ASVS 5.0 V8.4.2

## 4. Input, output and injection

**I1. SQL injection through the ORM's escape hatches.**
- Wrong: `sql.raw()` with user input, or user input used as a column or alias name. Drizzle before 0.45.2 did not escape quotes in `sql.identifier()` and `.as()`.
- Check: search for `sql.raw`, `sql.identifier`, `.as(`, `.unsafe(` and dynamic `orderBy`.
- Pass: values are bound parameters. Sort and filter names come from a fixed list.
- Source: [GHSA-gpj5-g38j-94v9](https://github.com/advisories/GHSA-gpj5-g38j-94v9), [OWASP SQL Injection Prevention](https://cheatsheetseries.owasp.org/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.html)

**I2. Validation is skipped by a strange `Content-Type`.**
- Wrong: Hono's `validator()` was skipped for some multipart types before 4.13.16, and for a header with more than one media type before 4.13.27.
- Check: the version. Send `Content-Type: application/json, text/plain` to a validated route.
- Pass: 400 or 415. Handlers read `c.req.valid()`, never the raw body.
- Source: [GHSA-4h7h-rv7c-7m2v](https://github.com/advisories/GHSA-4h7h-rv7c-7m2v), [GHSA-j3r2-rrfw-mq2r](https://github.com/honojs/hono/security/advisories/GHSA-j3r2-rrfw-mq2r)

**I3. Stored script runs in the staff portal.**
- Wrong: a member's name, note, tenant branding or inbound email is rendered as HTML.
- Check: search for `dangerouslySetInnerHTML`, `innerHTML`, and `href` or `src` built from data. Store `javascript:` links in every URL field.
- Pass: React escaping everywhere, a maintained sanitizer where HTML is needed, and only `https:` (plus `mailto:` and `tel:` where needed) in links.
- Source: [OWASP XSS Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html), [GHSA-v7pf-f7p7-pj9g](https://github.com/vercel/next.js/security/advisories/GHSA-v7pf-f7p7-pj9g)

**I4. Injection into emails.**
- Wrong: a name containing HTML changes a transactional email. A line break in a subject or address adds headers.
- Check: use `<a href=...>` and a line break in every value that reaches a mail template.
- Pass: values are escaped, and line breaks are refused in header fields.
- Source: ASVS 5.0 V1.3.11

**I5. Formulas in exported spreadsheets.**
- Wrong: a member's name starting with `=`, `+`, `-` or `@` runs as a formula when staff open the export.
- Check: export a member named `=1+1`.
- Pass: it opens as text.
- Source: ASVS 5.0 V1.2.10

**I6. The server fetches a URL the user chose (SSRF).**
- Wrong: logo import, webhooks or attachment downloads reach internal services.
- Check: list every outbound request whose host is not a constant. Try loopback, link-local and redirecting URLs.
- Pass: a host allowlist, redirects off, and private ranges refused after DNS resolution, for IPv4 and IPv6.
- Source: [OWASP SSRF Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)

**I7. Open redirects.**
- Wrong: `?next=` sends a signed-in user to an outside site.
- Check: try `https://example.org`, `//example.org` and `/\example.org`.
- Pass: only paths on the same origin, or a fixed list.
- Source: [OWASP Unvalidated Redirects](https://cheatsheetseries.owasp.org/cheatsheets/Unvalidated_Redirects_and_Forwards_Cheat_Sheet.html)

**I8. Errors give details away or fail open.**
- Wrong: the client sees a stack trace or SQL. Or a failed check is caught and the request continues.
- Check: force errors on public routes. Read each `catch` around auth, payment and webhook code.
- Pass: a generic message plus a request ID, and refusal when a check throws.
- Source: ASVS 5.0 V16.5.1, V16.5.3, [A10:2025](https://owasp.org/Top10/2025/)

## 5. Payments and webhooks

**P1. Webhook signatures are not properly verified.**
- Wrong: the body is parsed before verification, the check is skipped when the secret is missing, or the tolerance is `0`, which turns the time check off.
- Check: send an unsigned event, a changed body, a signature older than five minutes, and an event for a tenant with no secret.
- Pass: all refused. Verification uses the raw body, the official library and the default five-minute tolerance.
- Source: [Stripe webhooks](https://docs.stripe.com/webhooks)

**P2. One tenant's event changes another tenant's data.**
- Wrong: with one endpoint and secret per tenant, a tenant who knows their **own** signing secret can sign any event they like. If the handler takes the tenant or order from event metadata, they can mark another tenant's order as paid.
- Check: sign an event with tenant A's secret whose metadata names tenant B. Send it to both endpoints.
- Pass: the tenant comes only from the endpoint whose secret verified the event. Every lookup is scoped to that tenant. Metadata never selects the tenant. **(inference)**
- Source: [Stripe webhooks](https://docs.stripe.com/webhooks), ASVS 5.0 V8.4.1

**P3. Events are duplicated or out of order.**
- Wrong: a redelivery grants credits twice. An old event overwrites a newer state. Stripe guarantees neither order nor single delivery.
- Check: replay the same event, send two copies at once, and deliver events in reverse.
- Pass: the event ID is stored under a unique constraint, scoped by tenant, in the same transaction as the effect. Current state is read from Stripe when order matters.
- Source: [Stripe webhook best practices](https://docs.stripe.com/webhooks#best-practices)

**P4. Fulfilment trusts the return page.**
- Wrong: visiting the success URL grants the purchase, or a session counts as paid without checking `payment_status`.
- Check: open the success URL with an unpaid, foreign or reused session ID.
- Pass: the server fetches the session, checks `payment_status`, amount, currency and tenant, and fulfils once even when called in parallel.
- Source: [Stripe fulfilment](https://docs.stripe.com/checkout/fulfillment)

**P5. The client sets the price.**
- Wrong: amount, discount or quantity comes from the browser.
- Check: change each in the request.
- Pass: the server works out the price from its own records.
- Source: [API3:2023](https://owasp.org/API-Security/editions/2023/en/0xa3-broken-object-property-level-authorization/), ASVS 5.0 V2.2.1

**P6. Tenant Stripe keys can do too much.**
- Wrong: a full secret key is stored for every tenant, so one leak exposes everything in each account.
- Check: the prefix (`sk_` or `rk_`), the permissions, and who can read a key back.
- Pass: restricted keys with only the needed permissions. The API never returns a stored key, only a masked suffix. Rotation is documented and has been tried.
- Source: [Stripe key best practices](https://docs.stripe.com/keys-best-practices), [restricted keys](https://docs.stripe.com/keys/restricted-api-keys)

**P7. Stored keys are badly encrypted.**
- Wrong: unauthenticated encryption, a reused nonce, or the encryption key kept beside the data.
- Check: algorithm, nonce source, key location and key version. Copy a ciphertext from one tenant's row to another and see if it decrypts.
- Pass: AES-256-GCM or similar, a fresh random nonce each time, the key outside the database, a key ID for rotation, and the tenant ID bound as additional data **(inference** for the last point).
- Source: [OWASP Cryptographic Storage](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html), ASVS 5.0 V11.3.2

**P8. Retries charge or refund twice.**
- Wrong: a timeout is retried without an idempotency key, or with a new random key each time.
- Check: read each Stripe `POST`. Repeat the user action during a slow response.
- Pass: the key is derived from the business action. Local state covers retries after Stripe drops the key, which can happen once it is 24 hours old (API v1).
- Source: [Stripe idempotent requests](https://docs.stripe.com/api/idempotent_requests)

**P9. Card testing.**
- Wrong: bots use the public checkout or save-card route to test stolen cards.
- Check: how many payment or setup intents one visitor can create.
- Pass: Checkout or Payment Element, limits per user and IP address, CAPTCHA when needed, and an alert on decline spikes.
- Source: [Stripe card testing](https://docs.stripe.com/disputes/prevention/card-testing)

**P10. Inbound mail is treated as proof.**
- Wrong: a valid Resend signature proves that **Resend** sent the webhook. It does not prove who wrote the email. A forged `From` can then create or cancel bookings.
- Check: send a look-alike email from another domain to the inbound address. Read which fields decide the tenant and the action.
- Pass: signature checked over the raw body with the `svix-*` headers, a hard-to-guess address per tenant, the original sender's authentication results checked where available, content parsed strictly, and duplicates refused by message ID. **(inference** beyond the signature)
- Source: [Resend, verify webhooks](https://resend.com/docs/webhooks/verify-webhooks-requests), [API10:2023](https://owasp.org/API-Security/editions/2023/en/0xaa-unsafe-consumption-of-apis/)

## 6. Files and CDN

**C1. Uploads are trusted by name or header.**
- Wrong: `Content-Type` is easy to fake. SVG and HTML files run script when opened.
- Check: upload an HTML file named `.png`, an SVG with a script, a huge image and a file with two extensions.
- Pass: an extension allowlist, content checked by signature, a size and pixel limit, and a server-generated name. SVG is refused, sanitized or served as a download.
- Source: [OWASP File Upload](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html), ASVS 5.0 V5.2.1, V5.2.2, V5.3.2

**C2. Presigned URLs are too generous.**
- Wrong: anyone holding the URL can use it until it expires, up to seven days.
- Check: the expiry, the method, and whether the client chooses the key. Upload with a different type.
- Pass: minutes, not days. The server chooses a key under the caller's tenant. `Content-Type` is signed. Size and type are checked again after upload.
- Source: [R2 presigned URLs](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)

**C3. Private files are in a public bucket.**
- Wrong: receipts, waivers and exports share the bucket behind the public CDN. A prefix is not a permission.
- Check: list which object types go where. Fetch a private object with no token. See if the `r2.dev` address is on.
- Pass: separate private bucket, every read authorized, and `r2.dev` off, since it is meant for non-production use.
- Source: [R2 public buckets](https://developers.cloudflare.com/r2/buckets/public-buckets/), [OWASP Multi-Tenant Security](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html)

**C4. The edge proxy forwards too much.**
- Wrong: the proxy serves any path, any host or any content type, or caches a private response.
- Check: try `../`, encoded slashes, another host in the path, query strings and `POST`.
- Pass: fixed upstream, `GET` and `HEAD` only, path allowlist, `nosniff`, and a restrictive policy for anything that is not an image. **(inference)**
- Source: [OWASP SSRF Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html), [OWASP HTTP Headers](https://cheatsheetseries.owasp.org/cheatsheets/HTTP_Headers_Cheat_Sheet.html)

**C5. The R2 token can do everything.**
- Wrong: an admin token or one token for all buckets.
- Check: permission type and bucket scope of each token.
- Pass: Object Read and Write on named buckets only, separate per environment and separate for backups.
- Source: [R2 API tokens](https://developers.cloudflare.com/r2/api/tokens/)

**C6. Archives and images exhaust the server.**
- Wrong: a small zip or image expands to gigabytes.
- Check: import a zip bomb and an image with very large dimensions.
- Pass: the uncompressed size and file count are checked first, and work has a memory and time limit.
- Source: ASVS 5.0 V5.2.3

## 7. Frontend and headers

**F1. No useful Content Security Policy.**
- Wrong: with tokens in browser storage, this is the main limit on an XSS bug. A policy with `unsafe-inline` for scripts does little.
- Check: read the header on signed-in pages.
- Pass: nonce or hash based `script-src`, `object-src 'none'`, `base-uri 'none'` or `'self'`, `frame-ancestors`, and a `connect-src` limited to your API and named services. Nonces need dynamic rendering in Next.js.
- Source: [Next.js CSP guide](https://nextjs.org/docs/app/guides/content-security-policy), [OWASP CSP](https://cheatsheetseries.owasp.org/cheatsheets/Content_Security_Policy_Cheat_Sheet.html), ASVS 5.0 V3.4.3

**F2. The other headers are missing.**
- Check: `curl -sI` on the API, both frontends and the CDN, including error responses.
- Pass: HSTS of at least one year, `X-Content-Type-Options: nosniff`, a `Referrer-Policy`, `frame-ancestors`, and no `X-Powered-By`. Hono's `secureHeaders()` default is 180 days of HSTS and **no** CSP.
- Source: [OWASP HTTP Headers](https://cheatsheetseries.owasp.org/cheatsheets/HTTP_Headers_Cheat_Sheet.html), [Hono secure headers](https://hono.dev/docs/middleware/builtin/secure-headers), ASVS 5.0 V3.4.1 to V3.4.6

**F3. CORS allows strangers.**
- Wrong: the origin is reflected, or matched with a loose suffix. `endsWith('example.com')` also matches `evilexample.com`. Before Hono 4.12.25, credentials with the default wildcard reflected any origin.
- Check: send `Origin` as an outside site, `null`, a look-alike domain and an old preview address.
- Pass: exact origins, or a parsed hostname with a leading-dot match. No header for others.
- Source: [GHSA-88fw-hqm2-52qc](https://github.com/advisories/GHSA-88fw-hqm2-52qc), [Hono CORS](https://hono.dev/docs/middleware/builtin/cors), ASVS 5.0 V3.4.2

**F4. The Next.js proxy (middleware) is the only gate.**
- Wrong: it has been bypassed many times, from CVE-2025-29927 to CVE-2026-154809. A matcher that excludes a path also skips server functions on that path.
- Check: the version. Find any page whose data is protected only by `proxy.ts` or `middleware.ts`.
- Pass: the proxy only redirects. Each data read, route handler and server function checks access itself.
- Source: [Next.js proxy](https://nextjs.org/docs/app/api-reference/file-conventions/proxy), [Next.js authentication](https://nextjs.org/docs/app/guides/authentication)

**F5. Server functions are treated as private.**
- Wrong: an exported server function can be called by a direct `POST`, even if no page uses it.
- Check: search for `'use server'`.
- Pass: each one authenticates, authorizes and validates. Zero is also a good answer.
- Source: [Next.js data security](https://nextjs.org/docs/app/guides/data-security)

**F6. Secrets reach the browser bundle.**
- Wrong: any `NEXT_PUBLIC_*` value is inlined at build time. Whole records passed to client components are visible to the user.
- Check: search the built `.next/static` output for key prefixes and internal hostnames. Look for public source maps.
- Pass: only public values. Source maps are off or protected.
- Source: [Next.js environment variables](https://nextjs.org/docs/app/guides/environment-variables), [Next.js data security](https://nextjs.org/docs/app/guides/data-security)

**F7. The image optimizer accepts anything.**
- Wrong: a wide `remotePatterns` with an attacker's image was the way in for several 2026 critical and high advisories.
- Check: the version, `remotePatterns`, `localPatterns` and `dangerouslyAllowSVG`.
- Pass: named hosts and paths, SVG off, patched version.
- Source: [Next.js Image](https://nextjs.org/docs/app/api-reference/components/image), [GHSA-2464-fhr4-w9xw](https://github.com/advisories/GHSA-2464-fhr4-w9xw)

**F8. Shared caches hold private pages.**
- Wrong: a personal or tenant page is cached and served to someone else.
- Check: `Cache-Control` and `x-vercel-cache` on signed-in and tenant-specific pages. Look for `use cache` and `unstable_cache` without a tenant in the arguments.
- Pass: `private, no-store` for personal data, and the tenant in every cache key.
- Source: [OWASP HTTP Headers](https://cheatsheetseries.owasp.org/cheatsheets/HTTP_Headers_Cheat_Sheet.html), [GHSA-vc7v-qv4w-wrv8](https://github.com/advisories/GHSA-vc7v-qv4w-wrv8)

**F9. Preview deployments are open.**
- Wrong: preview URLs and old deployment URLs run old code against live services.
- Check: open a preview and an old production deployment URL in a private window. List the bypass secrets.
- Pass: Standard Protection at least, which every plan has. Preview uses separate credentials. The automation bypass secret is stored as a secret and rotated.
- Source: [Vercel Deployment Protection](https://vercel.com/docs/deployment-protection), [automation bypass](https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/protection-bypass-automation)

**F10. Data stays after sign-out.**
- Check: browser storage after signing out, and on a shared device after a second person signs in.
- Pass: tokens and personal data are cleared, and the session is ended on the server.
- Source: ASVS 5.0 V14.3.1

## 8. API abuse and rate limiting

**R1. Costly or sensitive routes have no limit.**
- Wrong: a script requests thousands of codes, emails or exports, and you pay for them.
- Check: list routes that send mail, charge cards, build files or search. Send bursts to each.
- Pass: limits per account, per tenant and per IP address, with a spending cap or alert at each provider.
- Source: [API4:2023](https://owasp.org/API-Security/editions/2023/en/0xa4-unrestricted-resource-consumption/)

**R2. The limiter can be avoided or reset.**
- Wrong: the counter is in memory and resets on deploy or differs per process. IPv6 users rotate addresses. Concurrent requests pass together.
- Check: restart during a burst. Change addresses within one /64. Send requests in parallel.
- Pass: shared storage with atomic increments, IPv6 grouped by /64 or wider, and an account key as well as an address key.
- Source: [GHSA-44jh-23m7-hpcf](https://github.com/advisories/GHSA-44jh-23m7-hpcf), [GHSA-p6v2-xcpg-h6xw](https://github.com/advisories/GHSA-p6v2-xcpg-h6xw)

**R3. No size, page or time limits.**
- Wrong: a huge body, `?limit=1000000` or a slow query ties up the server.
- Check: send a 100 MB body, with and without `Content-Length`. Ask for a huge page.
- Pass: `bodyLimit()` on every route on a patched Hono, a maximum page size, and a database `statement_timeout`.
- Source: [Hono body limit](https://hono.dev/docs/middleware/builtin/body-limit), [PostgreSQL client settings](https://www.postgresql.org/docs/current/runtime-config-client.html)

**R4. Bots abuse the booking flow.**
- Wrong: one person holds every spot, farms trial offers or scrapes the schedule and member list.
- Check: how many spots one account can hold, and how many accounts one person can make.
- Pass: business limits enforced on the server, plus bot controls on sign-up and booking.
- Source: [API6:2023](https://owasp.org/API-Security/editions/2023/en/0xa6-unrestricted-access-to-sensitive-business-flows/)

**R5. Forgotten endpoints.**
- Wrong: old versions, debug routes, health pages and staging hosts stay online with weaker rules.
- Check: compare the route list with the documentation. List every public hostname.
- Pass: every route and host has an owner and a purpose. Staging has the same controls and no real personal data.
- Source: [API9:2023](https://owasp.org/API-Security/editions/2023/en/0xa9-improper-inventory-management/), ASVS 5.0 V13.4.5

**R6. The edge firewall is not set up, or is bypassed.**
- Check: the firewall rules on each Vercel project. Remember that API calls made straight to the backend host never pass through Vercel.
- Pass: rate limits and custom rules on the frontends, and equal limits at Traefik or in the app for the backend.
- Source: [Vercel WAF](https://vercel.com/docs/vercel-firewall/vercel-waf), [Traefik RateLimit](https://doc.traefik.io/traefik/reference/routing-configuration/http/middlewares/ratelimit/)

## 9. Secrets

**S1. A secret is in git history.**
- Wrong: the repository is public, so anything ever committed is public, even if deleted later.
- Check: scan the **full history** of every branch, plus workflow logs and artifacts.
- Pass: clean, or every hit has been revoked. Removing the commit is not enough.
- Source: [GitHub push protection](https://docs.github.com/en/code-security/concepts/secret-security/push-protection), [Stripe key best practices](https://docs.stripe.com/keys-best-practices)

**S2. Nothing stops the next leak.**
- Check: secret scanning and push protection in the repository settings, and who can bypass them.
- Pass: both on at repository level. Push protection for users alone raises no alert when it is bypassed.
- Source: [GitHub push protection](https://docs.github.com/en/code-security/concepts/secret-security/push-protection)

**S3. One secret does several jobs.**
- Wrong: the auth secret also encrypts Stripe keys, or staging and production share values.
- Check: compare fingerprints (not values) across environments and uses.
- Pass: one secret per purpose and per environment.
- Source: [OWASP Cryptographic Storage](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html)

**S4. Nobody has tried to rotate.**
- Check: ask for the steps and the last date for the auth secret, database password, encryption key, Stripe, Resend, R2 and deploy keys.
- Pass: written steps, tried at least once. Better Auth supports versioned secrets through `BETTER_AUTH_SECRETS`.
- Source: [Better Auth security](https://better-auth.com/docs/reference/security), [OWASP Secrets Management](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html)

**S5. Secrets are readable where they are stored.**
- Check: file mode and owner of the env file on the host, `docker inspect` output, image layers (`docker history`), and the type of each Vercel variable.
- Pass: env file mode 600, no secret in an image layer or build argument, and Vercel secrets stored as the write-only type.
- Source: [Docker build secrets](https://docs.docker.com/build/building/secrets/), [Vercel sensitive variables](https://vercel.com/docs/environment-variables/sensitive-environment-variables)

**S6. Third-party keys are too broad.**
- Check: the permission and domain on each Resend key, and the scope of each Cloudflare, Vercel and GitHub token.
- Pass: Resend sending-only keys limited to one domain where reading is not needed. No personal tokens in production.
- Source: [Resend API keys](https://resend.com/docs/dashboard/api-keys/introduction)

## 10. Supply chain and CI

**G1. A pull request from a stranger runs with secrets.**
- Wrong: `pull_request_target` or `workflow_run` checks out and runs a fork's code. These always run, whatever the approval setting.
- Check: search workflows for both triggers, for `allow-unsafe-pr-checkout`, and for artifacts from fork runs being executed.
- Pass: not used, or never runs untrusted code.
- Source: [GitHub, using pull_request_target securely](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target), [GitHub Security Lab](https://securitylab.github.com/resources/github-actions-preventing-pwn-requests/)

**G2. Actions are referenced by tag.**
- Wrong: tags can be moved. It happened to `tj-actions/changed-files` in March 2025 and to `aquasecurity/trivy-action` in March 2026, and both leaked CI secrets.
- Check: search for `uses:` without a 40-character commit SHA. Include reusable workflows and nested actions.
- Pass: full SHA pins or an Actions lockfile, and the setting that requires them is on.
- Source: [GitHub secure use](https://docs.github.com/en/actions/reference/security/secure-use), [GHSA-mrrh-fwg8-r2c3](https://github.com/advisories/GHSA-mrrh-fwg8-r2c3), [GHSA-69fq-xp46-6x23](https://github.com/advisories/GHSA-69fq-xp46-6x23)

**G3. Script injection in workflows.**
- Wrong: `${{ github.event.pull_request.title }}` or a branch name inside `run:` becomes shell code.
- Check: search for `${{ github.event`, `github.head_ref` and `inputs.` inside `run:` and script steps.
- Pass: passed through `env:` and quoted.
- Source: [GitHub secure use](https://docs.github.com/en/actions/reference/security/secure-use)

**G4. The workflow token can write.**
- Check: `permissions:` in each workflow, and the repository default.
- Pass: read-only by default, with write added per job.
- Source: [GitHub secure use](https://docs.github.com/en/actions/reference/security/secure-use)

**G5. Any branch can deploy.**
- Wrong: production secrets are repository-wide, so any workflow on any branch can read them.
- Check: which secrets are on an environment, its branch rule and its reviewers.
- Pass: production secrets on a protected environment, limited to named branches. If "protected branches only" is used, a protection rule must exist, or every branch qualifies.
- Source: [GitHub environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)

**G6. CI has permanent access to the server.**
- Wrong: a long-lived SSH key or reusable Tailscale auth key gives root for as long as it exists.
- Check: how the job reaches the host, as which user, and what the network policy lets the CI tag reach.
- Pass: Tailscale workload identity (OIDC), a tagged ephemeral node that reaches one port on one host, and a deploy user limited to the deploy. Remember that Docker group membership equals root.
- Source: [Tailscale GitHub Action](https://tailscale.com/docs/integrations/github/github-action), [Docker post-install](https://docs.docker.com/engine/install/linux-postinstall/)

**G7. Self-hosted runner on a public repository.**
- Check: `runs-on` values and the runner list.
- Pass: none. GitHub says they should almost never be used for public repositories.
- Source: [GitHub secure use](https://docs.github.com/en/actions/reference/security/secure-use)

**G8. Installs are not repeatable, or run scripts.**
- Wrong: a hijacked package runs code at install time, on a laptop, in CI or in the image build.
- Check: `npm ci` everywhere, a committed lockfile, `ignore-scripts` or an allowlist, and `min-release-age`.
- Pass: all four in place, with a known way past the age rule for urgent security fixes.
- Source: [OWASP NPM Security](https://cheatsheetseries.owasp.org/cheatsheets/NPM_Security_Cheat_Sheet.html), [npm config](https://docs.npmjs.com/cli/v11/using-npm/config)

**G9. Known vulnerabilities wait too long.**
- Check: Dependabot alerts, `npm audit --omit=dev`, an image scan, and the written time limit for each severity.
- Pass: a written limit that is met. Several projects publish advisories on their own page before, or without, the global database, so watch those too.
- Source: ASVS 5.0 V15.1.1, V15.2.1, [A03:2025](https://owasp.org/Top10/2025/)

**G10. One person can change production alone.**
- Check: branch rules, bypass list, force-push and deletion rules, `CODEOWNERS` for `.github/workflows`, and 2FA for the organization.
- Pass: pull request and status checks required, bypass empty or tiny, workflow files owned.
- Source: [GitHub rulesets](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets)

**G11. Fork previews on Vercel.**
- Wrong: a fork's build runs with your preview variables.
- Check: that fork pull requests need authorization, and who clicks approve.
- Pass: authorization on, code read before approval, and no production value in preview.
- Source: [Vercel, forks of public repositories](https://vercel.com/docs/git#deploying-forks-of-public-git-repositories)

## 11. Container, host and proxy

**H1. Docker ports go around the firewall.**
- Wrong: published ports are routed before `ufw` sees them, so a database port is public while `ufw status` looks fine.
- Check: scan the public address **from outside**, IPv4 and IPv6. On the host, `ss -tlnp` and `docker ps`.
- Pass: only 80 and 443 answer. Other ports are unpublished or bound to `127.0.0.1` or the Tailscale address. The provider's firewall is a second layer.
- Source: [Docker and ufw](https://docs.docker.com/engine/network/packet-filtering-firewalls/), [port publishing](https://docs.docker.com/engine/network/port-publishing/)

**H2. Traefik holds the Docker socket.**
- Wrong: whoever takes over Traefik can start a root container. A read-only mount does not limit the API **(inference)**.
- Check: mounts of `docker.sock` in every container.
- Pass: a filtering socket proxy on a private network, or the file provider with no socket at all.
- Source: [Traefik Docker provider](https://doc.traefik.io/traefik/reference/install-configuration/providers/docker/), [OWASP Docker rule 1](https://cheatsheetseries.owasp.org/cheatsheets/Docker_Security_Cheat_Sheet.html)

**H3. Containers are published by accident.**
- Check: `providers.docker.exposedByDefault`.
- Pass: `false`, with `traefik.enable=true` only where intended.
- Source: [Traefik Docker provider](https://doc.traefik.io/traefik/reference/install-configuration/providers/docker/)

**H4. The dashboard is public.**
- Check: `api.insecure`, and `/dashboard/`, `/api/rawdata` and port 8080 from outside.
- Pass: off, or behind authentication on the private network.
- Source: [Traefik API and dashboard](https://doc.traefik.io/traefik/reference/install-configuration/api-dashboard/)

**H5. Client addresses can be forged.**
- Wrong: `forwardedHeaders.insecure` or a wide `trustedIPs` lets callers set `X-Forwarded-For`, which breaks rate limits and logs.
- Check: send forged `X-Forwarded-For`, `X-Real-IP` and `X-Forwarded-Host`, and see what the app records.
- Pass: `insecure` is false, `trustedIPs` lists only real upstream proxies or is empty, and the app takes the address Traefik set.
- Source: [Traefik entry points](https://doc.traefik.io/traefik/reference/install-configuration/entrypoints/), ASVS 5.0 V4.1.3

**H6. Proxy and app read the path differently.**
- Wrong: a path rule in Traefik is avoided with encoded characters, because Hono sees a different path. Since Traefik 3.6.7, encoded characters are **allowed** by default.
- Check: whether any security decision depends on a path rule in Traefik. Try `%2F`, `%5C`, `%2e%2e` and `/..;x/`.
- Pass: no such decision, or the `encodedCharacters.*` options are set to false. Traefik and `@hono/node-server` are both patched.
- Source: [Traefik request path](https://doc.traefik.io/traefik/security/request-path/), [GHSA-cp28-5662-543f](https://github.com/traefik/traefik/security/advisories/GHSA-cp28-5662-543f), [GHSA-2qhq-466j-6xf6](https://github.com/honojs/node-server/security/advisories/GHSA-2qhq-466j-6xf6)

**H7. Weak TLS.**
- Check: test protocols and ciphers from outside. Read the file mode of the ACME storage file, which holds private keys.
- Pass: TLS 1.2 or newer, HTTP redirects to HTTPS, unknown hostnames refused, ACME storage readable by its owner only (mode 600, **inference**).
- Source: [Traefik TLS options](https://doc.traefik.io/traefik/reference/routing-configuration/http/tls/tls-options/), [Traefik ACME](https://doc.traefik.io/traefik/reference/install-configuration/tls/certificate-resolvers/acme/)

**H8. The app container has more rights than it needs.**
- Check: `docker inspect` for `User`, `Privileged`, `CapDrop`, `SecurityOpt`, `ReadonlyRootfs`, `Memory`, `PidsLimit` and mounts.
- Pass: non-root user, all capabilities dropped, `no-new-privileges`, read-only root filesystem where possible, memory, CPU and process limits, and only the networks it needs.
- Source: [OWASP Docker rules 2 to 8](https://cheatsheetseries.owasp.org/cheatsheets/Docker_Security_Cheat_Sheet.html), [CIS Docker Benchmark](https://www.cisecurity.org/benchmark/docker)

**H9. Old or changeable images.**
- Check: the base image tag and build date, and whether production runs a digest or `latest`.
- Pass: base pinned by digest, rebuilt on a schedule, deployed by digest or commit tag.
- Source: [Docker build best practices](https://docs.docker.com/build/building/best-practices/)

**H10. SSH is reachable or uses passwords.**
- Check: port 22 from outside, `sshd -T | grep -Ei 'passwordauthentication|permitrootlogin|kbdinteractive'`, and every `authorized_keys` file.
- Pass: reachable only over Tailscale, keys only, no direct root sign-in, and every key has a known owner. A tested way in exists if Tailscale is down.
- Source: [Tailscale, secure Ubuntu with ufw](https://tailscale.com/docs/how-to/secure-ubuntu-server-with-ufw), [CIS Ubuntu Benchmark](https://www.cisecurity.org/benchmark/ubuntu_linux)

**H11. The private network is flat.**
- Wrong: every device and the CI tag reach every port on the server.
- Check: the tailnet policy file, device list, key expiry and unused auth keys.
- Pass: least-privilege rules by tag, device approval, MFA at the identity provider, old devices removed, and check mode for root SSH.
- Source: [Tailscale security best practices](https://tailscale.com/docs/reference/best-practices/security), [Tailscale SSH](https://tailscale.com/docs/features/tailscale-ssh)

**H12. The host is not patched or restarted.**
- Check: `unattended-upgrades` status, `/var/run/reboot-required`, whether the Docker repository is covered, and `uptime`.
- Pass: security updates install by themselves, and restarts happen on a schedule.
- Source: [Ubuntu automatic updates](https://ubuntu.com/server/docs/how-to/software/automatic-updates/)

## 12. Database and backups

**D1. The database is reachable or uses weak transport.**
- Check: `listen_addresses`, `pg_hba.conf`, and `sslmode` for any connection that leaves the host. Watch for `trust`.
- Pass: private network only, `scram-sha-256`, no `trust` for network connections, and `verify-full` across a network.
- Source: [pg_hba.conf](https://www.postgresql.org/docs/current/auth-pg-hba-conf.html), [libpq SSL](https://www.postgresql.org/docs/current/libpq-ssl.html)

**D2. The app role can change the schema.**
- Wrong: an injection bug can drop policies or create functions.
- Check: role attributes and grants. A database upgraded from version 14 or older may still let everyone create objects in `public`.
- Pass: data privileges only, `CREATE` on `public` revoked, and the owner's credentials absent from the running app.
- Source: [PostgreSQL schemas](https://www.postgresql.org/docs/current/ddl-schemas.html)

**D3. The backup is silently incomplete.**
- Wrong: a dump role subject to RLS leaves rows out. By default `pg_dump` raises an error; with `--enable-row-security` it dumps only the visible rows.
- Check: the dump command, its role, and whether a failure alerts anyone.
- Pass: a role that sees everything, no such flag, alert on failure and on an unusual size.
- Source: [pg_dump](https://www.postgresql.org/docs/current/app-pgdump.html)

**D4. Backups are exposed or can be deleted.**
- Wrong: dumps are unencrypted, or the server's own token can delete them, so ransomware takes both.
- Check: where they go, who can read or delete them, and where the decryption key is.
- Pass: off the host, encrypted with a key kept elsewhere, protected by a bucket lock, and deleted on schedule.
- Source: [R2 bucket locks](https://developers.cloudflare.com/r2/buckets/bucket-locks/)

**D5. Nobody has restored one.**
- Check: the date and duration of the last full restore. Ask how one tenant would be restored without touching the others.
- Pass: a recent timed restore with row counts, RLS policies and roles checked afterwards.
- Source: [OWASP Multi-Tenant Security](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html)

**D6. Restoring a dump runs someone else's code.**
- Wrong: several 2025 and 2026 bugs let a malicious source server run code through `psql`, `pg_dump` or `pg_restore`.
- Check: the **client** tool versions on laptops, in CI and in the backup image, not only the server.
- Pass: patched clients. Dumps from outside are restored in an isolated machine.
- Source: [PostgreSQL security](https://www.postgresql.org/support/security/) (CVE-2025-8714, CVE-2025-8715, CVE-2026-116314, CVE-2026-116330)

**D7. Personal data is kept for ever.**
- Check: the retention rule for members, logs, exports and backups, and what offboarding a tenant deletes.
- Pass: written, automated and checked. Backups and object versions are included.
- Source: [OWASP Multi-Tenant Security](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html), ASVS 5.0 V14.2.4

## 13. DNS and mail

**N1. Anyone can send mail as your domain.**
- Check: `dig TXT _dmarc.<domain>`, SPF and DKIM, for every sending domain **and** the domains that never send.
- Pass: SPF and DKIM aligned with the `From` domain, DMARC at `p=quarantine` or `p=reject` with reports read by someone. Start at `p=none` and tighten once reports are clean.
- Note: RFC 9989 replaced RFC 7489 in May 2026. It removes the `pct` tag and adds `t` (test mode) and `np` (missing subdomains).
- Source: [RFC 9989](https://www.rfc-editor.org/rfc/rfc9989), [Resend DMARC](https://resend.com/docs/dashboard/domains/dmarc), [Google sender rules](https://support.google.com/mail/answer/81126)

**N2. A leftover DNS record points at nothing.**
- Wrong: someone else claims the abandoned service name and controls your subdomain. With wildcard tenant hosts, that origin may also be trusted by CORS and auth.
- Check: export every record and resolve each target. Look closely at `CNAME`, `NS` and old preview hosts.
- Pass: every record has an owner and a live target. Records are removed **before** the service is.
- Source: [OWASP WSTG, subdomain takeover](https://owasp.org/www-project-web-security-testing-guide/latest/4-Web_Application_Security_Testing/02-Configuration_and_Deployment_Management_Testing/10-Test_for_Subdomain_Takeover)

**N3. Any certificate authority can issue for you.**
- Check: `dig CAA <domain>`, then the authorities that Vercel, Traefik and the CDN use. Look at Certificate Transparency logs.
- Pass: `issue` and `issuewild` list only those in use. Vercel needs `letsencrypt.org`.
- Source: [RFC 8659](https://www.rfc-editor.org/rfc/rfc8659), [Vercel DNS records](https://vercel.com/docs/domains/managing-dns-records)

**N4. The registrar or DNS account is weak.**
- Wrong: whoever holds it can redirect everything and issue certificates.
- Check: MFA, transfer lock, renewal date and owners at the registrar, and roles on the DNS team.
- Pass: MFA for all, transfer lock and auto-renewal on, two known owners. **(inference)**
- Source: [OWASP MFA](https://cheatsheetseries.owasp.org/cheatsheets/Multifactor_Authentication_Cheat_Sheet.html)

**N5. A tenant's slug is a reserved name.**
- Wrong: a tenant registers `api`, `www`, `admin` or `mail`, or a look-alike of another tenant.
- Check: try to create each.
- Pass: reserved list, strict character set, and a waiting period before a deleted slug can be reused. **(inference)**
- Source: [OWASP Multi-Tenant Security](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html)

## 14. Logging and response

**L1. Security events are not recorded.**
- Check: make a failed sign-in, a refused request, an impersonation, a role change and a key change. Then find each in the logs.
- Pass: each has time, actor, tenant, address, action and result.
- Source: [OWASP Logging](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html), ASVS 5.0 V16.3.1, V16.3.2

**L2. Logs contain secrets or personal data.**
- Check: search recent logs, browser telemetry and session replays for `Bearer`, `sk_`, `whsec_`, codes, reset links and email addresses.
- Pass: redacted at the source, including query strings. Session IDs are hashed if needed at all.
- Source: [OWASP Logging](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html), ASVS 5.0 V16.2.5

**L3. An intruder can erase the traces.**
- Check: where logs live, and whether the app role can update or delete audit rows.
- Pass: sent to a separate system, and audit tables allow only `INSERT` for the app role.
- Source: ASVS 5.0 V16.4.2, V16.4.3

**L4. Nobody is told.**
- Check: trigger a burst of failed sign-ins, webhook signature failures and 5xx responses. Time how long until a person knows.
- Pass: alerts reach someone, and external uptime checks run from outside the host.
- Source: [A09:2025](https://owasp.org/Top10/2025/)

**L5. No plan for a breach.**
- Check: ask who decides, how to cut off one tenant, how to end every session, how to rotate every key, and who must be notified and by when.
- Pass: a short written plan, practised once. Legal notice periods are confirmed with a lawyer.
- Source: [NIST SP 800-61r3](https://csrc.nist.gov/pubs/sp/800/61/r3/final)

**L6. Researchers cannot reach you.**
- Check: `/.well-known/security.txt` and `SECURITY.md`. Private vulnerability reporting on GitHub.
- Pass: a monitored contact, and an `Expires` date in the future.
- Source: [RFC 9116](https://www.rfc-editor.org/rfc/rfc9116)

**L7. Provider activity is not visible.**
- Check: which audit logs your plans include. On Vercel, audit logs need the Enterprise plan.
- Pass: known gaps, covered by strict membership, MFA and regular access review.
- Source: [Vercel audit log](https://vercel.com/docs/audit-log)

## Advisories by package

Only advisories that could matter to this stack. "Applies when" is the condition to check before calling one a finding. A version below the fix is still worth upgrading.

### better-auth

| Advisory | Severity | Affected | Fixed | Applies when |
|---|---|---|---|---|
| [GHSA-2f9c-7xj7-gh55](https://github.com/better-auth/better-auth/security/advisories/GHSA-2f9c-7xj7-gh55) | Medium | 1.3.7 to before 1.7.16 | 1.7.16 | Email OTP plugin. Parallel guesses beat the attempt limit |
| [GHSA-hwq2-v29r-p69r](https://github.com/better-auth/better-auth/security/advisories/GHSA-hwq2-v29r-p69r) | Medium | 1.4.0 to before 1.7.16 | 1.7.16 | Email change links |
| [GHSA-fvxx-76fc-893x](https://github.com/better-auth/better-auth/security/advisories/GHSA-fvxx-76fc-893x) | Medium | 0.8.1-beta.5 to before 1.7.16 | 1.7.16 | Secondary storage, or cookie cache with some features. Revoked sessions survive |
| [GHSA-9hm7-xhfp-cx58](https://github.com/better-auth/better-auth/security/advisories/GHSA-9hm7-xhfp-cx58) | Medium | 0.4.9 to before 1.7.16 | 1.7.16 | OAuth sign-in |
| [GHSA-g95c-wqvr-8c3j](https://github.com/better-auth/better-auth/security/advisories/GHSA-g95c-wqvr-8c3j) | Medium | before 1.7.16 | 1.7.16 | Admin and phone number plugins together, with a limited role |
| [GHSA-q747-mqgr-4gh7](https://github.com/advisories/GHSA-q747-mqgr-4gh7) (CVE-2026-141323) | High | 0.4.12-beta.7 to before 1.7.16 | 1.7.16 | Phone number plugin |
| [GHSA-965c-763c-88jm](https://github.com/advisories/GHSA-965c-763c-88jm) (CVE-2026-114607) | Critical | 1.4.0-beta.18 to before 1.7.7 | 1.7.7 | Magic link **and** OAuth sign-in. Sign in as anyone |
| [GHSA-r4xp-prcw-77qf](https://github.com/advisories/GHSA-r4xp-prcw-77qf) | High | 1.5.0-beta.12 to before 1.7.7 | 1.7.7 | OAuth proxy |
| [GHSA-44jh-23m7-hpcf](https://github.com/advisories/GHSA-44jh-23m7-hpcf) (`@better-auth/drizzle-adapter`) | Low | 1.6.17 to before 1.7.7 | 1.7.7 | Rate limits stored in PostgreSQL |
| [GHSA-qq9h-g4jm-xgf3](https://github.com/advisories/GHSA-qq9h-g4jm-xgf3) | High | 1.1.3 to before 1.6.22 | 1.6.22 | Email OTP or magic link, plus open password sign-up |
| [GHSA-2vg6-77g8-24mp](https://github.com/advisories/GHSA-2vg6-77g8-24mp) | Low | 0.3.4 to before 1.6.11 | 1.6.11 | Sessions survive user deletion |
| [GHSA-g38m-r43w-p2q7](https://github.com/advisories/GHSA-g38m-r43w-p2q7) (CVE-2026-53516) | High | before 1.6.11 | 1.6.11 | OAuth linking to an unverified account |
| [GHSA-p6v2-xcpg-h6xw](https://github.com/advisories/GHSA-p6v2-xcpg-h6xw) (CVE-2026-45364) | High | before 1.4.17 | 1.4.17 | Rate limits avoided with IPv6 |
| [GHSA-xg6x-h9c9-2m83](https://github.com/advisories/GHSA-xg6x-h9c9-2m83) | Critical | before 1.4.9 | 1.4.9 | 2FA with `session.cookieCache` |
| [GHSA-x732-6j76-qmhm](https://github.com/advisories/GHSA-x732-6j76-qmhm) | High | before 1.4.5 | 1.4.5 | `disabledPaths` and rate limits avoided with `//` |
| [GHSA-569q-mpph-wgww](https://github.com/advisories/GHSA-569q-mpph-wgww) (CVE-2025-71401) | High | before 1.4.2 | 1.4.2 | Denial of service through the base path |

The SSO, SCIM, OAuth provider, Stripe, passkey, organization, Expo and Electron plugins have further advisories, some critical. If any is installed, read the [project's list](https://github.com/better-auth/better-auth/security/advisories).

### hono and @hono/node-server

| Advisory | Severity | Affected | Fixed | Applies when |
|---|---|---|---|---|
| [GHSA-mw99-gmf7-9h45](https://github.com/honojs/hono/security/advisories/GHSA-mw99-gmf7-9h45) | High | before 4.13.28; 5.0.0 to before 5.0.5 | 4.13.28, 5.0.5 | `HEAD` leaves handlers with streaming bodies running |
| [GHSA-4g8q-x826-x59j](https://github.com/honojs/hono/security/advisories/GHSA-4g8q-x826-x59j) | Medium | before 4.13.27; 5.0.0 to before 5.0.3 | 4.13.27, 5.0.3 | Constrained parameter and trailing slash. Middleware skipped |
| [GHSA-j3r2-rrfw-mq2r](https://github.com/honojs/hono/security/advisories/GHSA-j3r2-rrfw-mq2r) | Medium | before 4.13.27; 5.0.0 to before 5.0.3 | 4.13.27, 5.0.3 | `validator()` skipped |
| [GHSA-35wx-x9pq-979x](https://github.com/honojs/hono/security/advisories/GHSA-35wx-x9pq-979x) | Medium | before 4.13.27 | 4.13.27 | `app.mount()` |
| [GHSA-w7f3-43qv-6mx9](https://github.com/honojs/hono/security/advisories/GHSA-w7f3-43qv-6mx9) | Medium | 4.5.0 to before 4.13.27 | 4.13.27 | `except()` with a wildcard in the middle |
| [GHSA-586x-c76g-h528](https://github.com/honojs/hono/security/advisories/GHSA-586x-c76g-h528) | Medium | 4.5.0 to before 4.13.23 | 4.13.23 | `except()` with constrained parameters |
| [GHSA-39q9-qp46-w8xg](https://github.com/honojs/hono/security/advisories/GHSA-39q9-qp46-w8xg) | Medium | 4.12.16 to 4.13.17 | 4.13.18 | `bodyLimit()` memory use |
| [GHSA-h7mg-cq63-vhpq](https://github.com/advisories/GHSA-h7mg-cq63-vhpq) (CVE-2026-126358) | Medium | 4.1.4 to 4.13.15 | 4.13.16 | Default router skips wildcard middleware for some route sets |
| [GHSA-4m76-xfj5-7975](https://github.com/advisories/GHSA-4m76-xfj5-7975) (CVE-2026-126357) | Medium | before 4.13.16 | 4.13.16 | `mount()` |
| [GHSA-4h7h-rv7c-7m2v](https://github.com/advisories/GHSA-4h7h-rv7c-7m2v) (CVE-2026-126356) | Medium | 4.5.1 to 4.13.15 | 4.13.16 | `validator('form')` skipped |
| [GHSA-46wx-v44x-9hh2](https://github.com/advisories/GHSA-46wx-v44x-9hh2) (CVE-2026-126355) | Medium | before 4.13.16 | 4.13.16 | `csrf()` |
| [GHSA-8j4g-w8fx-2239](https://github.com/advisories/GHSA-8j4g-w8fx-2239) (CVE-2026-69207) | Medium | before 4.12.34 | 4.12.34 | `cors()` slow regular expression |
| [GHSA-88fw-hqm2-52qc](https://github.com/advisories/GHSA-88fw-hqm2-52qc) (CVE-2026-54290) | High | before 4.12.25 | 4.12.25 | `cors()` with credentials and the default origin |
| [GHSA-9vqf-7f2p-gf9v](https://github.com/advisories/GHSA-9vqf-7f2p-gf9v) (CVE-2026-44456) | Medium | before 4.12.16 | 4.12.16 | `bodyLimit()` avoided with chunked bodies |
| [GHSA-f67f-6cw9-8mq4](https://github.com/advisories/GHSA-f67f-6cw9-8mq4) (CVE-2026-22817) | High | before 4.11.4 | 4.11.4 | Hono JWT middleware |
| [GHSA-9p9w-j23h-x3px](https://github.com/honojs/node-server/security/advisories/GHSA-9p9w-j23h-x3px) (node-server) | Medium | 1.11.0 to before 1.19.20; 2.0.0 to before 2.1.13 | 1.19.20, 2.1.13 | A crafted `Host` changes the path. Matters with proxy path rules |
| [GHSA-2qhq-466j-6xf6](https://github.com/honojs/node-server/security/advisories/GHSA-2qhq-466j-6xf6) (node-server) | Medium | before 1.19.20; before 2.1.13 | 1.19.20, 2.1.13 | `%2e%2e` and proxy path rules |
| [GHSA-2vv2-chgx-hvvc](https://github.com/honojs/node-server/security/advisories/GHSA-2vv2-chgx-hvvc) (node-server) | Medium | before 1.19.20; before 2.1.13 | 1.19.20, 2.1.13 | An invalid response header value crashes the process |
| [GHSA-jpvv-r467-5p4w](https://github.com/advisories/GHSA-jpvv-r467-5p4w) (CVE-2026-126210, node-server) | Medium | before 1.19.18; 2.0.0 to before 2.1.6 | 1.19.18, 2.1.6 | Backslash and proxy path rules |

### drizzle-orm

| Advisory | Severity | Affected | Fixed | Applies when |
|---|---|---|---|---|
| [GHSA-gpj5-g38j-94v9](https://github.com/advisories/GHSA-gpj5-g38j-94v9) (CVE-2026-39356) | High | before 0.45.2; 1.0.0-beta.2 to before 1.0.0-beta.20 | 0.45.2, 1.0.0-beta.20 | User input in `sql.identifier()` or `.as()` |

### next, react and sharp

| Advisory | Severity | Affected | Fixed | Applies when |
|---|---|---|---|---|
| [GHSA-4f2j-f7g9-g3gf](https://github.com/vercel/next.js/security/advisories/GHSA-4f2j-f7g9-g3gf) (CVE-2026-154798) | High | 13.0.0 to 15.5.29; 16.0.0 to 16.5.1 | 15.5.31, 16.5.2 | Hosted on Vercel, with a server action redirect chain to an outside host |
| [GHSA-v3w4-h9c5-whmh](https://github.com/vercel/next.js/security/advisories/GHSA-v3w4-h9c5-whmh) (CVE-2026-154809) | Medium | 15.5.0 to 15.5.29; 16.0.0 to 16.5.1 | 15.5.31, 16.5.2 | Authorization in proxy with a query matcher |
| [GHSA-v7pf-f7p7-pj9g](https://github.com/vercel/next.js/security/advisories/GHSA-v7pf-f7p7-pj9g) (CVE-2026-154810) | Medium | 15.2.1 to 15.5.29; 16.0.0 to 16.5.1 | 15.5.31, 16.5.2 | A `<Link href>` that data can influence. XSS with no click |
| [GHSA-8887-pcm3-cj28](https://github.com/vercel/next.js/security/advisories/GHSA-8887-pcm3-cj28) (CVE-2026-154800) | High | 15.5.0 to 15.5.29; 16.0.0 to 16.5.1 | 15.5.31, 16.5.2 | Image optimizer, crafted TIFF |
| [GHSA-f3mh-rxg3-f5g2](https://github.com/advisories/GHSA-f3mh-rxg3-f5g2) (CVE-2026-119346) | Medium | 15.0.0 to 15.5.28; 16.0.0 to 16.4.4 | 15.5.29, 16.4.5 | Edge runtime routes. `HttpOnly` cookies exposed |
| [GHSA-vc7v-qv4w-wrv8](https://github.com/advisories/GHSA-vc7v-qv4w-wrv8) (CVE-2026-119351) | Medium | 16.2.0 to 16.4.4 | 16.4.5 | Nested `use cache` with root parameters |
| [GHSA-673q-mjm6-r5xr](https://github.com/advisories/GHSA-673q-mjm6-r5xr) | Critical | 16.0.0 to 16.4.0 | 16.4.1 | Remote code execution. `use cache` returning typed arrays |
| [GHSA-2464-fhr4-w9xw](https://github.com/advisories/GHSA-2464-fhr4-w9xw) | Critical | 10.0.0 to 15.5.27; 16.0.0 to 16.4.0 | 15.5.28, 16.4.1 | Remote code execution. Image optimizer with SVG |
| [GHSA-p3m5-59mp-jv5r](https://github.com/advisories/GHSA-p3m5-59mp-jv5r) (CVE-2026-94482) | High | 13.0.0 to 15.5.27; 16.0.0 to 16.4.0 | 15.5.28, 16.4.1 | Server actions, denial of service |
| [GHSA-cjq9-62q9-8jv4](https://github.com/advisories/GHSA-cjq9-62q9-8jv4) (CVE-2026-94483) | High | 16.0.0 to before 16.3.8 | 16.3.8 | Image optimizer, SSRF |
| [GHSA-vcvr-r3jv-pc5j](https://github.com/advisories/GHSA-vcvr-r3jv-pc5j) | Critical | 16.2.0 to before 16.3.6 | 16.3.6 | Remote code execution in `next/og` `ImageResponse` |
| [GHSA-2xp9-vwfh-vxw4](https://github.com/advisories/GHSA-2xp9-vwfh-vxw4) | Critical | 10.0.0 to before 15.5.24; 16.0.0 to before 16.3.3 | 15.5.24, 16.3.3 | Remote code execution. Image optimizer with AVIF |
| [GHSA-6gpp-xcg3-4w24](https://github.com/advisories/GHSA-6gpp-xcg3-4w24) (CVE-2026-64642) | High | 16.0.0 to before 16.2.11 | 16.2.11 | Proxy bypass with Turbopack and a single locale |
| [GHSA-p9j2-gv94-2wf4](https://github.com/advisories/GHSA-p9j2-gv94-2wf4) (CVE-2026-64645) | High | 12.0.0 to before 15.5.21; 16.0.0 to before 16.2.11 | 15.5.21, 16.2.11 | Rewrites with a destination host taken from input |
| [GHSA-26hh-7cqf-hhc6](https://github.com/advisories/GHSA-26hh-7cqf-hhc6) (CVE-2026-45109) | High | 15.2.0 to before 15.5.18; 16.0.0 to before 16.2.6 | 15.5.18, 16.2.6 | Proxy bypass through prefetch routes |
| [GHSA-492v-c6pp-mqqv](https://github.com/advisories/GHSA-492v-c6pp-mqqv) (CVE-2026-44574) | High | 15.4.0 to before 15.5.16; 16.0.0 to before 16.2.5 | 15.5.16, 16.2.5 | Proxy bypass through route parameters |
| [GHSA-9qr9-h5gf-34mp](https://github.com/advisories/GHSA-9qr9-h5gf-34mp) (React CVE-2025-55182) | Critical | 14.3.0-canary.77 to 15.x and 16.x before the fix | 15.0.5, 15.1.9, 15.2.6, 15.3.6, 15.4.8, 15.5.7, 16.0.7 | Remote code execution. Any App Router app |
| [GHSA-f82v-jwr5-mffw](https://github.com/advisories/GHSA-f82v-jwr5-mffw) (CVE-2025-29927) | Critical | 12.0.0 to before 12.3.5; 13.0.0 to before 13.5.9; 14.0.0 to before 14.2.25; 15.0.0 to before 15.2.3 | 12.3.5, 13.5.9, 14.2.25, 15.2.3 | Authorization in middleware |
| [GHSA-xqc2-xf4c-x3h3](https://github.com/advisories/GHSA-xqc2-xf4c-x3h3) (CVE-2026-126187, `react-server-dom-*`) | Critical | 19.0.0 to 19.0.8; 19.1.0 to 19.1.9; 19.2.0 to 19.2.8; 19.3.0 | 19.0.9, 19.1.10, 19.2.9, 19.3.1 | Remote code execution in rare cases with several typed arrays |
| [GHSA-wq5f-xc86-pv6w](https://github.com/advisories/GHSA-wq5f-xc86-pv6w) (`sharp`) | High | before 0.35.5 | 0.35.5 | SVG processing through librsvg |
| [GHSA-rgj7-g3m4-5g8c](https://github.com/advisories/GHSA-rgj7-g3m4-5g8c) (`sharp`) | High | before 0.35.4 | 0.35.4 | HEIF and AVIF processing |

### Traefik v3

Kubernetes-only advisories are left out. Versions 3.0 to 3.6 are also affected by most of these and get no fix.

| Advisory | Severity | Affected | Fixed | Applies when |
|---|---|---|---|---|
| [GHSA-jh7r-pf92-7jp8](https://github.com/traefik/traefik/security/advisories/GHSA-jh7r-pf92-7jp8) | High | 3.0.2 to 3.7.22; 3.8.0-rc.1 to 3.8.2 | 3.7.23, 3.8.3 | Compress middleware |
| [GHSA-7vpc-68c2-vjw4](https://github.com/traefik/traefik/security/advisories/GHSA-7vpc-68c2-vjw4) | High | 3.0.0 to 3.7.22; 3.8.0-rc.1 to 3.8.2 | 3.7.23, 3.8.3 | TCP routers that end TLS |
| [GHSA-42x2-976f-ph52](https://github.com/traefik/traefik/security/advisories/GHSA-42x2-976f-ph52) | Medium | 3.0.0 to 3.7.19 | 3.7.20, 3.8.0 | Provider credentials in debug logs |
| [GHSA-3rh5-223h-cpwr](https://github.com/traefik/traefik/security/advisories/GHSA-3rh5-223h-cpwr) | High | 3.0.0 to 3.7.19 | 3.7.20, 3.8.0 | Compress middleware, Brotli |
| [GHSA-cp28-5662-543f](https://github.com/traefik/traefik/security/advisories/GHSA-cp28-5662-543f) | High | 3.0.0 to 3.7.17 | 3.7.18 | Path rules and a backend that strips path parameters |
| [GHSA-5w68-77r2-r64c](https://github.com/traefik/traefik/security/advisories/GHSA-5w68-77r2-r64c) | Critical | 3.0.0 to 3.7.10 | 3.7.11 | `digestAuth` middleware |
| [GHSA-w4v4-9rw7-5326](https://github.com/advisories/GHSA-w4v4-9rw7-5326) (CVE-2026-88008) | High | 3.4.2 to before 3.7.13 | 3.7.13 | Request smuggling |
| [GHSA-v67p-phpq-fc8x](https://github.com/advisories/GHSA-v67p-phpq-fc8x) (CVE-2026-88004) | High | 3.2.0 to before 3.7.13 | 3.7.13 | Header cleaning avoided with trailers |
| [GHSA-f52w-8j3h-j724](https://github.com/advisories/GHSA-f52w-8j3h-j724) (CVE-2026-88009) | High | 3.0.0 to before 3.7.13 | 3.7.13 | Path rules, middleware and access logs. Default settings |
| [GHSA-3ccp-42pg-hgv6](https://github.com/advisories/GHSA-3ccp-42pg-hgv6) (CVE-2026-71324) | High | up to 3.6.23; 3.7.0 to 3.7.8 | 3.6.24, 3.7.9 | Responses mixed between users through `CONNECT` |
| [GHSA-cxjq-mrr5-89rv](https://github.com/advisories/GHSA-cxjq-mrr5-89rv) (CVE-2026-65600) | Critical | up to 3.6.22; 3.7.0 to 3.7.6 | 3.6.23, 3.7.7 | `ReplacePathRegex` middleware |
| [GHSA-xf64-8mw2-4gr2](https://github.com/advisories/GHSA-xf64-8mw2-4gr2) (CVE-2026-48020) | High | before 3.6.19; 3.7.0-ea.1 to before 3.7.3 | 3.6.19, 3.7.3 | `StripPrefix` with route-level auth |
| [GHSA-92mv-8f8w-wq52](https://github.com/advisories/GHSA-92mv-8f8w-wq52) (CVE-2026-29054) | High | 3.1.3 to 3.6.8 | 3.6.9 | A client removes `X-Real-Ip` and similar headers |

### PostgreSQL

All supported lines. The [full list](https://www.postgresql.org/support/security/) is long: the November 2026 releases alone fix more than 40 issues.

| CVE | Score | Affected | Fixed | Matters because |
|---|---|---|---|---|
| CVE-2026-120154 | 4.3 | 14 to 18 | 18.7, 17.12, 16.16, 15.20, 14.25 | `INSERT ... ON CONFLICT` reads rows despite RLS |
| CVE-2026-116311 | 5.4 | 15 to 18 | 18.7, 17.12, 16.16, 15.20 | `DROP OWNED` can remove restrictive policies |
| CVE-2026-120151 and others | 8.8 | 15 to 18 | 18.7, 17.12, 16.16, 15.20 | A signed-in database user can run code on the server |
| CVE-2026-116314, CVE-2026-116330 | 8.8 | 15 to 18 | 18.7, 17.12, 16.16, 15.20 | `pg_restore` and `pg_dump` client tools run code |
| CVE-2026-14666 | 4.2 | 15 to 18 | 18.6, 17.11, 16.15, 15.19 | RLS caching ignores role changes |
| CVE-2026-2005 | 8.8 | 15 to 18 | 18.2, 17.8, 16.12, 15.16 | `pgcrypto` extension |
| CVE-2025-8714, CVE-2025-8715 | 8.8 | 15 to 17 | 17.6, 16.10, 15.14 | Restoring a dump from a hostile server |
| CVE-2024-10976 | 4.2 | 15 to 17 | 17.1, 16.5, 15.9 | RLS in subqueries ignores user changes |

The page lists only supported versions, so older ones may be affected too.

### Node.js

| Release | Fixed in | Worst issue |
|---|---|---|
| [JSON.parse notice](https://nodejs.org/en/blog/vulnerability/december-2026-json-parse-vulnerability) (CVE-2026-143945) | 26.15.1 | **Critical.** Remote code execution from malformed JSON. All earlier 26.x. Versions 24 and 22 are not affected. The release index does not flag 26.15.1 as a security release, so tools that read that flag miss it |
| [December 2026](https://nodejs.org/en/blog/vulnerability/december-2026-security-releases) | 26.15.0, 24.24.0, 22.24.0 | High. HTTP/2 crash, TLS client identity and hostname checks |
| [November 2026](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases) | 26.13.1, 24.22.3, 22.23.5 | High. HTTPS and HTTP/2 memory disclosure and crashes |
| [October 2026](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases) | 26.12.1, 24.22.1, 22.23.4 | High. Brotli memory corruption, DNS and TLS hostname checks |

### Docker, containerd, runc and Tailscale

| Advisory | Severity | Affected | Fixed | Applies when |
|---|---|---|---|---|
| [GHSA-vfmq-r373-x89f](https://github.com/moby/moby/security/advisories/GHSA-vfmq-r373-x89f) (CVE-2026-135124) | Medium | Docker Engine before 29.10.1 | 29.10.1 | `docker cp` with read-only mounts |
| [GHSA-7cfq-22r6-qp73](https://github.com/moby/moby/security/advisories/GHSA-7cfq-22r6-qp73) (CVE-2026-92543) | High | before 29.8.2 | 29.8.2 | Image pulls with hostile DNS |
| [GHSA-x86f-5xw2-fm2r](https://github.com/moby/moby/security/advisories/GHSA-x86f-5xw2-fm2r) (CVE-2026-41567) | High | before 29.5.1 | 29.5.1 | `docker cp` into a hostile container. Version 28 has no fix |
| [GHSA-x4rx-4gw3-53p4](https://github.com/advisories/GHSA-x4rx-4gw3-53p4) (CVE-2025-54388) | Medium | 28.2.0 to before 28.3.3 | 28.3.3 | firewalld reload exposes ports bound to localhost |
| [GHSA-xvf6-j2xc-68w3](https://github.com/opencontainers/runc/security/advisories/GHSA-xvf6-j2xc-68w3) (CVE-2026-151720) | High | runc 1.0.0-rc3 to 1.4.4; 1.5.0-rc.1 to 1.5.3; 1.6.0-rc.1 to 1.6.0 | 1.4.5, 1.5.4, 1.6.1 | Containers that share a volume can reach host files |
| [GHSA-9493-h29p-rfm2](https://github.com/advisories/GHSA-9493-h29p-rfm2), [GHSA-qw9x-cqr3-wc7r](https://github.com/advisories/GHSA-qw9x-cqr3-wc7r), [GHSA-cgrx-mc8f-2prm](https://github.com/advisories/GHSA-cgrx-mc8f-2prm) | High | runc up to 1.2.7; 1.3.0-rc.1 to 1.3.2 | 1.2.8, 1.3.3 | Container escape with a hostile image or config |
| [GHSA-mg9q-2m7w-vv47](https://github.com/containerd/containerd/security/advisories/GHSA-mg9q-2m7w-vv47) (CVE-2026-156993) | High | containerd 2.0.0 to before 2.0.15; 2.3.0 to before 2.3.9; 2.4.0 to before 2.4.4 | 2.0.15, 2.3.9, 2.4.4 | Checkpoint restore |
| [TS-2026-014](https://tailscale.com/security-bulletins) | Not stated | Tailscale before 1.104.4 | 1.104.4 | Tailscale SSH socket forwarding reaches root-only sockets |
| [TS-2026-009](https://tailscale.com/security-bulletins) | Not stated | before 1.98.9 | 1.98.9 | Tailscale SSH allowed root against the policy |

### GitHub Actions

| Advisory | Severity | Affected | Fixed | What to do |
|---|---|---|---|---|
| [GHSA-69fq-xp46-6x23](https://github.com/advisories/GHSA-69fq-xp46-6x23) (CVE-2026-33634, `aquasecurity/trivy-action`) | Critical | before 0.35.0 | 0.35.0 | If it ran on 2026-03-19 or 2026-03-20, rotate every secret it could read. The Trivy images 0.69.5 and 0.69.6 were also malicious |
| [GHSA-mrrh-fwg8-r2c3](https://github.com/advisories/GHSA-mrrh-fwg8-r2c3) (CVE-2025-30066, `tj-actions/changed-files`) | High | up to 45.0.7 | 46.0.1 | If it ran on 2025-03-14 or 2025-03-15, rotate |

### No advisory found

On 2026-12-28 the GitHub Advisory Database had no entry for `postgres` (postgres.js), `stripe`, `resend`, `svix`, `drizzle-kit`, `@hono/zod-validator` and `@better-auth/core`. That means none was published there, not that none exists.

## What could not be verified

- **CIS Benchmarks.** The documents need a registration. The site shows that benchmarks exist for Docker and for Ubuntu 22.04, 24.04 and 26.04, but the individual control numbers were not read, so none is quoted.
- **Reachability.** The tables say when an advisory applies in general. Nobody tested whether any application is exploitable.
- **Next.js on Vercel.** Some advisories name self-hosted applications only. Whether Vercel's platform protects a hosted app from the others was not confirmed for each one, so treat the version as the test.
- **React and Next.js.** The React advisory CVE-2026-126187 was not matched to specific `next` versions by its own text. The link to the Next.js `use cache` advisory is likely, but not confirmed.
- **Traefik path rules and Hono together.** The two projects document their own behaviour. The combined behaviour has to be tested on the real setup.
- **Ubuntu packages.** Ubuntu backports fixes without changing the upstream version number. For Docker, containerd, runc or PostgreSQL installed from Ubuntu's own repository, check the Ubuntu security notice rather than this table.
- **Transitive packages.** Only the packages named here were searched. Run `npm audit` for the rest.
- **Vendor internals.** The security of Stripe, Resend, Cloudflare and Vercel themselves is outside this checklist.
- **Legal duties.** Breach notice periods and privacy law depend on the country and were not researched.

## References

- OWASP: [Top 10:2025](https://owasp.org/Top10/2025/), [Top 10:2021](https://owasp.org/Top10/2021/), [API Security Top 10 2023](https://owasp.org/API-Security/editions/2023/en/0x11-t10/), [ASVS 5.0.0](https://github.com/OWASP/ASVS/tree/v5.0.0/5.0), [Cheat Sheet Series](https://cheatsheetseries.owasp.org/)
- Advisories: [GitHub Advisory Database](https://github.com/advisories), [better-auth](https://github.com/better-auth/better-auth/security/advisories), [hono](https://github.com/honojs/hono/security/advisories), [node-server](https://github.com/honojs/node-server/security/advisories), [Next.js](https://github.com/vercel/next.js/security/advisories), [Traefik](https://github.com/traefik/traefik/security/advisories), [moby](https://github.com/moby/moby/security/advisories), [runc](https://github.com/opencontainers/runc/security/advisories), [containerd](https://github.com/containerd/containerd/security/advisories), [PostgreSQL](https://www.postgresql.org/support/security/), [Node.js](https://nodejs.org/en/blog/vulnerability), [Tailscale](https://tailscale.com/security-bulletins)
