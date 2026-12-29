# Release runbook

How to make and publish a release for Windows, and [for the Mac](#mac). Releases are unsigned and have no automatic
updates yet; see [signing.md](signing.md) for both.

## 1. Before building

- [ ] The version in `package.json` is the new one. The app, the installer and the file name
      all read it from there. Use `npm version 0.2.0 --no-git-tag-version`, which also updates
      `package-lock.json`.
- [ ] `CHANGELOG.md` has an entry for it.
- [ ] `LICENSE.txt` is in the main folder. The installer shows it.
- [ ] CI is green, or these all pass on your PC:

```powershell
npm run typecheck
npm run lint
npm test
npm run test:parity
npm run rust:test
```

## 2. Build

```powershell
npm run dist
```

This builds the app and its installer and writes `release\CodeWorks-ERP-<version>-x64.exe`.
The first build takes ten minutes or more. It needs internet once, for NSIS and the WebView2
setup file.

`npm run build` makes only the program, without an installer.

## 3. Test on a spare PC

Never skip the upgrade test. Use a PC or virtual machine without real data. A machine that has
already run the new app does not import again, because it already has a database.

**New install**

- [ ] The installer shows the licence, installs, and the app starts.

**Uninstall keeps the data**

- [ ] The first uninstall page has no checkbox. It says that the data stays and names the
      folder.
- [ ] After uninstalling, `%APPDATA%\com.codeworks.erp.desktop` still has `erp.db`,
      `companies` and `backups`.
- [ ] Install again: the app opens with the same companies and password, and does not import
      0.1.0 again.

**Upgrade by hand over 0.2.0 or later**

- [ ] With the previous Tauri version installed, run the new setup. After the licence it goes
      to the folder page. It never shows "Already Installed" and never offers to uninstall.
- [ ] The app opens with its data. Windows' list of apps shows it once, with the new version.
- [ ] Run the same setup again: it also goes straight through.
- [ ] Run an older Tauri setup: it refuses before the first page. Uninstall the app and try
      again: it still refuses.

**Setup while the app is open**

- [ ] Leave a new invoice unsaved and run the setup. Setup asks to close the app. After **OK**
      the app comes to the front with its question about unsaved changes.
- [ ] Choose to stay. After about 30 seconds setup says the app is still open. The invoice is
      still there. **Cancel** stops setup and the installed version still works.
- [ ] Again, but save and close the app when asked: setup goes on by itself.
- [ ] Uninstall with the app open: the same questions.
- [ ] Leave the app open in a second Windows account: setup asks to close it there and does
      not end it.
- [ ] Run the setup with `/S` while an invoice is unsaved: the app shows its question. Without
      an answer, setup ends with a non-zero exit code after about 30 seconds.

**Upgrade from 0.1.0**

- [ ] Install 0.1.0, create a company and an invoice, and leave the app **open**.
- [ ] Run the new installer. It asks to close the app, then removes 0.1.0 by itself.
- [ ] Windows' list of apps shows CodeWorks ERP once, with the new version.
- [ ] The new app opens with the company, the invoice and the same password.
- [ ] `%APPDATA%\erp-desktop` is still there. It is the safety copy.
- [ ] `C:\Program Files\CodeWorks ERP setup` is gone.
- [ ] With 0.1.0 installed outside Program Files, setup stops and asks to remove it in Windows
      Settings first. After that it installs, and the data is imported.

**Failed import**

- [ ] Before the first start of the new app, move `%APPDATA%\erp-desktop\erp.db` aside and put
      a text file with that name in its place. The app says what is wrong and closes. It does
      not start with an empty company.
- [ ] Put the real file back and start again: the data is imported.

**Windows 10 without WebView2**

- [ ] With internet, the installer adds WebView2 and the app starts.
- [ ] Without internet, it stops with a message and 0.1.0 still works.

## 4. Publish

The tag is `v` plus the version. Keep the file name as it is: the README and the website link
to it.

```powershell
gh release create v0.2.0 ".\release\CodeWorks-ERP-0.2.0-x64.exe" `
  --repo <owner>/<repo> --title "CodeWorks ERP 0.2.0" --notes-file notes.md
```

Then download the file from the release page and check that it installs.

## Mac

Build on a Mac, from the same commit as the Windows installer. You need Xcode, and Rust for
both kinds of Mac:

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm ci
npm run dist
```

This writes `release/CodeWorks-ERP-<version>-mac.dmg`, one file for Apple silicon and Intel,
for macOS 13.3 or later. Finder arranges the window of the disk image, so macOS may ask to
allow that; with `CI=true` it is skipped. Sign and notarize it before giving it to customers,
see [signing.md](signing.md#sign-and-notarize-the-mac-app).

Test it on another Mac, with the file downloaded from the internet, and once on an Intel Mac:

- [ ] It opens without a warning about the developer.
- [ ] Set up a company, close the app and open it again: the password still works.
- [ ] Print an invoice: it opens in Preview, with the right paper size.
- [ ] Email settings save the password.
- [ ] With an unsaved invoice, Cmd+Q and Quit in the Dock ask first.
- [ ] Install the new version over the old one: the data is there, and macOS does not ask for
      the keychain.
- [ ] Restore a backup made on Windows.

Add it to the release:

```bash
gh release upload v<version> release/CodeWorks-ERP-<version>-mac.dmg --repo <owner>/<repo>
```

With the first Mac release, also change the places that say Windows only: `README.md`,
`docs/first-run.md`, the guides in `docs/onboarding/`, and `website/lib/dict/`.

The Mac app keeps its data in `~/Library/Application Support/com.codeworks.erp.desktop`.
Deleting the app keeps it. It does not import from 0.1.0, which was for Windows only, and it
cannot show which barcode scanner is connected. Scanning itself works like typing.

## 5. If a release is bad

1. Remove it, so nobody else downloads it: `gh release delete v0.2.0 --yes --cleanup-tag`.
   The version before it becomes the latest again.
2. Fix the problem and release a higher version. Never reuse a version number.
3. Do not tell people to install an older version over a newer one. The newer app may have
   changed the database, and the older one cannot read that.

Someone who upgraded from 0.1.0 still has their old data in `%APPDATA%\erp-desktop`, as it was
on the day of the upgrade. Work done after that is only in the new app.

## What the installer does to version 0.1.0

0.1.0 was made with Electron and has its own uninstaller in the same folder,
`C:\Program Files\CodeWorks ERP`. The new installer (`src-tauri/installer/hooks.nsh`):

1. Installs WebView2 first if it is missing. If that fails, it stops and 0.1.0 is untouched.
2. Finds 0.1.0 by its registry key and asks to close it if it is open. **Cancel** stops the
   installer with 0.1.0 still in place.
3. Runs a copy of the old uninstaller silently and waits. It is told to keep the data. If a
   file is locked, the old uninstaller puts everything back. The copy is run from Program
   Files, where only administrators can write. For the same reason a 0.1.0 outside Program
   Files is not removed: setup asks the person to do it.
4. If that fails three times, it shows what to do, with **Retry** and **Cancel**. After
   **Cancel** nothing new is installed.
5. Installs the new app. It copies the data from `%APPDATA%\erp-desktop` on its first start.

## Later upgrades and uninstalling

`hooks.nsh` changes four things in Tauri's installer. It replaces macros of Tauri's template,
so read `installer.nsi` and run the tests above after every Tauri update.

- **Data is never deleted.** Tauri's checkbox for that is gone. Uninstalling leaves these, for
  every Windows user, and they can be deleted by hand:
  - `%APPDATA%\com.codeworks.erp.desktop`: the companies, attachments, backups and logs.
  - `%LOCALAPPDATA%\com.codeworks.erp.desktop`: the browser profile. It has caches and screen
    settings, no books. The app makes a new one when it is missing.
- **Upgrades go over the old files.** There is no page that offers to uninstall first.
- **Older versions are refused.** The last installed version is kept in the registry, in
  `HKLM\Software\CodeWorks\CodeWorks ERP`, value `LastVersion`. It stays after uninstalling.
  Delete the value to go back on a test PC.
- **The app is asked to close, never ended by force.** Setup waits 30 seconds, then asks again.

For scripts, `/S` runs the installer silently. It asks the app to close, without a question of
its own, and ends with a non-zero exit code if it could not finish. That includes an app that
stayed open.
