<div align="center">

<img src="resources/icon.png" alt="" width="88" height="88">

# CodeWorks ERP

**Free, open-source business software for Windows.**<br>
Sales, purchasing, stock and bookkeeping in one app, with all your data on your own PC.

<a href="../../releases/latest"><img src="docs/images/download-button.svg" alt="Download for Windows" width="280" height="56"></a>

Windows 10 or 11, 64-bit · Free · No account needed

[How to install](#install) · [User guide](docs/onboarding/en.md) · [Bahasa Indonesia](#bahasa-indonesia)

<img src="website/public/screens/en/dashboard.webp" alt="The dashboard: revenue, profit, receivables, payables and cash, with a chart of revenue and expenses" width="100%">

</div>

CodeWorks ERP is for small and medium businesses that want proper books without a
subscription. You enter each sale and purchase once, and stock, bookkeeping and reports
follow from it. It works without internet, needs no account or licence key, and includes
every module.

## What it does

| Area | What you get |
| --- | --- |
| **Sales** | Quotations, orders, delivery notes, invoices, credit notes, recurring invoices, price lists and commission |
| **Cashier** | A till for shops, with barcode scanning, shifts and receipts |
| **CRM** | Leads, a deal pipeline, and calls, meetings and tasks that remind you |
| **Purchasing** | Requests, purchase orders, goods receipts, bills, returns and landed costs |
| **Stock** | Several warehouses, batches, serial numbers, expiry dates, stock counts and reorder suggestions |
| **Manufacturing** | Bills of materials, work orders and a production plan |
| **Projects** | Client projects with timesheets, and construction jobs with progress bills and retention |
| **Finance** | Double-entry books, bank reconciliation, budgets, fixed assets and financial reports |
| **People** | Payroll for Indonesia, attendance, leave, expense claims and cash advances |
| **Tax and e-invoicing** | Tax presets for 16 countries, e-Faktur for Indonesia, and Peppol, Singapore, and Australia and New Zealand e-invoice files |

You can run several companies in one install, give each person a role, and turn off the
modules you don't use. The app speaks Indonesian, English, Spanish, Portuguese, French,
German, Simplified Chinese, Japanese and Hindi.

<table>
  <tr>
    <td width="50%"><img src="website/public/screens/en/sales.webp" alt="The Sales page with a list of invoices and their status"></td>
    <td width="50%"><img src="website/public/screens/en/reports.webp" alt="The Profit and Loss report for this year"></td>
  </tr>
  <tr>
    <td align="center">Every sales document in one place</td>
    <td align="center">Reports that come straight from your books</td>
  </tr>
</table>

## Install

You need one file. There is nothing else to download, and no need to copy the source code.

1. Open the [download page](../../releases/latest) and click the file that ends in `.exe`.
2. Run it. Windows may say "Windows protected your PC", because the installer is not signed
   yet. If you downloaded it from this page, click **More info**, then **Run anyway**.
3. Open CodeWorks ERP from the Start menu, pick your language, and enter your business.
4. Follow [Your first day](docs/onboarding/en.md#your-first-day): buy some stock, sell it,
   get paid and see the profit.

The app needs Microsoft Edge WebView2. Windows 11 includes it, and the installer downloads
it if it is missing. Coming from 0.1.0? The new version copies your data on its first
start; see [Install and first run](docs/first-run.md#coming-from-version-010).

The user guide explains every page, in nine languages:
[English](docs/onboarding/en.md) ·
[Bahasa Indonesia](docs/onboarding/id.md) ·
[Español](docs/onboarding/es.md) ·
[Português (Brasil)](docs/onboarding/pt.md) ·
[Français](docs/onboarding/fr.md) ·
[Deutsch](docs/onboarding/de.md) ·
[简体中文](docs/onboarding/zh.md) ·
[日本語](docs/onboarding/ja.md) ·
[हिन्दी](docs/onboarding/hi.md)

## Your data

Everything is stored in a database file on your PC. There is no server and no cloud. The
app backs itself up every night and can keep an encrypted copy in a folder you choose, such
as Google Drive or OneDrive. The database on your PC is not encrypted. To protect it,
turn on Windows device encryption or BitLocker; see
[encryption at rest](docs/security/encryption-at-rest.md) and the
[security overview](docs/security/overview.md).

One PC holds the data. There is no shared server and no sync between PCs.

## More

<details>
<summary><b>Detailed guides</b></summary>

- [Install and first run](docs/first-run.md)
- [Country, taxes, currencies and languages](docs/global-setup.md)
- [Batches, serial numbers, landed costs and reordering](docs/user-guide/stock-tracking.md)
- [Manufacturing](docs/user-guide/manufacturing.md)
- [E-invoicing and email](docs/user-guide/e-invoicing.md)
- [CRM and attendance](docs/user-guide/crm-attendance.md)
- [Leave, expense claims and cash advances](docs/user-guide/leave-expenses.md)
- [Several companies in one install](docs/user-guide/multi-company.md)

</details>

<details>
<summary><b>For developers</b></summary>

The app is built with Tauri 2: a React interface, a backend in Rust and a local SQLite
database. The Rust core handles 418 of the 418 channel calls the interface can make.

- [Contributing: setup, commands and stack](CONTRIBUTING.md)
- [Architecture](docs/architecture.md) and [adding a module](docs/migrations/add-module.md)
- [Changelog](CHANGELOG.md)
- [Code signing](docs/signing.md) and [release runbook](docs/release-runbook.md)

</details>

## Bahasa Indonesia

CodeWorks ERP adalah aplikasi bisnis gratis dan open source untuk usaha kecil dan menengah,
dijalankan di Windows. Penjualan, pembelian, stok, dan pembukuan ada dalam satu aplikasi.
Semua data tersimpan di PC Anda sendiri, tanpa server, tanpa cloud, dan tanpa kunci lisensi.

[Unduh aplikasinya](../../releases/latest), jalankan file `.exe`, lalu buka
[panduan memulai](docs/onboarding/id.md), yang menjelaskan pemasangan, penjualan
pertama Anda, dan semua fitur.

## License

[MIT](LICENSE.txt). Copyright (c) 2026 CodeWorks.
