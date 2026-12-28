# Going global: region, tax, currencies, payroll and updates

> Audience: the administrator who sets up the company, and anyone who needs to
> know what changes outside Indonesia.
> Ringkasan Bahasa Indonesia ada di bagian bawah.

CodeWorks ERP starts as an Indonesian app and stays that way until an
administrator says otherwise. That default matters. An existing company
upgrades and sees the same currency, the same PPN codes and the same
document numbers. Nothing moves.

If your business sits outside Indonesia, the first-run setup now asks where you
operate. The answer installs that country's tax codes, turns on its currency,
sets the time zone and picks document labels that fit. You can change the same
settings later from **Settings > Region and tax**, until the first document is
posted.

## Region

A region is four values:

| Field | Example | What it controls |
| --- | --- | --- |
| Country | `GB` | Tax preset, tax labels and the language of the seeded chart of accounts |
| Base currency | `GBP` | Every amount in the ledger, reports and documents |
| Time zone | `Europe/London` | Dates on documents and timestamps in answers |
| Fiscal year start month | `4` | Month where accounting reports start a new year |

When no region is stored, the app uses Indonesia: `IDR`, `Asia/Jakarta` and
January. That is what every installation created before this feature sees, so
the upgrade path needs no action.

Applying a region runs as one transaction. It stores the region, switches on
the base currency, seeds the country's tax codes, renames the starter chart of
accounts to the country's labels, and writes one audit row. Nothing is
half-applied.

The region locks once any journal entry, invoice, bill, quote, order, purchase
order, credit note, debit note or payroll run exists. After that, **Region and
tax** shows the region read only. The reason is simple: posted numbers already
carry the old currency, tax breakdown and fiscal calendar. Reinterpreting them
later would corrupt the ledger.

A sales invoice defaults to `INV-[0-999]/[YYYY]`. Outside Indonesia a delivery
order uses `DO-` instead of `SJ-` and a goods receipt `GRN-` instead of `PB-`. A saved sequence pattern always wins, so
you can set any format you like under **Settings > Numbering**.

## Tax codes

Each country preset ships a small set of named codes. Indonesia keeps its PPN,
PPh 23 and PPh 4(2) codes. The other fifteen presets cover the usual local
taxes:

| Country | Tax | Codes |
| --- | --- | --- |
| Indonesia | PPN | PPN11 11%, PPN12 12%, PPN0 0%, PPH23 2%, PPH42 0% |
| Singapore | GST | GST9 9%, GST0 0% |
| Malaysia | SST | SST10 10%, SST5 5%, SVC8 8%, SVC6 6%, SST0 0% |
| Philippines | VAT | VAT12 12%, VAT0 0% |
| Thailand | VAT | VAT7 7%, VAT0 0% |
| Vietnam | VAT | VAT10 10%, VAT5 5%, VAT0 0% |
| Australia | GST | GST10 10%, GSTFREE 0% |
| New Zealand | GST | GST15 15%, GST0 0% |
| India | GST | GST5 5%, GST18 18%, GST40 40%, GST0 0% |
| United Kingdom | VAT | VAT20 20%, VAT5 5%, VAT0 0% |
| Ireland | VAT | VAT23 23%, VAT135 13.5%, VAT9 9%, VAT0 0% |
| Germany | USt | UST19 19%, UST7 7%, UST0 0% |
| France | TVA | TVA20 20%, TVA10 10%, TVA55 5.5%, TVA21 2.1%, TVA0 0% |
| Netherlands | BTW | BTW21 21%, BTW9 9%, BTW0 0% |
| United States | Sales tax | NOTAX 0% |
| Canada | GST/HST | GST5 5%, HST13 13%, HST14 14%, HST15 15%, ZERO 0% |

The table is a starting point, not a limit. Add a code, rename one, change its
rate from 0 to 100 with up to four decimal places, or switch a code off. Each
code names the output account and the input account it posts to, so VAT on a
sale and VAT on a purchase can land in different ledger accounts. The preset
uses 2200 for output tax and 1400 for input tax.

Two defaults are stored per company: the sales code and the purchase code. New
document lines start on those codes, and every line can pick another one.
Document forms also carry a **Prices include tax** switch. Turn it on when your
customers see tax-inclusive prices, and the server works out the tax portion
from the line totals.

The built-in presets do not cover compound taxes, India's split GST or US
state and local sales-tax tables. Create the codes you need by hand when your
obligations run past the preset.

## Currencies and exchange rates

The currency catalogue holds every active ISO 4217 code, 162 of them in this
build. A company turns on the ones it trades in. The base currency is always
on, and the app refuses to switch it off. Amounts always show the catalogue
symbol and the ISO decimal count, so `IDR` and `JPY` show no decimals while
`KWD` shows three.

A fresh company starts with `IDR` and `USD` switched on. To add another, open
**Settings > Region and tax**, find the currency and switch it on.

Rates are fetched only when someone asks. Open the FX rates tab and press
refresh: the app calls `api.frankfurter.dev` once with the base currency code.
It waits at most ten seconds, accepts a body under 1 MiB, and writes a row for
each active currency that the answer covers. The request carries nothing about
your company, your documents or your users. There is no timer and no check in
the background, so an offline machine never touches the network.

When the provider cannot answer, the app says why and writes nothing. You keep
the last good rates. Each stored rate records its date and the source
`frankfurter`, so you can see where a number came from.

## Payroll scheme

Indonesia keeps the payroll engine it had: BPJS, PPh 21 with TER, overtime at
the official rates, THR, kasbon, payslips and the bank transfer file. None of
those numbers move for an Indonesian company.

Any other country uses the generic engine. You build a scheme from pay items
and an income-tax table:

- An item has a code, a name, a kind (`earning`, `deduction` or `employer`), a
  calculation (`fixed` or `percent`), a rate or amount, an optional monthly cap
  and a pre-tax flag for deductions.
- A percent item applies to the wage or to gross pay. Earning items use the
  wage.
- Income tax is a table of up to 20 brackets. Each bracket has an upper limit
  and a rate, and only the last bracket may be open ended. Annualise turns a
  monthly wage into a yearly figure before the brackets apply.
- The scheme also sets work days per month, the overtime divisor, the weekday
  overtime multiplier and the rest-day multiplier.

A generic run adds salary, allowances, overtime and earning items, then
subtracts pre-tax deductions before income tax and the remaining deductions.
Employer items are cost on top, not money taken from the employee. Every line
is rounded to the base currency at each step, so a JPY run has no fractional
yen.

Validation runs before anything is stored. Codes must be unique, an earning
item cannot use gross as its base, brackets must ascend, and a percent item
needs a rate while a fixed item needs an amount. A broken scheme gets a clear
message and leaves the stored scheme untouched.

## Languages and number formats

The interface ships in nine languages:

| Language | Native name |
| --- | --- |
| Indonesian | Bahasa Indonesia |
| English | English |
| Spanish | Español |
| Portuguese (Brazil) | Português (Brasil) |
| French | Français |
| German | Deutsch |
| Chinese (Simplified) | 简体中文 |
| Japanese | 日本語 |
| Hindi | हिन्दी |

The app starts in English; the first setup step offers every language.
You can switch at any time from the top bar or from the settings.
Document templates can use the interface language or one fixed language, which
helps when your customers read a different language from your staff.

Number grouping and decimal separators follow the chosen number format, not
the currency. That means a company can keep `GBP` as its base currency and
still print `1.234,56` if that is how its readers expect to see it. Money still
comes from decimal strings, never from floating point, so the displayed digits
are the stored digits.

The Spanish, Portuguese, French and Chinese catalogs are a machine-translated
first pass. If a label reads badly, open an issue and say which screen it is
on.

## Updates

The update banner appears for administrators only. It asks the shell for the
update state when the app opens and every fifteen minutes after that. There
are six states: `disabled`, `idle`, `checking`, `downloading`, `ready` and
`error`.

When a download finishes, the banner shows the version and a restart button.
The installer runs when you press it and the app reopens on the new version.
Nothing installs behind your back.

A build with no update feed reports `disabled` and never contacts a server.
That covers development builds and the bridge used by the parity suite. A
signed release build is configured at compile time, and the update signature
is verified before anything is staged. The release steps, including the Tauri
update manifest, live in [`docs/release-runbook.md`](release-runbook.md).

The app sends no telemetry, so an update check is the only request the shell
makes on its own schedule. It goes to GitHub, which sees the request like any
download. The privacy page covers that in plain language.

## Bahasa Indonesia: ringkasan

Aplikasi tetap memakai pengaturan Indonesia sampai admin mengubahnya. Instalasi
lama tidak berubah: `IDR`, `Asia/Jakarta`, PPN, dan nomor dokumennya.

- **Wilayah:** pilih negara, mata uang dasar, zona waktu, dan awal tahun buku
  di **Pengaturan > Wilayah dan pajak**. Wilayah terkunci setelah ada jurnal,
  faktur, tagihan, pesanan, atau proses gaji.
- **Kode pajak:** setiap negara punya preset sendiri. Anda bisa menambah,
  mengubah tarif 0 sampai 100, mematikan kode, dan memilih kode default untuk
  penjualan dan pembelian. Setiap kode menentukan akun keluaran dan akun
  masukan.
- **Mata uang:** 162 mata uang ISO tersedia. Mata uang dasar selalu aktif.
  Kurs diambil hanya saat tombol perbarui ditekan, dari `api.frankfurter.dev`,
  dan permintaannya hanya membawa kode mata uang dasar.
- **Skema gaji:** di luar Indonesia, gaji dihitung dari item gaji dan tabel
  pajak penghasilan yang Anda susun. Indonesia tetap memakai mesin lama.
- **Bahasa:** sembilan bahasa antarmuka dan pilihan format angka. Template dokumen
  bisa mengikuti bahasa aplikasi atau memakai satu bahasa tetap.
- **Pembaruan:** banner hanya untuk admin, memeriksa saat aplikasi dibuka dan
  setiap 15 menit. Versi baru dipasang saat Anda menekan tombol mulai ulang.
