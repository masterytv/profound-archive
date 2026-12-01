# Profound UFO (profoundufo.com): two sites, one app

The UFO/UAP pages (`src/app/uap/**`) are served as their own site at
**profoundufo.com**, while **projectprofound.org** becomes NDE-only. Both sites
come from the same codebase, the same Firebase App Hosting backend and the same
Supabase database. The routing rules live in `src/lib/site/sites.ts` and are
applied in `src/proxy.ts`.

## How it works

| Request | What happens |
|---|---|
| `profoundufo.com/` | serves `/uap` (rewrite, the URL stays clean) |
| `profoundufo.com/timeline`, `/video/<id>`, … | serves `/uap/timeline`, … page for page |
| `profoundufo.com/login`, `/join`, `/profile`, `/dashboard`, `/privacy`, `/terms` | shared pages, re-exported under `src/app/uap/<page>` so they keep the UFO header |
| `profoundufo.com/about` | the UFO site's own About page (`src/app/uap/about`); `/about/founder` etc. go to projectprofound.org |
| `profoundufo.com/dashboard` | the signed-in dashboard with **UAP** collections/searches only; projectprofound.org/dashboard shows **NDE** only once live |
| `profoundufo.com/favicon.ico` | the Profound UFO icon (`next.config.ts` rewrite) |
| `profoundufo.com/uap/...` (old internal links) | 308 to the clean URL |
| `profoundufo.com/api/*`, `/auth/*`, files | served as-is (shared) |
| `profoundufo.com/<NDE page>`, `/admin` | 307 to projectprofound.org |
| `projectprofound.org/uap/...` | **only when `UFO_SITE_LIVE=true`**: 308 to `profoundufo.com/...` |

Admin stays on projectprofound.org for both sites (`/admin` on the UFO host
redirects there). Contact messages from the UFO About page arrive tagged
"[Profound UFO]".

Header and footer pick their site from the route segment (`useSiteId` in
`src/components/site/use-site.ts`). Once live, projectprofound.org shows only
NDE menus, profoundufo.com only UFO menus, and each footer links the other as
its "Sister site".

SEO: each host has its own `sitemap.xml` (`src/app/sitemap.ts` and
`src/app/uap/sitemap.ts`) and `robots.txt`. UFO canonical, OG and JSON-LD URLs
go through `publicUrl()`. Logins work on both sites, but each domain has its own
session, so someone who signs in on one is not signed in on the other.

**Adding a new UFO page folder:** add it to `UFO_SEGMENTS` in
`src/lib/site/sites.ts`. A test fails until you do.

## Environment

| Variable | Production (`apphosting.yaml`) | Staging (`apphosting.staging.yaml`) |
|---|---|---|
| `UFO_SITE_URL` | `https://profoundufo.com` | `https://staging.profoundufo.com` |
| `UFO_SITE_LIVE` | `"false"` until cut-over | `"true"` |

For local testing, run with `UFO_SITE_LIVE=true UFO_SITE_URL=http://ufo.localhost:3000 NEXT_PUBLIC_SITE_URL=http://localhost:3000`
and open `http://ufo.localhost:3000` (browsers resolve `*.localhost` to your own machine).

## One-time setup (done in consoles, not code)

1. **Cloudflare DNS** for profoundufo.com: the Firebase A/TXT/CNAME records, all
   set to **DNS only (grey cloud)**.
2. **Firebase App Hosting → Settings → Domains:**
   - `staging.profoundufo.com` on the staging backend
   - `profoundufo.com` and `www.profoundufo.com` on the production backend
3. **Supabase → Authentication → URL Configuration → Redirect URLs:** add
   `https://profoundufo.com/**` and `https://staging.profoundufo.com/**`.

## Production cut-over

1. Confirm that profoundufo.com shows **Connected** on the production backend.
2. Merge `staging` → `main` (with `UFO_SITE_LIVE` still `"false"`). profoundufo.com
   now serves the UFO pages, and projectprofound.org is unchanged.
3. Set `UFO_SITE_LIVE` to `"true"` in `apphosting.yaml` (its own small PR to
   `main`). Once it rolls out, the redirects and the split header/footer go live.
4. If projectprofound.org is proxied through Cloudflare with any page caching,
   purge `/uap/*` so cached copies don't outlive the redirects.
5. Google Search Console: add the profoundufo.com property and submit
   `https://profoundufo.com/sitemap.xml`. Optionally, use "Change of address" for
   the moved section.

## Known follow-ups

- Internal links in UFO pages use clean paths (2026-12). `tests/lib/ufo-clean-links.test.ts`
  fails if a `/uap/...` link is added to a UFO-only file; use clean paths there, and
  `publicUrl('/uap/...')` / `ogImage('/uap/...')` only where an internal route is meant.
  UFO blog markdown stored with `/uap/...` links is rewritten at render time (`cleanUapLinks`).
- Logo files (mark, lockups, favicon, app icon) are in `public/brand/`, and the
  header/footer version is `src/components/site/ufo-wordmark.tsx`.
- profoundufo.com is DNS-only (grey cloud), so Cloudflare doesn't cache or
  proxy it.

## Rolling back

Since the UFO pages link with clean paths, they assume they are served from
profoundufo.com. Setting `UFO_SITE_LIVE` back to `"false"` would bring
projectprofound.org/uap/... back with broken internal links. To roll back the split,
revert the link cleanup commit as well, not just the flag.
