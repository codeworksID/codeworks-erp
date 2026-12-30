# Code signing

The Windows installer is **unsigned** for now. Windows shows "Windows protected your PC" when
someone opens it; they choose **More info**, then **Run anyway**. This page says how to turn
signing on later. Nothing here is needed for a normal build.

No certificate, password or key is ever committed. `.gitignore` blocks `*.pfx`, `*.p12` and
`keys/`.

For the Mac app, see [Sign and notarize the Mac app](#sign-and-notarize-the-mac-app).

There are two separate signatures. They do not replace each other:

| Signature | What it does | State |
| --- | --- | --- |
| Authenticode certificate | Windows shows the publisher and stops warning | Off |
| Updater key (minisign) | The app accepts an update only if we made it | Off |

## Sign with a certificate

Tauri signs the program, the uninstaller and the installer when it is given a way to sign.
Pass that way at build time in a small config file outside the repository, so an ordinary
build stays unsigned.

With a certificate in the Windows certificate store (a USB token such as Certum shows up
there too), save this as `C:\certs\sign.json`:

```json
{
  "bundle": {
    "windows": {
      "certificateThumbprint": "<SHA-1 thumbprint of the certificate>",
      "digestAlgorithm": "sha256",
      "timestampUrl": "http://timestamp.digicert.com"
    }
  }
}
```

With a cloud signing service, use its command line tool instead. Tauri replaces `%1` with
each file to sign:

```json
{
  "bundle": {
    "windows": {
      "signCommand": { "cmd": "<signing tool>", "args": ["<options>", "%1"] }
    }
  }
}
```

Then build:

```powershell
npm run dist -- --config C:\certs\sign.json
```

Check the result before uploading it:

```powershell
Get-AuthenticodeSignature .\release\CodeWorks-ERP-0.2.0-x64.exe
```

`Status` must be `Valid`, and the name in `SignerCertificate.Subject` must be ours.

A service that signs a finished file, such as SignPath, signs only the installer unless it is
also given the program inside it. Sort that out when choosing the service.

## Sign and notarize the Mac app

Without an Apple certificate, `npm run dist` on a Mac signs the app "ad hoc". That is fine for
testing, not for customers:

- macOS refuses to open the download. The person has to go to System Settings > Privacy &
  Security and choose **Open Anyway**.
- The key that locks the password file is in the macOS keychain, and the keychain knows an
  app by its signature. An ad hoc signature is different in every build, so after every
  update macOS asks for the Mac password. If the person refuses, the app does not start.

What you need, once:

1. Membership of the [Apple Developer Program](https://developer.apple.com/programs/). As a
   company, enroll as an organization, so that macOS shows the company's name.
2. A **Developer ID Application** certificate, in the keychain of the Mac that builds. Only
   the Account Holder can make one: Xcode > Settings > Accounts > Manage Certificates.
   Back it up with its private key.
3. An app-specific password for notarization, from <https://account.apple.com>.

Then build. Tauri signs, sends the app to Apple and attaches Apple's answer:

```bash
export APPLE_SIGNING_IDENTITY="Developer ID Application: <name> (<team id>)"
export APPLE_ID="<Apple account email>"
export APPLE_PASSWORD="<app-specific password>"
export APPLE_TEAM_ID="<team id>"
npm run dist
```

`security find-identity -v -p codesigning` shows the exact name of the identity. Check the
result, with the disk image open:

```bash
spctl -a -vv "/Volumes/CodeWorks ERP/CodeWorks ERP.app"
```

It must say `accepted` and `source=Notarized Developer ID`.

## The updater

The updater is **off**. `src-tauri/src/main.rs` turns it on only when all three of these are
set while the app is being compiled:

| Variable | Value |
| --- | --- |
| `TAURI_UPDATER_PUBKEY` | The public half of the updater key |
| `MAIN_VITE_UPDATE_OWNER` | GitHub owner of the releases |
| `MAIN_VITE_UPDATE_REPO` | GitHub repository of the releases |

With any of them missing, the build still works and the app never looks for updates.

To turn it on later:

1. Make a key pair with `npx tauri signer generate`. Keep the private key and its password in
   a password manager. If it is lost, installed copies can never be updated again and
   everyone has to download the next version by hand.
2. Set the three variables above, and `TAURI_SIGNING_PRIVATE_KEY` and
   `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` for the build.
3. Build with the update signature switched on. Save
   `{ "bundle": { "createUpdaterArtifacts": true } }` as `C:\certs\updater.json`, then:

   ```powershell
   npm run dist -- --config C:\certs\updater.json
   ```

   This also writes `release\CodeWorks-ERP-<version>-x64.exe.sig`.
4. Write the file the app asks for, and upload it with the installer:

   ```powershell
   node scripts/tauri-latest-json.mjs 0.3.0 `
     https://github.com/<owner>/<repo>/releases/download/v0.3.0/CodeWorks-ERP-0.3.0-x64.exe `
     release\CodeWorks-ERP-0.3.0-x64.exe.sig release\latest.json
   ```

   For a release with a Mac version, add the address of `CodeWorks-ERP-<version>-mac.app.tar.gz`
   and its `.sig` file at the end. `npm run dist` on the Mac makes both when it gets the same
   variables and config. Upload the archive as well as the disk image.

Only versions built with the updater on can update themselves. Copies of 0.2.0 built without
it need one more manual download.
