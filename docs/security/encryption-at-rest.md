# Encryption at rest

The database of CodeWorks ERP is a plain SQLite file. The app has no mode that encrypts it.
Anyone who can read the file can read your customers, prices, stock and invoices. This page
says what is protected, what is not, and what to do about it.

## What to do

**Turn on Windows device encryption or BitLocker** on the PC that runs the app. It encrypts
the whole disk, including the database, attachments, exports and backups. If the PC is
stolen or its disk is taken out, the files cannot be read without the Windows sign-in or
the recovery key.

Also:

- Lock the screen when you walk away. Disk encryption does not help on a PC that is
  unlocked.
- Give each person their own Windows account if they share the PC.
- Look after your backups. The nightly zips in the `backups` folder are not encrypted, so
  a copy on a USB stick is readable by whoever finds it.

## What the app encrypts

| Data | Protection |
| --- | --- |
| Off-site backup copies (`.erpbak`) | Encrypted with your recovery password. Without it nobody can open them, and we cannot recover it |
| Mail password, password pepper and the key for off-site copies | Locked with Windows DPAPI for the Windows account that runs the app |
| Passwords of the app's users | Stored only as argon2id hashes |
| Database, attachments, exports and nightly backups | Not encrypted by the app |

## Coming from an encrypted 0.1.0

Version 0.1.0 had an optional encrypted mode (SQLCipher) for people who built the app
themselves. Version 0.2.0 does not have it and cannot open such a database. When it finds
one, it shows a message and does not start. The old folder, `%APPDATA%\erp-desktop`, is not
changed. If you still have the unencrypted copy the conversion made (`erp.db.plain`), it
holds the data from before the conversion only.
