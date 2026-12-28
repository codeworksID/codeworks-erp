# CodeWorks ERP website

Live address: https://erp.codeworks.co.id (`SITE_URL` in `lib/site.ts`).

The landing and download site for the desktop app. CodeWorks ERP is free,
open source software under the MIT licence; the source is at
https://github.com/codeworksID/codeworks-erp.

Next.js (App Router) + Tailwind. No database, no
accounts, no payments, no secrets. It lives in this repo next to the
desktop app but is its own package: run every command from `website/`.

| Page | What it does |
| --- | --- |
| `/en`, `/id` | Home (English is the default; `/` redirects to `/en`) |
| `/download` | Download button (`DOWNLOAD_URL`, or the latest GitHub release) |
| `/faq` | Common questions |
| `/legal/privacy` | Privacy policy, once its text is written in `lib/legal.ts` |

Copy for both languages is in `lib/dict/id.ts` and `lib/dict/en.ts`; they must
have the same keys (`tests/uat/website-static.test.ts` in the repo root checks
that).

## Local development

```bash
npm install
npm run dev     # http://localhost:3100
```

Don't run `npm run build` while `npm run dev` is running; stop the dev server
first (and delete `.next` if a build fails on stale files).

## Deploying on Coolify

1. **Application**: New Resource → this Git repo, branch, **Base Directory `/website`**, Build Pack **Dockerfile**, port **3000**.
2. **Environment variables** (all optional, see `.env.example`): `DOWNLOAD_URL`, `SUPPORT_EMAIL`, `SUPPORT_WHATSAPP`.
3. A domain with HTTPS (Coolify issues the certificate).
