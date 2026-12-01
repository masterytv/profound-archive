# Cloudflare cache rule for public pages (Dec 2026)

Why: in Nov 2026, Cloudflare served only ~25% of requests from its cache (static files), so
almost every page view reached Cloud Run. Video (`/video/*`) and UAP (`/uap/persons/*`, etc.)
pages also answer `private, no-store`, so they are rendered fresh on every visit. This rule lets
Cloudflare keep a copy of the public pages for 2 hours, so repeat views never reach Cloud Run.

## The rule

Cloudflare → projectprofound.org → Caching → Cache Rules → Create rule.

- **Rule name:** Cache public pages (anonymous visitors)
- **When incoming requests match…** → Edit expression, paste:

```
(http.host eq "projectprofound.org" and (http.request.uri.path eq "/" or starts_with(http.request.uri.path, "/video/") or starts_with(http.request.uri.path, "/uap/") or starts_with(http.request.uri.path, "/experiencer/") or starts_with(http.request.uri.path, "/blog") or starts_with(http.request.uri.path, "/questions")) and not http.request.uri.query contains "_rsc" and not http.cookie contains "sb-")
```

- **Cache eligibility:** Eligible for cache
- **Edge TTL:** Ignore cache-control header and use this TTL → **2 hours**
- **Browser TTL:** Respect origin TTL (leave as is)
- Deploy.

## What each part is for

- `http.host eq "projectprofound.org"`: production only; staging is never cached.
- The paths: public pages that look the same for every anonymous visitor. Not `/admin`, `/api`,
  `/share`, `/login`, `/auth`, `/profile`, `/dashboard`, `/experiences`, which are personal.
- `not … contains "_rsc"`: Next.js fetches page data for in-app navigation from the same address
  with `?_rsc=…`; those answers are not HTML and must not be mixed with the page.
- `not http.cookie contains "sb-"`: anyone logged in (Supabase's `sb-…-auth-token` cookie) always
  gets a fresh page, so admins still see their admin-only parts of blog and question pages.

## After each production rollout

New builds change the JavaScript file names. Within 2 hours of a rollout a cached page can still
point at the old build. After promoting to `main`: Caching → Configuration → **Purge Everything**.

## Checking it works

```
curl -sI https://projectprofound.org/video/003WkAP9aIU | grep -i cf-cache-status
```

Run it twice: the first says `MISS` (or `EXPIRED`), the second `HIT`. Before the rule it says
`DYNAMIC`. Cloudflare's Overview → "Percent Cached" should rise from ~25% over the next days.

## To undo

Caching → Cache Rules → switch the rule off. Nothing in the app depends on it.
