# CodeWorks ERP: Release Runbook

How to cut a Windows release, verify the signed auto-update path, advance the
staged rollout, and roll back when something goes wrong. This is the operator
document for the GitHub-Releases auto-updater wired in `src/main/updater.ts`
(plan todo 33) and the code-signing contract in `docs/signing.md` (todo 32).

Read `docs/signing.md` first if you are cutting the **first signed release**:
it covers certificate procurement and the GitHub Actions secrets.

- [Where the release config lives](#where-the-release-config-lives)
- [Pre-release checklist (do not skip)](#pre-release-checklist-do-not-skip)
- [1. Cut the release](#1-cut-the-release)
- [2. Verify the signed update on a test machine](#2-verify-the-signed-update-on-a-test-machine)
- [3. Advance the staged rollout](#3-advance-the-staged-rollout)
- [4. Rollback](#4-rollback)
- [5. Emergency: I shipped a bug](#5-emergency-i-shipped-a-bug)
- [Tauri preview build (optional)](#tauri-preview-build-optional)
- [Release cadence](#release-cadence)

## Where the release config lives

Everything the shipped app trusts is baked into the **build**; only the
rollout percentage is read at **runtime**.

1. **Build-time variables** (CI env or `.env.production.local`, see
   `.env.example` and [`signing.md`](signing.md)):
   `MAIN_VITE_UPDATE_OWNER`,
   `MAIN_VITE_UPDATE_REPO`, `MAIN_VITE_WIN_PUBLISHER_NAME` (required by
   `npm run dist`). The same values feed electron-builder's static
   `publish:` block / `app-update.yml` (via
   `scripts/electron-builder.build-time.cjs`) and the runtime updater guard
   (`src/main/updater.ts`), so they can no longer drift apart. A packaged app
   ignores the customer's environment for all of them.
2. **`UPDATE_STAGED_PERCENT` (runtime env on the client).** Gates whether the
   update check runs at all. See [section 3](#3-advance-the-staged-rollout).

## Pre-release checklist (do not skip)

Run these in order. Every item blocks the release.

- [ ] **1. Build-time variables are set for the release build.**
  `MAIN_VITE_WIN_PUBLISHER_NAME` must be the **exact CN** of the cert you will
  sign with (otherwise every update fails `ERR_UPDATER_INVALID_SIGNATURE`);
  `MAIN_VITE_UPDATE_OWNER` / `MAIN_VITE_UPDATE_REPO` must name the Releases
  repo. `ERP_ALLOW_UNCONFIGURED_BUILD` must NOT be set.
  - How to read the exact CN: `Get-AuthenticodeSignature .\file.exe` shows the
    `SignerCertificate.Subject` on a machine that has a signed build, or
    inspect the `.pfx` with `openssl pkcs12 -in CodeWorks.pfx -clcerts -nokeys`
    and read the `CN=` of the subject line.
  - After `npm run dist`, check `release/win-unpacked/resources/app-update.yml`
    contains `owner`, `repo` and `publisherName`.
- [ ] **2. `LICENSE.txt` is present at the repo root.** The NSIS installer
  shows the MIT licence on its license page (`electron-builder.yml` sets
  `nsis.license: LICENSE.txt`). A missing file fails `npm run dist`.
- [ ] **3. Full gate is green:** `npm run typecheck`, `npm run lint`,
  `npm test`, `npm run build`. There is no CI
  workflow in the repo yet, so run it on your PC, together with
  `npm run test:parity` and `cargo test --workspace`.
- [ ] **4. You are on `main`, working tree clean**, and you have the signing
  secrets available to the build (see below). An unsigned installer in the
  `release/` folder must never be uploaded as a real release.

## 1. Cut the release

Everything below is run from the repo root (the release checkout).

### 1a. Bump the version

`package.json` → `"version"` is the single source of truth. The artifact name
and the GitHub release tag both derive from it.

```bash
# 0.1.0 → 0.2.0 (semver). Pre-1.0, hotfixes still bump the PATCH:
# 0.1.0 → 0.1.1. See "Release cadence" at the bottom.
npm version 0.2.0 --no-git-tag-version
```

The Tauri build and the version shown in the app read the same field. Add the
changes to `CHANGELOG.md`.

Do not push the tag manually; the GitHub Release (step 1d) is the tag. Commit
the version bump together with any release-notes edits.

### 1b. Build the signed installer

`npm run dist` runs `electron-builder --config electron-builder.yml`
(`package.json` `scripts.dist`), which builds the NSIS installer **and** emits
`latest.yml`, the update metadata the updater fetches.

Signing is env-driven and never committed (`docs/signing.md`):

```powershell
# Windows PowerShell (the supported release path; CI is windows-latest):
$env:WIN_CSC_LINK = "C:\certs\CodeWorks.pfx"   # path to the .pfx works locally
$env:WIN_CSC_KEY_PASSWORD = '...'              # the .pfx password
npm run dist
```

`WIN_CSC_LINK` also accepts the base64 string form; that is how the value is
stored as a GitHub secret for CI (see `docs/signing.md`). A plain file path is
simpler for a local run.

On Linux/macOS the same env vars work for building, but **full NSIS packaging
is Windows-only**. On a non-Windows host electron-builder needs `wine` to
extract the uninstaller and will fail with `wine process failed ENOENT` (T31/T32
learnings). Cut releases on Windows, or on the CI windows job.

Expected artifacts in `release/` (pattern `artifactName` in
`electron-builder.yml`):

```
release/CodeWorks-ERP-0.2.0-x64.exe     # the NSIS installer
release/CodeWorks-ERP-0.2.0-x64.exe.blockmap
release/latest.yml                     # electron-updater metadata
```

The NSIS target is `x64` only (`electron-builder.yml` `win.target.arch`), so
the artifact is always `CodeWorks-ERP-{version}-x64.exe`. The installer-smoke
spec (`tests/e2e/installer-smoke.spec.ts`) checks that the produced exe is a
real NSIS bundle (MZ header) with its `.blockmap` and a non-empty `latest.yml`
carrying `version:` and `files:`. All are present after a
clean `npm run dist`.

**Verify it is signed** before uploading:

```powershell
Get-AuthenticodeSignature ".\release\CodeWorks-ERP-0.2.0-x64.exe"
# Status: Valid
# SignerCertificate.Subject → CN must equal the publisherName you set in step 1.
```

An unsigned build logs `no signing info identified, signing is skipped`. If you
see that in the build output, stop: an unsigned release is rejected by every
client's verifier and must never be offered to users.

### 1c. (Optional) Run the gate against the installer

`npm run test:e2e:installer` checks the artifact shape (MZ header, `latest.yml`
present). CI's windows job runs it via the `installer-smoke` Playwright project
when `ERP_INSTALLER_PATH` points at the exe.

### 1d. Create the GitHub Release

The tag **must** be `v{version}`; electron-updater's GitHub provider derives
the version from the tag.

With the GitHub CLI:

```bash
gh release create v0.2.0 \
  "./release/CodeWorks-ERP-0.2.0-x64.exe" \
  "./release/CodeWorks-ERP-0.2.0-x64.exe.blockmap" \
  "./release/latest.yml" \
  --title "CodeWorks ERP 0.2.0" \
  --notes "See CHANGELOG / release notes here."
```

Web UI equivalent (use this when `gh` is not installed; it is not guaranteed to
be present on every operator machine):

1. Repo → **Releases → Draft a new release**.
2. **Choose a tag** → type `v0.2.0` → **Create new tag on publish** (or select
   the existing tag from step 1a's push).
3. Title: `CodeWorks ERP 0.2.0`.
4. Attach the files from `release/` by dragging them onto the "Attach binaries"
   box: `CodeWorks-ERP-0.2.0-x64.exe`, `CodeWorks-ERP-0.2.0-x64.exe.blockmap`, and
   **`latest.yml`**.
5. Publish.

> `latest.yml` is not optional. Without it on the release, electron-updater
> finds the release but no matching file and errors out. The exe alone is not a
> working auto-update.

After publishing, sanity-check the release page: the tag exists, the exe name
matches `CodeWorks-ERP-{version}-x64.exe` exactly (the updater matches
`latest.yml` against it), and no unsigned artifacts are attached.

### 1e. Smoke the staged cohort (0% first)

Before opening the floodgates, verify the pipeline on **one** machine running
with the env override that forces a check (see
[section 2](#2-verify-the-signed-update-on-a-test-machine)). Do NOT jump
straight to a fleet-wide percent.

## 2. Verify the signed update on a test machine

What you prove here, in order:

1. The feed points at your repo (baked `MAIN_VITE_UPDATE_OWNER` / `MAIN_VITE_UPDATE_REPO`).
2. Signature verification passes end-to-end (drift guard + OS Authenticode).
3. `checkForUpdates` runs and the renderer receives an `updater:status` push.

Setup on a **clean Windows test machine** (VM or spare box):

1. Install the **previous** release (the one currently live), e.g.
   `CodeWorks-ERP-0.1.0-x64.exe`. Run it once so the app finishes first-boot and
   writes its log.
2. Close the app. Launch it forcing the update check (the feed owner/repo are
   baked into the build; environment variables cannot change them):

```powershell
# PowerShell: set for the process, then start the app
$env:UPDATE_STAGED_PERCENT = "100"   # force the check on this machine
& "C:\Program Files\CodeWorks ERP\CodeWorks ERP.exe"
```

   The NSIS config is `oneClick: false` + `perMachine: true`
   (`electron-builder.yml`), so the default install lands under
   `C:\Program Files\CodeWorks ERP\` and the uninstaller lives in the same
   folder. If the test machine chose a custom directory at install time, point
   the command at that path instead.

3. Watch the log. The file transport writes under the app's `userData`
   directory; `src/main/log.ts` resolves
   `app.getPath('userData')/logs/main.log`. For a packaged NSIS install,
   `userData` is `%APPDATA%\{productName or name}`. On a stock install this is
   `%APPDATA%\erp-desktop\`. If the file is not there, search `%APPDATA%` for a
   `logs\main.log` folder:

```powershell
Get-Content "$env:APPDATA\erp-desktop\logs\main.log" -Wait
```

   Expected lines, in order:

```
updater: feed configured            { provider: 'github', owner: ..., repo: ... }
updater: signature verification wired
updater: checkForUpdates invoked    { stagedPercent: 100 }
updater: update-available           { info: { version: '0.2.0', ... } }
updater: update-downloaded          { info: ... }
```

   The updater logs `updater: checkForUpdates invoked` when the dice roll lets
   the check through (the plan's `update_check_invoked` marker is this log
   line, plus the boot summary `boot: updater initialized`). If instead you
   see:

```
staged_rollout_skipped              { stagedPercent: 100, ... }
```

   the percent env did not take (or is unset and defaulted wrong). Check the
   spelling of `UPDATE_STAGED_PERCENT`.

4. A prompt appears when the download completes (`autoInstallOnAppQuit` is
   `false`, so the app never installs on quit; the user confirms). The renderer
   is told via the `updater:status` push channel
   (`'available' | 'downloaded' | 'none' | 'progress' | 'error'`,
   `src/main/updater.ts`).

Negative check (equally important, run once): a smoke build made with
`ERP_ALLOW_UNCONFIGURED_BUILD=1` logs
`updater: disabled — no update feed was configured at build time` and boot is
unaffected. A build without `MAIN_VITE_WIN_PUBLISHER_NAME` logs
`updater: disabled — no Authenticode publisher name was baked into this build`.

## 3. Advance the staged rollout

The staging mechanism is **client-side sampling read at runtime**, not a
server-side percentage. `src/main/updater.ts` parses `UPDATE_STAGED_PERCENT`
(0-100, default **100**) and rolls a die on every launch:

```ts
const dice = Math.random() * 100
if (dice > stagedPercent) { /* log staged_rollout_skipped, skip checkForUpdates */ }
```

Semantics (asserted by `tests/updater-config.test.ts`):

- **100 (or unset)**: every launch checks. The default is "everyone gets it".
  The dangerous failure mode is silently disabling updates, so a missing or
  bogus value falls back to full rollout.
- **50**: roughly half of launches check and half skip, sampled **per launch,
  per machine**, not per machine. A machine can check one day and skip the
  next.
- **0**: "almost nobody". `Math.random() * 100` can return exactly `0`, and
  `0 > 0` is false, so a launch still occasionally checks. Not "literally
  never", by design (see the inline comment in `updater.ts`).

**Where the percent lives: it is an env var on each client at launch.** There
is no release-side dial in the repo. To stage a rollout you use the fleet's
default while pointing early-adopter machines at a higher value:

1. **Ship the release** (cut it per section 1). Fleet defaults to whatever
   `UPDATE_STAGED_PERCENT` their launcher sets. If the fleet launches with no
   var at all, the default is 100 and everyone gets the update immediately, so
   a staged rollout REQUIRES that the fleet launcher sets the var.
2. **Drive the progression by raising what the fleet runs with**:
   `UPDATE_STAGED_PERCENT=1` → `10` → `50` → `100` (the plan's documented
   ramp; T33's learnings). Operators distribute the new launcher value however
   the fleet is managed (Group Policy, startup script, installer default):
   - `1`: a 1-in-100 sample exercises the real update path.
   - `10`: a tenth of the fleet. Watch error logs and the
     `staged_rollout_skipped` / `checkForUpdates invoked` mix in `main.log`
     across machines.
   - `50`: half the fleet, several days.
   - `100`: full rollout, only after the earlier cohorts are clean.
3. **Early-adopter machines** (QA, the beta box from section 2) run with
   `UPDATE_STAGED_PERCENT=100` explicitly so they always get the newest build
   regardless of the fleet's current percent.

Because the sampling is per-launch, raising the fleet value does not "push" an
update; it widens the share of launches that will notice one. A machine that
already launched and skipped checks again on its next launch. There is no
server-side kill switch and no way to target one machine remotely; rollback is
the release-level action in section 4.

> Do NOT skip the ramp for small releases. A hotfix under 1.0.0 still goes
> `1 → 10 → 50 → 100`. See [Release cadence](#release-cadence).

## 4. Rollback

**Delete the GitHub Release.** electron-updater compares the latest available
release against the installed version on the next check. When the new release
is gone, the feed's newest version is the previous one, and a client that
already updated to the bad build simply sees no newer version. Clients that had
**not** yet updated never see the bad build at all.

```bash
gh release delete v0.2.0 --yes --cleanup-tag
```

Web UI equivalent: **Releases** → the release → **Delete** (confirm both the
release and the tag).

`--cleanup-tag` removes the `v0.2.0` tag too. If you delete only the release
and leave the tag, re-publishing the same version later is awkward, and a
stale tag for a deleted release can confuse tooling. Delete both when the
rollback is permanent. For a re-cut of the SAME version (rare), keep the tag
and re-upload to the existing release instead.

**What to tell customers who already installed the bad build:**

- The app does **not** auto-downgrade. `electron-updater` only moves forward.
  A client on the bad version stays on it until a fixed release is shipped.
- The fixed release (bumped version, e.g. `0.2.1`) rolls out through the same
  staged path; that is what heals the installed base.
- If the bad build is actively harmful (data-corrupting), tell affected users
  to stop launching it and restore from their nightly backup
  (`userData/backups`, todo 27) rather than waiting for the fix.
- Support can identify affected users: the app's `logs/main.log` shows
  `updater: update-downloaded`, and the installed version is listed under
  `%APPDATA%\erp-desktop\` (or the install-time `userData` folder).

**After deleting the release**, leave the staged rollout where it was (or back
it down one notch) so the fixed release does not blast the whole fleet at once.

## 5. Emergency: I shipped a bug

Severity triage first. Most bugs are NOT data-corrupting and should be handled
by cutting a fixed release, not by panicking users:

- **Data-corrupting / security / crash-on-boot:** roll back the release
  (section 4) immediately, then cut the fix. Users already on the bad build
  need proactive contact.
- **Cosmetic / functional-but-wrong:** do NOT delete the release. Cut a
  patched version (`0.2.0` → `0.2.1`) and re-run the staged ramp. Deleting the
  release to "fix" a minor bug forces every updated user to sit on the buggy
  build until the patch ships; deletion only helps users who have NOT updated
  yet, and the staged rollout already limited that population.

Emergency sequence (data-corrupting case):

1. `gh release delete vX.Y.Z --yes --cleanup-tag` (or web UI) stops the leak.
2. Tell affected users to stop launching the app (see section 4 messaging).
3. Fix on a branch, run the full gate (`typecheck` / `lint` / `test` /
   `build`), bump PATCH, cut the fixed release.
4. Re-run the ramp. Because the bad cohort already proved the pipeline,
   `1 → 10 → 50 → 100` can move faster, but do not skip the lower rungs. The
   discipline exists exactly for the emergency where you are sure it is fine.

Post-mortem items (do them, they are cheap):

- Grep the fleet's `main.log` reports for the bad-version `update-downloaded`
  lines to size the affected cohort.
- If the bug came from a config that drifted from the build (`publisherName`
  vs cert CN, feed owner/repo), the pre-release checklist is where the guard
  belongs. Add a bullet; do not rely on memory.

## Tauri preview build (optional)

The Tauri shell is a preview (`src-tauri/`), and its updater is a separate
`tauri-plugin-updater` path. It is **off unless the build supplies all three
values**; each is read with `option_env!`, so a build missing any of them
registers no updater and the app reports `disabled`:

- `TAURI_UPDATER_PUBKEY` — the minisign public key the downloaded update is
  verified against;
- `MAIN_VITE_UPDATE_OWNER` and `MAIN_VITE_UPDATE_REPO` — the GitHub release
  feed (`https://github.com/<owner>/<repo>/releases/latest/download/latest.json`).

`createUpdaterArtifacts` is **false** in `tauri.conf.json`; turn it on per
build only, with the signing key in the environment:

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = "<minisign private key>"
npm run tauri build -- --config '{"bundle":{"createUpdaterArtifacts":true}}'
```

The build emits the NSIS installer and its `.sig`. After uploading both to the
release, write the manifest the Tauri updater polls from
`releases/latest/download/latest.json`:

```bash
node scripts/tauri-latest-json.mjs 1.2.3 \
  https://github.com/<owner>/<repo>/releases/download/v1.2.3/CodeWorks.ERP_1.2.3_x64-setup.exe \
  CodeWorks.ERP_1.2.3_x64-setup.exe.sig latest.json
```

Upload `latest.json` next to the installer. The script trims the signature
file and stamps `pub_date` at the moment it runs.

## Release cadence

- **Staged rollout is mandatory for every release, including hotfixes under
  1.0.0.** "It's just a small fix" is exactly when a shortcut ships to 100% of
  the fleet. Every release goes `1 → 10 → 50 → 100` with a soak at each rung
  (minutes for a hotfix you are confident in, a day or more for anything that
  touches data).
- **The `v` prefix and the exact artifact name are load-bearing.** Tag
  `v0.2.0` ↔ `package.json` version `0.2.0` ↔ `latest.yml` version ↔
  `CodeWorks-ERP-0.2.0-x64.exe`. Mismatch any of them and the updater either
  finds nothing or rejects the signature check.
- **Releases are cut from `main`** after a green CI run on the pushed commit;
  never from a local uncommitted tree.
- The first signed release is the one that will hurt if the checklist is
  skipped: verify `Get-AuthenticodeSignature` output on the artifact BEFORE
  uploading, and confirm the CN matches BOTH `electron-builder.yml` and the
  `expectedPublisher` default in `src/main/updater.ts`.
