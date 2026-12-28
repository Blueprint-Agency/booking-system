# booking-cdn

Edge proxy that serves the Cloudflare R2 bucket at `cdn.reservetoday.app`.

## Why this exists

`cdn.reservetoday.app` used to be an R2 **custom domain** — R2 bound directly to the hostname and
Cloudflare's proxy served it. That stopped being possible on 2026-08-31, when `reservetoday.app`
moved to Vercel nameservers to get the wildcard domains multi-tenancy depends on. R2 binds a custom
domain through the Cloudflare proxy, which requires the zone to be on Cloudflare nameservers, so
the binding cannot be recreated. The record was lost in the move and is not restorable in its old
form.

The sibling project `kaiteki` still does it the old way — `kaiteki.my` is on Cloudflare and
`cdn.kaiteki.my` serves from R2 behind the proxy. That works *because* the zone never moved, which
makes it the control case rather than a pattern to copy here.

This project restores the hostname by putting Vercel's edge in front of the bucket instead of
Cloudflare's. The bucket's `pub-<hash>.r2.dev` URL becomes a private origin and is never public.

## How it works

`vercel.json` rewrites every path to the edge function, which fetches the same key from
`R2_ORIGIN` and streams it back with a one-year immutable `Cache-Control`. Assets are addressed by
key and replaced by writing a new key rather than mutating one, so that TTL is safe.

Profile pictures, the keys under `t/<tenant id>/avatars/`, are the exception: they are served
`public, max-age=86400`, with no `immutable`. Each upload gets a new key too, but a picture its
owner removed, or that went with an erased member, has to stop showing, and a day is how long a
cached copy can outlive it.

```
GET https://cdn.reservetoday.app/workshops/hatha-intro.jpg
  → /api/asset?key=workshops/hatha-intro.jpg
  → ${R2_ORIGIN}/workshops/hatha-intro.jpg
```

Range requests and conditional validators (`if-none-match`, `if-modified-since`) are forwarded, so
206 and 304 still work. Origin errors return a bare 404 or 502 with `no-store` — the origin's own
body is dropped because it names the `r2.dev` host.

**What it refuses.** Nothing below reaches the bucket.

- **Staff documents: 404**, the answer for a key that holds nothing
  (`docs/md/backend-architecture.md` § 6c).
- **A key that could be read two ways: 400.** One with `..`, `//` or a leading slash, or that still
  holds a percent sign, a question mark, a hash, a backslash or a control character once decoded.
- **A query of the caller's own: 400.** An asset has one address, so one cached copy answers for it.
  Nothing the apps build adds a query to a CDN address.

Every answer carries `X-Content-Type-Options: nosniff` and
`Content-Security-Policy: default-src 'none'; sandbox`, so a file opened on its own runs and loads
nothing. Pictures and PDFs opened directly still display.

`scripts/cdn-asset.test.mjs` tests it: `node --test scripts/cdn-asset.test.mjs`.

## Vercel setup

Vercel project `booking-cdn`, Root Directory `cdn/`, serving `cdn.reservetoday.app` from the
Production scope. `R2_ORIGIN` is the bucket's `pub-<hash>.r2.dev` URL.

Deploy to a preview first and open a picture there: the function refuses any query but the one
`vercel.json` writes, so a change in how the rewrite passes `key` would refuse every asset.

No DNS record is needed: the zone's `*` ALIAS already resolves the name to Vercel, and attaching
the domain to this project is what claims it. Vercel issues the certificate.

**Staging and production share one bucket and one CDN host.** `R2_PUBLIC_URL` is
`https://cdn.reservetoday.app` in *both* GitHub Environments. That is a deliberate simplification,
and it couples the two: an object uploaded from staging is served on production URLs, and deleting
one in staging removes it from production. Keys are UUID-based, so they do not collide — but they
are not isolated either.

Splitting them later means a second bucket, a second `R2_ORIGIN` on the Preview scope, and
`cdn.staging.reservetoday.app` attached to a preview deployment. Preview-scope environment
variables are keyed by Git branch, so that requires the project to be connected to a Git
repository first — `booking-cdn` currently is not, and is deployed from the CLI.
