# Panduan memulai CodeWorks ERP

[English](en.md) · **Bahasa Indonesia** · [Español](es.md) · [Português (Brasil)](pt.md) · [Français](fr.md) · [Deutsch](de.md) · [简体中文](zh.md) · [日本語](ja.md) · [हिन्दी](hi.md)

Panduan ini menemani pengguna baru dari pemasangan aplikasi sampai penjualan pertama, lalu menjelaskan semua fitur halaman demi halaman. Anda tidak perlu paham akuntansi. Baca berurutan sampai **Hari pertama Anda**, lalu gunakan sisanya sebagai rujukan.

Contohnya memakai Kopi Senja, distributor kopi di Indonesia. Usaha ini membeli 20 bungkus biji kopi dan menjual 5. Anda bisa ikut memakai angka ini atau angka Anda sendiri.

**Yang Anda perlukan:** PC Windows dan file pemasang. Aplikasi menyimpan semua datanya di PC itu dan bisa dipakai tanpa internet.

> [!WARNING]
> Kalau mengikuti contoh ini, pakai perusahaan latihan, bukan perusahaan Anda yang sebenarnya. Setelah diposting, faktur tetap tersimpan dalam catatan, dan negara serta mata uang tidak bisa diubah lagi.

## Pasang aplikasi dan siapkan perusahaan Anda

Jalankan file pemasang, lalu ikuti langkah-langkahnya. Setelah itu, buka CodeWorks ERP dari menu Start. Saat pertama kali dibuka, aplikasi menanyakan empat hal:

1. **Bahasa.** Pilih salah satu dari sembilan bahasa, lalu klik **Lanjut**. Panduan ini memakai Bahasa Indonesia.
2. **Akun Anda.** Tentukan nama pengguna dan kata sandi minimal 8 karakter, lalu klik **Buat akun**. Ini adalah akun administrator.
3. **Usaha Anda.** Ketik `Kopi Senja` sebagai nama usaha. Pilih negara Indonesia dan mata uang IDR, lalu klik **Lanjut**.
4. **Modul Anda.** Klik **Dagang atau distribusi**. Aplikasi mencentang modul yang cocok untuk jenis usaha itu. Klik **Mulai pakai CodeWorks ERP**.

Jendela berjudul **Pembukuan Anda sudah siap** akan muncul. Klik **Nanti saja** untuk mengikuti panduan ini, atau ikuti dulu tur satu menitnya.

> [!WARNING]
> Setelah itu, aplikasi menampilkan **kode pemulihan** Anda, satu kali saja. Catat dan simpan terpisah dari komputer ini: kode ini dipakai untuk membuat kata sandi baru jika Anda lupa. Tidak ada email untuk mengatur ulang, karena akun Anda hanya ada di PC Anda.

## Kenali tampilannya

Anda mulai di **Dasbor**, yang menampilkan penjualan, laba, dan piutang pelanggan. Menu di sebelah kiri dikelompokkan menurut jenis pekerjaan:

| Kelompok menu | Halaman | Gunanya |
| --- | --- | --- |
| Penjualan & pelanggan | Kasir Ritel (POS), Penjualan, Pelanggan, CRM | Menjual, membuat faktur, dan melihat siapa yang masih berhutang |
| Pembelian & stok | Pembelian, Pemasok, Inventori | Mencatat pembelian dan memeriksa stok |
| Operasional | Manufaktur, Proyek, Konstruksi | Memproduksi barang dan mengerjakan proyek pelanggan |
| Keuangan | Akuntansi, Rekonsiliasi bank, Aset tetap, Laporan | Melihat laba, kas, dan pajak |
| Karyawan | Absensi, Cuti, Klaim biaya, Penggajian | Mencatat waktu kerja dan membayar karyawan |
| Sistem | Pengaturan, Profil Perusahaan, Pencadangan, Log Audit, Sampah | Mengurus aplikasi dan data Anda |

Yang tampil hanya modul yang Anda pilih saat penyiapan. Administrator bisa menyalakan modul lainnya di **Pengaturan > Modul**. Mematikan modul tidak menghapus data apa pun.

Dua tombol ini menghemat banyak klik:

- **Ctrl+K** mencari apa saja. Ketik `Faktur Baru` atau nama pelanggan, lalu tekan Enter.
- **F1** membuka bantuan untuk halaman yang sedang Anda buka.

Daftar **Langkah awal** di Dasbor mencentang setiap langkah penyiapan yang sudah selesai. Klik Atur dasbor di Dasbor untuk menambah, memindahkan, atau menghapus panelnya.

## Bagaimana semua bagian terhubung

Setiap hal cukup Anda masukkan sekali. Saat Anda memposting tagihan atau faktur, stok, pembukuan, dan laporan ikut diperbarui.

```mermaid
flowchart TD
  suppliers["Pemasok"] --> purchasing["<b>Pembelian</b><br>pesanan, tagihan, retur"]
  manufacturing["Manufaktur"] --> inventory["<b>Inventori</b><br>stok di setiap gudang"]
  crm["CRM, proyek, kasir"] --> sales["<b>Penjualan</b><br>pesanan, faktur, retur"]
  purchasing -- "masuk" --> inventory
  inventory -- "keluar" --> sales
  purchasing -- "hutang Anda" --> accounting["<b>Akuntansi</b><br>tercatat otomatis setiap kali dokumen diposting"]
  inventory -- "nilai stok dan HPP" --> accounting
  sales -- "pendapatan Anda" --> accounting
  people["<b>Penggajian, klaim biaya</b><br>gaji, klaim"] --> accounting
  accounting --> reports["<b>Dasbor dan Laporan</b><br>laba, kas, piutang, pajak"]
```

## Hari pertama Anda

Beli 20 bungkus kopi, jual 5, dan lihat laba kotor sebesar Rp 250.000. Kolom isian yang tidak disebut di sini boleh dibiarkan apa adanya.

### Tambahkan barang, pelanggan, dan pemasok

1. Buka **Inventori**, lalu klik **Barang Baru**. Isi nama `Arabica Beans 1 kg`, satuan `bungkus`, stok minimum `5`, harga beli `100000`, dan harga jual `150000`. Klik **Simpan**.
2. Buka **Pelanggan**, lalu klik **Pelanggan Baru**. Isi nama `Warung Melati` dan termin pembayaran `30` hari. Klik **Simpan**.
3. Buka **Pemasok**, lalu klik **Pemasok Baru**. Isi nama `Gayo Roasters` dan termin pembayaran `14` hari. Klik **Simpan**.

### Beli stok

1. Buka **Pembelian**, pilih tab **Tagihan**, lalu klik **Tagihan Baru**.
2. Pilih pemasok Gayo Roasters dan barang Arabica Beans, lalu isi jumlah `20`. Harga beli dan PPN 11% terisi sendiri.
3. Pastikan totalnya Rp 2.220.000, lalu klik **Simpan**. Tagihan ini sekarang masih draf.
4. Klik **Posting**, lalu **Posting** sekali lagi untuk konfirmasi. Sekarang 20 bungkus itu sudah masuk stok.

> [!NOTE]
> Draf tidak mengubah apa pun. Posting memperbarui stok dan pembukuan Anda. Setelah itu dokumen tidak bisa diubah lagi, hanya bisa dibatalkan atau dikoreksi.

### Jual dan terima pembayaran

1. Buka **Penjualan**, pilih tab **Faktur**, lalu klik **Faktur Baru**.
2. Pilih pelanggan Warung Melati dan barang Arabica Beans, lalu isi jumlah `5`.
3. Pastikan totalnya Rp 832.500, lalu klik **Simpan**.
4. Klik **Posting** dan konfirmasi. Gunakan **Cetak / PDF** untuk memberi salinan kepada pelanggan.
5. Saat uangnya masuk, klik **Terima Pembayaran**, pilih Bank atau Kas, lalu klik **Simpan penerimaan**. Status faktur sekarang **Lunas**.

Untuk membayar pemasok, buka tagihannya, klik **Bayar Tagihan**, lalu **Simpan pembayaran**.

### Periksa hasilnya

Buka **Laporan**. Laba Rugi menampilkan:

|  | Jumlah | Asal angkanya |
| --- | --: | --- |
| Pendapatan Bersih | Rp 750.000 | 5 bungkus × Rp 150.000, belum termasuk PPN |
| Harga Pokok Penjualan | Rp 500.000 | 5 bungkus × Rp 100.000 |
| Laba Kotor | Rp 250.000 | Pendapatan dikurangi harga pokok |

**Inventori** menampilkan sisa 15 bungkus senilai Rp 1.500.000. PPN yang Anda pungut bukan pendapatan, jadi tidak dihitung sebagai laba.

## Penjualan dan pelanggan

### Penjualan

Semua dokumen penjualan ada di sini, satu tab untuk tiap jenis. Stok hanya berkurang saat faktur diposting atau surat jalan dikirim.

| Tab | Gunanya |
| --- | --- |
| Penawaran | Penawaran harga. Setelah pelanggan setuju, jadikan pesanan atau faktur tanpa mengetik ulang |
| Pesanan | Barang yang sudah disepakati untuk dibeli pelanggan. Konfirmasi dulu, lalu kirim barangnya dan buat fakturnya |
| Surat Jalan | Barang yang keluar dari gudang Anda. Satu pesanan bisa dikirim dalam beberapa kali pengiriman |
| Faktur | Yang harus dibayar pelanggan. Catat pembayarannya di sini, penuh atau sebagian |
| Nota Kredit | Retur dan koreksi harga untuk faktur yang sudah diposting |
| Faktur Berulang | Draf yang dibuat otomatis setiap minggu atau bulan, untuk retainer atau langganan |
| Daftar Harga | Harga khusus untuk kelompok pelanggan seperti grosir, dengan harga lebih murah untuk jumlah lebih banyak |
| Komisi | Komisi tiap tenaga penjual, dihitung dari penjualan sebelum PPN dikurangi retur |
| Umur Piutang | Siapa yang masih berhutang kepada Anda, dikelompokkan menurut lama keterlambatannya |

Ada yang salah di faktur yang sudah diposting? Gunakan **Batalkan** untuk membatalkan seluruhnya, atau **Nota Kredit** untuk mengoreksi sebagian.

### Pelanggan

Daftar pelanggan menampilkan kontak, termin pembayaran, sisa tagihan, dan bagian yang sudah lewat jatuh tempo. Klik pelanggan untuk melihat semua dokumennya, mencatat satu pembayaran untuk beberapa faktur lewat **Terima Pembayaran**, atau mencetak rekening koran piutang dari **Kartu Piutang**.

Untuk memasukkan daftar yang sudah ada, klik **Template**, isi file Excel-nya, lalu klik **Impor**. Anda akan melihat pratinjau sebelum ada yang disimpan.

### CRM

CRM mengikuti calon penjualan dari kontak pertama sampai penawaran.

1. Tambahkan orang atau perusahaannya di **Prospek**.
2. Klik **Peluang baru** pada prospek itu, lalu isi perkiraan nilainya.
3. Di tab **Papan peluang**, gunakan **Pindahkan** setiap kali peluang itu maju ke tahap berikutnya.
4. Pilih **Menang**. Aplikasi membuat data pelanggan dan draf penawarannya.

Gunakan **Aktivitas** untuk telepon, rapat, dan tugas. Pengingatnya muncul di lonceng di bagian atas. Staf hanya melihat prospek dan peluang miliknya sendiri, sedangkan administrator melihat semuanya.

### Kasir Ritel (POS)

Ini kasir cepat untuk toko. Setiap penjualan adalah faktur lunas, jadi stok dan pembukuan diperbarui otomatis.

1. Klik **Buka shift**, lalu isi uang tunai yang sudah ada di laci.
2. Pindai barcode, atau ketik sebagian nama barang.
3. Tekan **F9** untuk menerima pembayaran tunai, kartu, transfer, atau QRIS.
4. Di akhir hari, klik **Tutup shift**, lalu isi uang tunai yang Anda hitung. Kalau ada selisih, selisihnya dicatat.

## Pembelian dan stok

### Pembelian

Halaman ini mencakup seluruh proses pembelian, dari permintaan staf sampai tagihan pemasok. Usaha kecil sering kali hanya perlu **Tagihan**.

| Tab | Gunanya |
| --- | --- |
| Permintaan | Staf meminta sesuatu dibeli, lalu administrator menyetujuinya |
| Pesanan Pembelian | Pesanan Anda ke pemasok. Belum mengubah stok maupun hutang Anda |
| Penerimaan Barang | Barang yang datang sebelum tagihannya. Stok bertambah sekarang, tagihannya dibuat belakangan |
| Tagihan | Yang harus Anda bayar ke pemasok. Kalau barangnya belum dicatat diterima, memposting tagihan juga memasukkannya ke stok |
| Biaya landed | Ongkos angkut, bea masuk, dan biaya lain, dibagi ke barang yang bersangkutan |
| Nota Debit (Retur) | Barang yang dikembalikan ke pemasok. Hutang Anda berkurang |
| Umur Hutang | Hutang Anda, dikelompokkan menurut lama keterlambatannya |

### Pemasok

Daftar ini cara kerjanya sama dengan Pelanggan, tetapi untuk usaha tempat Anda membeli. Isi termin pembayaran dengan teliti, karena termin itu menentukan jatuh tempo setiap tagihan. Buka pemasok, lalu klik **Bayar Tagihan** untuk membayar beberapa tagihan sekaligus.

### Inventori

Inventori menampilkan barang apa saja yang Anda simpan, berapa jumlahnya, dan berapa nilainya. Aplikasi menghitung nilai stok dengan harga beli rata-rata.

| Tab | Gunanya |
| --- | --- |
| Barang | Produk dan jasa Anda, lengkap dengan harga dan stok minimum |
| Lot | Batch dan nomor seri, dengan tanggal kedaluwarsa dan riwayat ke mana saja barangnya pergi |
| Pemesanan Ulang | Menyarankan apa yang perlu dibeli saat stok menipis, dan membuat draf pesanan pembelian |
| Stok Opname & Penyesuaian | Mencocokkan stok di rak dengan stok di aplikasi, lalu mengoreksi selisihnya |
| Transfer Gudang | Memindahkan barang antar gudang Anda |
| Gudang | Tempat Anda menyimpan stok |

Untuk melacak barang per batch atau nomor seri, atur **Pelacakan** saat membuat barangnya. Penjualan akan mengambil batch yang paling cepat kedaluwarsa lebih dulu.

### Manufaktur

Gunakan ini kalau Anda membuat barang dari barang lain.

1. Di **Daftar kebutuhan bahan**, isi komponen untuk satu barang jadi, ditambah biaya tenaga kerja dan biaya tidak langsung.
2. Di **Perintah kerja**, pilih apa yang akan dibuat dan berapa jumlahnya.
3. Selesaikan perintah kerjanya. Komponen keluar dari stok, dan barang jadi masuk dengan biaya sebenarnya.

**Rencana produksi** membandingkan pesanan dengan stok dan membuat draf perintah kerja untuk kekurangannya.

## Keuangan

### Akuntansi

Faktur, tagihan, dan pembayaran mencatat jurnalnya sendiri, jadi sehari-hari Anda hampir tidak perlu membuka halaman ini.

| Tab | Gunanya |
| --- | --- |
| Bagan Akun | Daftar akun, seperti kas, penjualan, dan sewa, beserta saldonya |
| Jurnal Umum | Semua catatan pembukuan. Tambahkan secara manual hanya untuk saldo awal dan koreksi |
| Neraca Saldo & Buku Besar | Semua saldo per tanggal tertentu, atau semua transaksi di satu akun |
| Kas & bank | Kas dan rekening bank Anda |
| Anggaran | Rencana setahun untuk tiap akun, dibandingkan dengan angka sebenarnya setiap bulan |

**Tutup periode** mengunci semua catatan sampai tanggal tertentu, supaya bulan yang sudah selesai tidak berubah tanpa sengaja. Administrator bisa membukanya kembali.

### Rekonsiliasi bank

Halaman ini mencocokkan mutasi rekening bank dengan pembukuan Anda. Unduh mutasi dalam format CSV dari internet banking, klik **Impor mutasi**, lalu klik **Cocokkan otomatis**. Cocokkan baris yang tersisa secara manual. Untuk biaya bank yang belum ada di pembukuan, gunakan **Catat dari mutasi**.

### Aset tetap

Daftarkan peralatan, kendaraan, dan bangunan yang Anda pakai bertahun-tahun. Setiap bulan, klik **Jalankan penyusutan** untuk mencatat berapa bagian dari harganya yang sudah terpakai. Menjalankannya dua kali tidak masalah, karena bulan yang sudah dicatat dilewati.

### Laporan

Semua laporan bisa dicetak, disimpan sebagai PDF, atau diekspor ke CSV.

| Pertanyaan Anda | Laporan |
| --- | --- |
| Apakah saya untung? | Laba Rugi |
| Apa saja harta dan hutang saya? | Neraca |
| Ke mana perginya uang kas? | Arus Kas |
| Apa saja yang terjadi di satu akun? | Buku Besar |
| Siapa pembeli terbesar, dan apa yang paling laku? | Penjualan per Pelanggan, Penjualan per Barang, Penjualan per Periode |
| Di pemasok mana belanja saya paling besar? | Pembelian per Pemasok |
| Siapa yang telat membayar, dan kepada siapa saya berhutang? | Umur Piutang, Umur Hutang |
| Berapa nilai stok saya? | Ringkasan Stok |
| Berapa PPN yang harus saya laporkan? | PPN, dengan ekspor e-Faktur untuk Indonesia |

## Proyek dan konstruksi

Kedua halaman ini menampilkan laba dari setiap pekerjaan pelanggan. Setiap penagihan menghasilkan draf faktur, yang Anda periksa dan posting di Penjualan.

|  | Proyek | Konstruksi |
| --- | --- | --- |
| Cocok untuk | IT, konsultan, dan agensi | Pekerjaan bangunan |
| Cara menagih | Harga tetap, jam kerja, atau retainer bulanan | Uang muka, lalu termin sebagai persentase dari nilai kontrak |
| Yang dicatat | Tarif tim, timesheet, tugas, dan milestone | Anggaran dibanding biaya sebenarnya, addendum, dan material yang dibawa ke lokasi |
| Fitur khusus | Jam kerja bisa ditandai tidak ditagih | Menahan retensi sampai serah terima |

Tautkan tagihan pemasok ke proyeknya supaya ikut dihitung sebagai biaya.

## Karyawan

Tambahkan dulu karyawan Anda di **Penggajian > Karyawan**. Supaya seseorang bisa absen, mengajukan cuti, atau mengklaim biaya, tautkan akun penggunanya ke data karyawannya di **Absensi > Karyawan**.

### Absensi

Staf mengklik **Absen masuk** dan **Absen pulang**, atau administrator mengimpor file CSV dari mesin sidik jari atau mesin pengenal wajah. **Laporan bulanan** menjumlahkan hari dan jam kerja setiap karyawan.

### Cuti

Staf mengklik **Ajukan cuti**, lalu memilih jenis dan tanggalnya. Administrator menyetujui pengajuan, mengatur jenis cuti, dan menentukan jatah hari setiap orang. Cuti tanpa gaji yang sudah disetujui bisa dipotong dari gaji. Pilihan ini mati sampai Anda menyalakannya di tab **Penggajian** pada halaman Cuti.

### Klaim biaya

Staf mengklaim kembali uang yang mereka keluarkan untuk perusahaan, dengan melampirkan foto struknya. Administrator menyetujui klaim itu, lalu membayarnya di **Perlu dibayar**. Sebelum klaim pertama, tambahkan minimal satu jenis biaya di **Kategori**.

### Penggajian

Aturan pajak dan jaminan sosial di Penggajian adalah aturan Indonesia: PPh 21, BPJS, dan THR.

1. Pilih bulannya, lalu klik **Siapkan penggajian**. Setiap karyawan aktif mendapat satu baris.
2. Ubah baris yang perlu untuk lembur, bonus, atau hari tidak dibayar.
3. Pilih rekening bank, lalu klik **Bayar dan catat**.
4. Cetak slip gaji dan unduh file transfer bank.

## Mengelola aplikasi

Hanya administrator yang melihat halaman-halaman ini. Sebelum membuat faktur sungguhan yang pertama, lengkapi profil perusahaan, periksa nomor dokumen, dan siapkan salinan cadangan.

### Profil Perusahaan dan Pengaturan

**Profil Perusahaan** berisi nama, alamat, NPWP, dan logo yang tampil di dokumen Anda. Selebihnya berupa tab di **Pengaturan**:

| Tab | Gunanya |
| --- | --- |
| Pelokalan | Bahasa aplikasi |
| Desain Dokumen | Tampilan faktur dan pesanan: logo, warna, rekening bank, tanda tangan, dan syarat |
| Penomoran Dokumen | Susunan nomor faktur dan pesanan, misalnya INV-001/2026 |
| Kurs Mata Uang | Nilai tukar, kalau Anda membeli atau menjual dalam mata uang asing |
| Wilayah dan pajak | Negara, mata uang, dan tarif pajak. Wilayah tidak bisa diubah setelah dokumen pertama Anda |
| E-invoicing | Data Anda untuk file e-invoice Peppol. Aplikasi membuat filenya, tetapi tidak mengirimkannya |
| Email | Server email Anda sendiri, supaya dokumen bisa dikirim lewat email dari aplikasi |
| Modul | Menyalakan atau mematikan bagian aplikasi |
| Perusahaan | Menjalankan beberapa perusahaan dalam satu aplikasi, masing-masing dengan pembukuannya sendiri |

### Pengguna

Buka **Pengaturan**, klik **Pengguna**, lalu **Pengguna Baru**. Beri setiap orang akunnya sendiri, supaya Anda bisa melihat siapa melakukan apa.

| Peran | Yang bisa dilakukan |
| --- | --- |
| Pengguna | Pekerjaan harian, seperti penjualan, pembelian, dan stok |
| Administrator | Semuanya, termasuk pengguna, pengaturan, cadangan, dan persetujuan |

Kalau ada yang berhenti bekerja, nonaktifkan akunnya. Riwayatnya tetap tersimpan.

### Pencadangan

Aplikasi mencadangkan datanya sendiri setiap malam dan menyimpan 7 salinan terbaru. Klik **Cadangkan Sekarang** sebelum perubahan besar, misalnya sebelum impor.

Salinan itu ada di PC yang sama, jadi tidak menolong kalau PC-nya rusak atau dicuri. Di bagian **Salin otomatis ke Google Drive / OneDrive**, klik **Atur** untuk menyimpan salinan terenkripsi di tempat lain.

> [!WARNING]
> Catat kata sandi pemulihan untuk salinan terenkripsi itu. Anda memerlukannya untuk memulihkan data di PC baru. Pemulihan menimpa semua yang dimasukkan sejak cadangan itu dibuat.

### Log Audit dan Sampah

**Log Audit** menunjukkan siapa yang membuat, mengubah, atau menghapus sesuatu, dan kapan. Tidak ada yang bisa mengubahnya. Di **Sampah**, administrator bisa mengembalikan barang, pelanggan, pemasok, dan draf yang sudah dihapus.

## Masalah yang sering muncul

Tekan **F1** dulu: bantuannya menjelaskan halaman yang sedang Anda buka dan bisa menunjukkan isinya.

| Masalah | Yang perlu dilakukan |
| --- | --- |
| Windows menampilkan peringatan tentang file pemasang | File pemasang belum ditandatangani secara digital. Lanjutkan hanya kalau Anda mendapat filenya dari CodeWorks |
| Halaman di panduan ini tidak ada di menu Anda | Minta administrator menyalakannya di **Pengaturan > Modul**. Penggajian dan halaman di kelompok Sistem hanya untuk administrator |
| Stok tidak berubah setelah pembelian atau penjualan | Dokumennya masih draf. Buka dokumen itu, lalu klik **Posting** |
| Faktur atau tagihan tidak bisa diubah | Dokumennya sudah diposting. Batalkan, atau gunakan nota kredit atau retur |
| Faktur tidak bisa dibatalkan | Batalkan dulu pembayaran dan nota kreditnya |
| Tidak bisa menyimpan atau memposting dengan tanggal lama | Bulan itu sudah ditutup. Administrator bisa membukanya kembali di **Akuntansi** |
| Pengguna lupa kata sandinya | Administrator mengatur ulang kata sandinya di halaman **Pengguna** |
| Satu-satunya administrator lupa kata sandinya | Klik **Lupa kata sandi?** di halaman masuk lalu masukkan kode pemulihan. Tanpa kode, hanya administrator lain yang bisa mengatur ulang kata sandinya. Pastikan di halaman **Pengguna** bahwa Anda sudah punya kode |
