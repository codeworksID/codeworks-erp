# Code Signing & macOS Notarization

CodeWorks ERP ships **Windows-first** (V1). This document explains how to turn on
Authenticode signing for the Windows NSIS installer and how to enable macOS
signing + notarization later as a **one-env-var change**.

Everything is env-driven. **No certificate or password is ever committed.**
`electron-builder` reads credentials from the environment at signing time and —
critically — **skips signing entirely (without failing) when the secrets are
absent**. That is what keeps PRs, forks, and smoke CI green.

- [How signing is wired](#how-signing-is-wired)
- [Publisher name, update feed and fuses (build-time)](#publisher-name-update-feed-and-fuses-build-time)
- [Obtain an Authenticode certificate](#obtain-an-authenticode-certificate)
- [Configure GitHub Actions secrets](#configure-github-actions-secrets)
- [macOS signing + notarization (one-env-var flip)](#macos-signing--notarization-one-env-var-flip)
- [Verifying a build is signed](#verifying-a-build-is-signed)

## How signing is wired

`electron-builder.yml` declares the *shape* of signing under
`win.signtoolOptions` (sha256-only algorithm and the RFC 3161 timestamp
server). The publisher name is injected at build time (see the next section).
It deliberately does **not** contain the certificate or its password — those
are supplied at build time via environment variables:

| Variable | Meaning | GitHub secret |
| --- | --- | --- |
| `WIN_CSC_LINK` | Path / `https://` URL / **base64 content** of the `.pfx` | `WIN_CSC_LINK` |
| `WIN_CSC_KEY_PASSWORD` | Password that unlocks the `.pfx` | `WIN_CSC_KEY_PASSWORD` |

electron-builder treats an **empty or unset** `WIN_CSC_LINK` as "no signing
info identified" and logs:

```
no signing info identified, signing is skipped  signHook=false cscInfo=null
```

then produces the installer unsigned. A signed build happens only when the
secrets are present. `tests/signing-config.test.ts` locks the config contract
in place.

> ⚠️ **Before the first signed release**, set `MAIN_VITE_WIN_PUBLISHER_NAME`
> to the **exact CN (Common Name)** of your certificate (the value Windows
> shows as "Verified publisher"). A wrong value makes every update fail its
> signature check; a missing value fails `npm run dist`.

## Publisher name, update feed and fuses (build-time)

The values the shipped app TRUSTS are fixed at build time, never read from a
customer machine's environment. Set them in CI (or in a git-ignored
`.env.production.local`, see `.env.example`):

| Variable | Used by | Effect |
| --- | --- | --- |
| `MAIN_VITE_UPDATE_OWNER` | electron-builder + electron-vite | GitHub owner of the Releases feed |
| `MAIN_VITE_UPDATE_REPO` | electron-builder + electron-vite | GitHub repo of the Releases feed |
| `MAIN_VITE_WIN_PUBLISHER_NAME` | electron-builder + electron-vite | Exact Authenticode CN |

How they flow:

1. `electron-builder.yml` has `extends: ./scripts/electron-builder.build-time.cjs`.
   That layer reads the three variables (process env first, then
   `.env.production.local`, `.env.production`, `.env.local`, `.env`) and
   deep-merges:
   - `win.signtoolOptions.publisherName: <CN>`
   - `publish: { provider: github, owner, repo, publisherName: [<CN>] }`

   electron-builder writes that publish block into `resources/app-update.yml`,
   including `publisherName`. (A JS layer is needed because electron-builder
   does not expand `${env.*}` inside `signtoolOptions` or the array-typed
   `publish.publisherName`.)
2. `npm run build` bakes the same variables into the main bundle
   (`src/main/build-config.ts`). `src/main/updater.ts` calls `setFeedURL`
   with the baked owner/repo, requires the baked CN in the publisher list,
   delegates to electron-updater's Authenticode check, and forces
   `allowDowngrade = false`.
3. **Fail closed.** electron-updater SKIPS signature verification when
   `app-update.yml` has no `publisherName`, so:
   - packaging fails when any of the three variables is missing;
   - a packaged app without a baked CN never configures the updater;
   - the custom verify hook rejects an empty publisher list.

Smoke builds that never ship can set `ERP_ALLOW_UNCONFIGURED_BUILD=1`: the
publish block is omitted (no `app-update.yml`) and the packaged updater stays
disabled.

**Electron fuses.** `electron-builder.yml` sets `electronFuses` (applied by
electron-builder right before signing): `runAsNode: false`,
`enableNodeOptionsEnvironmentVariable: false`,
`enableNodeCliInspectArguments: false`,
`enableEmbeddedAsarIntegrityValidation: true`, `onlyLoadAppFromAsar: true`,
`enableCookieEncryption: true`. Consequences: the packaged app cannot be
driven as a plain Node runtime (`ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`,
`--inspect` are ignored) and only loads code from the integrity-checked
`app.asar`. `process.fork` from the main process will not work — use
`utilityProcess` if that is ever needed. Verify with
`npx @electron/fuses read --app "release/win-unpacked/CodeWorks ERP.exe"`.

**Packaged migrations.** `drizzle/` ships as `resources/drizzle` (`extraResources`); the main
process resolves it as `process.resourcesPath/drizzle`.

## Obtain an Authenticode certificate

An Authenticode code-signing certificate is purchased from a CA and exported as
a PKCS#12 (`.pfx`) file that bundles the certificate + private key:

1. **Buy an OV code-signing cert** from a CA such as **DigiCert**, **Sectigo**
   (recommended for CI workflows), or **SSL.com**. (An **EV** cert's private
   key is bound to a hardware token and **cannot** be exported to a `.pfx` —
   EV requires Azure Trusted Signing or a USB-token signing machine instead.
   OV is the correct grade for CI.) **Azure Trusted Signing** is a no-key
   alternative supported directly in GitHub Actions if you prefer not to manage
   a `.pfx` at all.
2. **Export to `.pfx`** from the certificate store:
   - Windows: `certmgr.msc` → your cert under *Personal* → right-click →
     *All Tasks* → *Export* → *Yes, export the private key* → PKCS#12 (.PFX).
   - macOS: Keychain Access → export the certificate + private key as
     `.p12` (electron-builder accepts both extensions).
3. Keep the `.pfx` + its password somewhere safe (a password manager or the
   CA's issued-credential record). Never commit them — `.gitignore` already
   blocks `*.pfx` / `*.p12`.

## Configure GitHub Actions secrets

The certificate must be stored **base64-encoded** in a GitHub secret
(`WIN_CSC_LINK`). The file itself is never uploaded.

```bash
# one-time, on a trusted machine that holds the .pfx:
base64 -w 0 CodeWorks.pfx            # macOS/Linux
certutil -encode -f CodeWorks.pfx tmp.b64 && type tmp.b64   # Windows
```

Copy the single-line base64 string and add it as a GitHub secret, together
with the password:

1. GitHub repo → **Settings → Secrets and variables → Actions**.
2. **New repository secret** `WIN_CSC_LINK` → paste the base64 string.
3. **New repository secret** `WIN_CSC_KEY_PASSWORD` → the `.pfx` password.

The `.github/workflows/ci.yml` windows job already forwards both secrets into
the packaging step:

```yaml
env:
  WIN_CSC_LINK: ${{ secrets.WIN_CSC_LINK }}
  WIN_CSC_KEY_PASSWORD: ${{ secrets.WIN_CSC_KEY_PASSWORD }}
```

On forks / PRs the secrets are empty, electron-builder sees no signing info,
and the build stays unsigned — exactly what smoke CI wants.

## macOS signing + notarization (one-env-var flip)

macOS is **not** a V1 shipping target — the mac CI job is smoke-only and sets
`CI_MAC_SIGNING: 'false'`. The wiring below means turning on real mac signing
for a future release is a one-env-var change with **no `electron-builder.yml`
edit**:

- `electron-builder.yml` `mac.notarize: true` is already in place. In
  electron-builder **26** the notarize option is a **boolean** (not the pre-24
  object form with inline `teamId`/`appleId`/`password`). Credentials are read
  from the environment:
  - `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID`, **or**
  - `APPLE_API_KEY` + `APPLE_API_KEY_ID` + `APPLE_API_ISSUER` (preferred —
    see the electron-builder security note), **or**
  - `APPLE_KEYCHAIN` + `APPLE_KEYCHAIN_PROFILE`.
- With no `APPLE_*` vars and/or no signing identity in the keychain,
  electron-builder **skips** signing + notarization rather than failing. The
  runner must be a Mac with a "Developer ID Application" certificate installed
  (or `CSC_LINK` pointing at a `.p12`) for signing to happen at all.

To enable on the release workflow later:

```yaml
env:
  CI_MAC_SIGNING: 'true'   # flips the gate below
  APPLE_ID: ${{ secrets.APPLE_ID }}
  APPLE_APP_SPECIFIC_PASSWORD: ${{ secrets.APPLE_APP_SPECIFIC_PASSWORD }}
  APPLE_TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}
  # or: APPLE_API_KEY / APPLE_API_KEY_ID / APPLE_API_ISSUER
```

Generate the app-specific password at https://appleid.apple.com (Account →
Sign-In & Security → App-Specific Passwords) and store it as a secret. Do **not**
use your normal Apple ID password.

## Verifying a build is signed

- **Windows**: right-click the `.exe` → Properties → Digital Signatures, or
  PowerShell: `Get-AuthenticodeSignature .\file.exe` — `Status: Valid` and
  `SignerCertificate.Subject` shows the publisher CN.
- **Unsigned smoke check**: the build log contains
  `no signing info identified, signing is skipped`.
- **macOS**: `codesign --verify --deep --strict ERP\ Desktop.app` and
  `spctl --assess --type execute` (notarization).
