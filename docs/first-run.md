# First-run walkthrough

> Audience: the operator installing CodeWorks ERP on a fresh Windows machine.
> The screenshots show the Indonesian interface; the
> English UI is identical. Ringkasan Bahasa Indonesia ada di bagian bawah.

There are four steps between "double-click the installer" and "your first
invoice":

1. Install
2. Launch the app
3. Create the first admin user (no default password!)
4. Sign in and create your first customer, item, and invoice

---

## Step 1: Install

Run the installer and follow the wizard. CodeWorks ERP runs on Windows 10 and 11,
64-bit. There is no macOS or Linux version.

The app shows its screens with Microsoft Edge **WebView2**. Windows 11 includes it. If
it is missing, the installer downloads it, and that step needs internet.

The app installs per-machine. No admin account, database, or key is
created or asked for during install. The installer only copies files.

## Step 2: Launch

Start CodeWorks ERP from the Start menu. On the very first start the app:

1. creates the SQLite database at `%APPDATA%\com.codeworks.erp.desktop\erp.db`,
2. creates its tables,
3. seeds the currency dictionary (**IDR** and **USD**),
4. seeds the starter chart of accounts (41 accounts; they take English names
   when you pick a country other than Indonesia in Step 3),
5. makes a first backup, and plans one for every night at 03:00.

None of these steps create a user account. When the window opens you land on
the first-run setup screen. The next time you start the app, it opens the login
screen, or signs you in if you are the only user:

![Login screen](images/01-login-screen.png)

### Coming from version 0.1.0

Version 0.1.0 kept its data in `%APPDATA%\erp-desktop`. On the first start, when the new
app has no database yet, it copies that data into its own folder: every company,
attachments, exports, backups, the language and the saved mail password. Everyone signs in
with the same username and password as before.

- Close version 0.1.0 first, and use the same Windows account that ran it.
- The old folder is not changed. Keep it until you have checked your data.
- The copy happens once. What you enter in 0.1.0 afterwards does not come along.
- If the data cannot be moved, the app shows the reason and does not start. Nothing is
  lost: the old folder is still complete, and the next start tries again.

There is **no default password**. In particular, **`admin` / `admin` is not a
real account**. A new install has zero users until the
operator creates one (Step 3).

## Step 3: Set up in four short steps

On a fresh install the `users` table is empty, so the app opens a one-time
**first-run setup** instead of the sign-in form:

1. **Language.** The app starts in English; pick any of the nine languages.
2. **Your account.** Choose a username and a password (at least 8 characters).
   This is the administrator. It exists only on this computer, and there is
   **no default password** on a real install. The app then shows your
   **recovery code** once: write it down, away from this computer.
3. **Your business.** Enter its name, country, base currency, time zone and the
   month your financial year starts. This installs the taxes and labels of that
   country. The country and time zone start from this computer's own.
4. **Your modules.** Pick the kind of business you run and the modules that
   usually fit are ticked; change the list as you like. Only these show in the
   menu. Turn modules on or off later in **Settings > Modules**; nothing is
   deleted when a module is off.

The account step only works while there are zero users. If you close the app
before the end, it opens at the business step again next time.

Add **more users** on the Users page. To run more than one company, see
[`user-guide/multi-company.md`](user-guide/multi-company.md).

### Forgot the admin password later?

Click **Forgot your password?** on the sign-in page and enter the recovery
code. The app sets the new password, signs that account out everywhere and
shows a new code, because each code works once. There is no reset email: the
app has no server and works offline. Create or replace a code on
**Settings > Users**.

Without a code, only another administrator can reset the password, on the Users page.
So make sure every administrator has a code.

## Step 4: Sign in and create your first records

Sign in with the admin account you just created. You land on the dashboard:

![Dashboard](images/02-dashboard.png)

Then, in order:

1. **Create a customer.** Sidebar → **Penjualan & pelanggan → Pelanggan** (Sales & customers → Customers),
   click **Pelanggan Baru / New Customer**, fill in at least the code and
   name, save.

   ![Customer saved](images/04-customers-after-save.png)

2. **Create an item.** Sidebar → **Inventori / Inventory**, new item with a
   SKU, name, and unit of measure. Add starting stock if you have some
   (Terima Stok / Stock-in).

3. **Create an invoice.** Sidebar → **Penjualan / Sales** → new quote → new
   order → new invoice. Pick your customer, add the item, save. Posting the
   invoice writes the corresponding journal entry (AR debit / revenue credit)
   into the accounting ledger automatically.

You are now operational. From here:

- **Settings** (Pengaturan) controls locale, currency, which modules show, and
  FX rates.
- **Backup** (Pencadangan) runs a manual snapshot and shows the nightly
  rotation. Restore is atomic and happens on the next launch.
- **Audit Log** (Log Audit, admin-only) shows every mutation with who did it
  and when.

---

## Bahasa Indonesia: ringkasan

1. **Pasang** aplikasi dengan menjalankan file pemasang.
2. **Jalankan** aplikasi. Basis data dan bagan akun awal (41 akun)
   dibuat otomatis saat pertama kali dijalankan. Jika sebelumnya Anda memakai versi
   0.1.0, datanya disalin otomatis dan folder lamanya tidak diubah.
3. **Ikuti tiga langkah penyiapan** yang muncul otomatis saat belum ada
   pengguna: pilih bahasa, buat akun Anda, lalu isi nama usaha, negara, dan mata
   uang (lihat langkah 3 di atas).
   **Tidak ada kata sandi bawaan.**
4. **Masuk**, lalu buat pelanggan, barang, dan faktur pertama Anda dari menu
   samping (Pelanggan → Inventori → Penjualan).

---

## Troubleshooting pointers

| Symptom | Where to look |
| --- | --- |
| Forgot password | **Forgot your password?** on the sign-in page, see Step 3 above |
| "CodeWorks ERP could not start" | The message says why. Details are in `%APPDATA%\com.codeworks.erp.desktop\logs\main.log` |
| Backups / restore behaving oddly | Sidebar → **Backup** |

---

*The `admin` account in the screenshots belongs to a test run.*
