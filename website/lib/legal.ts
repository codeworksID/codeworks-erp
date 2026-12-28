import type { Lang } from './i18n'

export const LEGAL_DOCS = ['privacy'] as const
export type LegalDoc = (typeof LEGAL_DOCS)[number]

/**
 * The text of the legal pages, per language. A document with no text has no
 * page (404) and no footer link, so nothing half-written is ever published.
 *
 * Format: blank lines separate paragraphs, a block starting with "## " is a
 * heading, and a block whose lines all start with "- " is a list.
 *
 * What the site does today, which the privacy policy covers:
 * - It is static pages only: no forms, no accounts, no cookies of its own,
 *   no analytics.
 * - The download button links to the installer (DOWNLOAD_URL or the latest
 *   GitHub release), and the source links go to GitHub.
 * - The hosting server may keep ordinary request logs (IP address, page).
 */
export const LEGAL: Record<Lang, Partial<Record<LegalDoc, string>>> = {
  id: {
    privacy: `Terakhir diperbarui: 15 Desember 2026

CodeWorks ERP adalah perangkat lunak gratis dan open source buatan CodeWorks. Halaman ini menjelaskan apa yang dilakukan situs ini dan aplikasi desktop terhadap informasi tentang Anda. Singkatnya: sangat sedikit. Kami tidak membuat akun, tidak melacak Anda, dan aplikasi menyimpan data usaha Anda di komputer Anda sendiri.

## Situs ini

- Situs ini hanya berisi halaman statis. Tidak ada formulir, login, ataupun keranjang belanja.
- Situs ini tidak memasang cookie dan tidak menjalankan analitik, iklan, atau skrip pelacak.
- Huruf dan gambar dimuat dari situs ini sendiri, bukan dari pihak ketiga.
- Seperti server web pada umumnya, server tempat situs ini berjalan dapat menyimpan log permintaan untuk waktu singkat: alamat IP, halaman yang dibuka, waktu, dan jenis browser. Log ini hanya kami pakai agar situs tetap berjalan dan aman, dan tidak kami gabungkan dengan data lain.

## Tautan ke situs lain

Tombol unduh dan tautan kode sumber mengarah ke GitHub, tempat installer dan kode diterbitkan. Jika Anda menghubungi kami lewat email atau WhatsApp, pesan Anda melewati layanan tersebut. Masing-masing punya kebijakan privasi sendiri yang berlaku saat Anda memakainya.

## Aplikasi desktop

- Semua yang Anda masukkan (pelanggan, pemasok, stok, faktur, penggajian, akun pengguna, dan lainnya) disimpan dalam file database di komputer Anda sendiri. Kami tidak pernah menerimanya.
- Aplikasi tidak mengirim telemetri: tidak ada laporan pemakaian, error, atau crash ke kami.
- Tidak ada akun CodeWorks dan tidak ada pemeriksaan lisensi, jadi aplikasi tidak perlu menghubungi kami untuk bekerja.
- Kata sandi pengguna aplikasi hanya disimpan sebagai hash bergaram di komputer Anda.

## Saat aplikasi terhubung ke internet

- Kurs mata uang: hanya saat Anda menekan tombol perbarui, aplikasi meminta kurs terbaru ke api.frankfurter.dev. Permintaan itu hanya membawa kode mata uang dasar, bukan data usaha, akun, atau pelanggan Anda. Tanpa menekan tombol itu, aplikasi tidak menghubungi Frankfurter.
- Cek pembaruan: aplikasi yang terpasang dapat menanyakan ke GitHub apakah ada versi baru, lalu mengunduhnya. GitHub melihat permintaan itu (termasuk alamat IP Anda), sama seperti unduhan lainnya.
- Salinan cadangan di luar PC: jika Anda mengaktifkannya, aplikasi menulis salinan cadangan terenkripsi ke folder pilihan Anda, misalnya folder yang disinkronkan Google Drive, OneDrive, atau Dropbox. Salinan dikunci dengan kata sandi pemulihan yang hanya Anda ketahui. Sinkronisasi folder itu dilakukan layanan sinkronisasi Anda, dengan ketentuannya sendiri.
- Paket dukungan: admin dapat membuat file diagnostik berisi log terbaru dan catatan audit. Kata sandi, rahasia, alamat email, nomor telepon, dan NPWP/NIK disamarkan di log tersebut. File itu tetap di komputer Anda dan baru sampai ke kami jika Anda memilih mengirimkannya.

## Data Anda, kendali Anda

Karena data usaha Anda tersimpan di komputer Anda, Anda yang menentukan siapa yang boleh melihatnya, berapa lama disimpan, dan kapan dihapus. Jika Anda mengirim email, pesan WhatsApp, atau paket dukungan kepada kami, kami hanya memakainya untuk menjawab Anda, dan Anda dapat meminta kami menghapusnya kapan saja.

## Perubahan

Jika kebijakan ini berubah, kami akan memperbarui halaman ini dan tanggal di atas. Riwayat setiap perubahan terbuka untuk umum di kode sumber proyek di GitHub.

## Kontak

Ada pertanyaan soal privasi? Gunakan tautan kontak di bagian bawah halaman ini, atau buka issue di GitHub.`,
  },
  en: {
    privacy: `Last updated: 15 December 2026

CodeWorks ERP is free, open-source software made by CodeWorks. This page explains what this website and the desktop app do with information about you. The short version: very little. We don't run accounts, we don't track you, and the app keeps your business data on your own computer.

## This website

- The site is a set of static pages. It has no forms, no sign-in and no shopping cart.
- It sets no cookies and runs no analytics, advertising or tracking scripts.
- Fonts and images are served from this site, not from third parties.
- Like any web server, the server that hosts this site may keep short-lived request logs: your IP address, the page you asked for, the time and your browser type. We use these only to keep the site running and safe, and we don't combine them with anything else.

## Links to other sites

The download button and the source-code links go to GitHub, where the installer and the code are published. If you contact us by email or WhatsApp, that message goes through those services. Each of them has its own privacy policy, which applies when you use them.

## The desktop app

- Everything you enter (customers, suppliers, stock, invoices, payroll, user accounts and so on) is stored in a database file on your own computer. We never receive it.
- The app has no telemetry: it does not report usage, errors or crashes to us.
- There is no CodeWorks account and no licence check, so the app never needs to contact us to work.
- Passwords for the app's users are stored only as salted hashes on your computer.

## When the app goes online

- Exchange rates: only when you press the refresh button does the app ask api.frankfurter.dev for the latest rates. The request carries just the base currency code, never your business data, accounts or customers. If you never refresh, the app never contacts Frankfurter.
- Update check: the installed app may ask GitHub whether a newer version exists and download it. GitHub sees the request (including your IP address), as with any download.
- Off-site backup copies: if you turn this on, the app writes an encrypted copy of your backup to a folder you choose, such as one synced by Google Drive, OneDrive or Dropbox. The copy is locked with a recovery password only you know. Syncing that folder is done by your sync service, under its own terms.
- Support bundle: an admin can create a diagnostics file with recent logs and audit entries. Passwords, secrets, email addresses, phone numbers and tax IDs are masked in those logs. The file stays on your computer; it reaches us only if you choose to send it.

## Your data, your control

Because your business data lives on your computer, you decide who can see it, how long to keep it and when to delete it. If you send us an email, a WhatsApp message or a support bundle, we use it only to answer you, and you can ask us to delete it at any time.

## Changes

If this policy changes, we will update this page and the date at the top. The history of every change is public in the project's source code on GitHub.

## Contact

Questions about privacy? Use the contact links at the bottom of this page, or open an issue on GitHub.`,
  },
}

export function isLegalDoc(v: string): v is LegalDoc {
  return (LEGAL_DOCS as readonly string[]).includes(v)
}

export function legalText(lang: Lang, doc: LegalDoc): string | null {
  return LEGAL[lang][doc]?.trim() || null
}

export function availableLegalDocs(lang: Lang): LegalDoc[] {
  return LEGAL_DOCS.filter((doc) => legalText(lang, doc) !== null)
}
