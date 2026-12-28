# First-run walkthrough

> Audience: the operator installing CodeWorks ERP on a fresh Windows machine.
> The screenshots show the Indonesian interface (the default locale); the
> English UI is identical. Ringkasan Bahasa Indonesia ada di bagian bawah.

There are four steps between "double-click the installer" and "your first
invoice":

1. Install
2. Launch and watch the first-boot seed
3. Create the first admin user (no default password!)
4. Sign in and create your first customer, item, and invoice

---

## Step 1: Install

Run `CodeWorks-ERP-0.1.0-x64.exe` (the NSIS installer) and follow the wizard.
V1 is **Windows-first**: macOS and Linux builds exist only as CI smoke targets
and produce no installer.

The app installs per-machine. No admin account, database, or key is
created or asked for during install. The installer only copies files.

## Step 2: Launch

Start CodeWorks ERP from the Start menu. On the very first boot the main process:

1. creates the SQLite database at `%APPDATA%/erp-desktop/erp.db`,
2. applies the Drizzle migrations,
3. seeds the currency dictionary (**IDR** and **USD**),
4. seeds the starter chart of accounts (41 accounts; they take English names
   when you pick a country other than Indonesia in Step 3),
5. arms the nightly 03:00 backup rotation.

None of these steps create a user account. When the window opens you land on
the first-run setup screen. The next time you start the app, it opens the login
screen, or signs you in if you are the only user:

![Login screen](images/01-login-screen.png)

There is **no default password**. In particular, **`admin` / `admin` is not a
real account**: it exists only inside automated end-to-end tests that run the
app in an isolated test data directory. A real install has zero users until the
operator creates one (Step 3).

## Step 3: Set up in four short steps

On a fresh install the `users` table is empty, so the app opens a one-time
**first-run setup** instead of the sign-in form:

1. **Language.** The app starts in English; pick any of the nine languages.
2. **Your account.** Choose a username and a password (at least 8 characters).
   This is the administrator. It exists only on this computer, and there is
   **no default password** on a real install.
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

There is no self-service flow by design (V1 avoids wiring an email channel).
The admin runs the reset script, which prints a single-use temporary password
to hand to the user out-of-band:

```powershell
$env:ERP_DB_PATH = "$env:APPDATA\erp-desktop\erp.db"
npx tsx scripts/admin-reset-password.ts admin
```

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

1. **Pasang** berkas `CodeWorks-ERP-0.1.0-x64.exe`.
2. **Jalankan** aplikasi. Basis data dan bagan akun awal (41 akun)
   dibuat otomatis saat pertama kali dijalankan.
3. **Ikuti tiga langkah penyiapan** yang muncul otomatis saat belum ada
   pengguna: pilih bahasa, buat akun Anda, lalu isi nama usaha, negara, dan mata
   uang (lihat langkah 3 di atas).
   **Tidak ada kata sandi bawaan.** Akun `admin/admin` hanya ada di pengujian
   otomatis, bukan di instalasi sungguhan.
4. **Masuk**, lalu buat pelanggan, barang, dan faktur pertama Anda dari menu
   samping (Pelanggan → Inventori → Penjualan).

---

## Troubleshooting pointers

| Symptom | Where to look |
| --- | --- |
| Forgot password | Step 3 above (`scripts/admin-reset-password.ts`) |
| "Database is locked" / another instance running | SQLite allows one writer. Close other CodeWorks ERP windows |
| Backups / restore behaving oddly | Sidebar → **Backup**, or the release runbook in `docs/` |

---

*Screenshots from the Wave-5 end-to-end smoke run; the seeded admin shown in
them (`admin`) is created only inside the test's isolated data directory.*
