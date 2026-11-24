# Design Document: Ubah Kelas Jabatan Massal (Satu OPD / Seluruh OPD)

**Tanggal**: 24 November 2026  
**Status**: Disetujui (24 November 2026)  
**Target Route**: `/dashboard/kelas-jabatan`  
**Backend**: `sianjab-db-server/server.js` (homeserver) dan `gas/Code.gs` (fallback)  
**Sistem Target**: Sianjab ABK EM-JE (Admin Dashboard)

---

## 1. Latar Belakang & Tujuan

Kelas jabatan (`kelasJabatan`) tersimpan **per record jabatan**, bukan pada master Referensi Jabatan. Akibatnya satu nama jabatan yang sama, misalnya **"Dokter Spesialis Ahli Madya"**, dapat memiliki record berbeda di banyak OPD dengan kelas yang berbeda-beda. Nilai yang seharusnya (contoh: kelas 12) sering kali hanya benar di sebagian OPD, sementara sisanya masih memakai kelas lama.

Saat ini koreksi hanya bisa dilakukan satu per satu melalui modal edit di halaman Struktur Organisasi. Untuk data lintas OPD, cara itu lambat dan rawan terlewat.

Fitur **Ubah Kelas Jabatan Massal** memberi Administrator satu halaman khusus untuk:

1. Melihat seluruh jabatan beserta kelas dan OPD/unit-nya dalam satu tabel.
2. Memfilter data berdasarkan **satu OPD/unit** atau **seluruh OPD**.
3. Mencari nama jabatan, lalu **memilih banyak baris**.
4. Mengubah kelas seluruh baris terpilih menjadi **satu kelas tujuan** dalam satu aksi.
5. Melihat pratinjau dampak sebelum perubahan diterapkan.

### Contoh alur utama

Admin mencari `Dokter Spesialis Ahli Madya`, memilih **Semua OPD**, klik **Pilih semua hasil filter**, mengisi kelas tujuan `12`, menekan **Ubah Kelas**, memeriksa pratinjau (jumlah record, sebaran kelas, daftar OPD), lalu **Terapkan**. Seluruh record tersebut langsung berkelas 12.

---

## 2. Keputusan yang Sudah Disepakati

| Topik | Keputusan |
|---|---|
| Bentuk fitur | **Halaman tersendiri** (opsi B), bukan modal di Peta Jabatan |
| Cara memilih | **Memilih dari daftar/tabel** yang bisa dicari, bukan mengetik nama atau mencentang di bagan |
| Lingkup perubahan | **Satu OPD/unit** atau **Seluruh OPD** |
| Kelas tujuan | Satu nilai kelas untuk seluruh baris terpilih dalam satu aksi |
| Akses | Halaman admin (`/dashboard` sudah dijaga admin-only) |
| Pratinjau | Wajib, berupa modal konfirmasi sebelum menerapkan |
| Batas aksi | Hingga **10.000 ID** per aksi (data saat ini ±6.059 jabatan), satu panggilan tanpa chunking |

---

## 3. Goals, Non-Goals, Anti-Goals

### Goals

- Halaman `/dashboard/kelas-jabatan` yang menampilkan seluruh jabatan dengan kolom Nama, Jenis, OPD/Unit, dan Kelas.
- Filter OPD/unit (satu unit termasuk seluruh turunannya, atau semua OPD) + pencarian nama/kode jabatan.
- Multi-select per baris, "pilih semua hasil filter", dan bilah aksi massal.
- Ubah kelas 1–17 secara massal melalui satu endpoint batch.
- Pratinjau jumlah record, sebaran kelas lama, jumlah OPD induk & unit, serta daftar OPD terdampak.
- Perubahan tercermin konsisten di UI setelah aksi (cache client & server tidak basi), termasuk saat tahun aktif berganti.
- Perilaku setara di homeserver dan GAS.

### Non-Goals

- Tidak mengubah master Referensi Jabatan.
- Tidak menyentuh uraian Anjab, ABK, struktur/hierarki, atau field lain selain `kelasJabatan` dan `updatedAt`.
- Tidak ada fitur undo otomatis (mengandalkan backup database yang sudah ada).
- Tidak ada halaman operator pada iterasi ini. Endpoint tetap dibuat sadar-RBAC agar halaman operator bisa menyusul.
- Tidak ada pengubahan kelas berbeda-beda per baris dalam satu aksi (satu kelas target per aksi).
- Tidak ada chunking otomatis; jika suatu saat data melebihi 10.000, pengguna diminta memfilter per OPD.

### Anti-Goals

- Gagal jika ada record lain yang ikut berubah tanpa sengaja.
- Gagal jika operator dapat mengubah jabatan OPD lain.
- Gagal jika setelah aksi UI masih menampilkan kelas lama dari cache.
- Gagal jika terjadi penulisan sebagian (partial write) saat ada ID tidak valid.
- Gagal jika aksi massal mengenai tahun data yang berbeda dari yang terlihat di layar.

---

## 4. Pendekatan yang Dipertimbangkan

| Opsi | Deskripsi | Trade-off | Status |
|---|---|---|---|
| **A** | Panel modal di Peta Jabatan | Dekat dengan konteks bagan, tetapi daftar panjang sesak di modal dan sulit menampung filter | Ditolak |
| **B** | **Halaman khusus "Kelola Kelas Jabatan"** | Ruang lega untuk tabel, filter, pencarian, dan seleksi massal; menambah satu menu | **Dipilih** |
| **C** | Aksi "Perbaiki" di halaman Investigasi | Cepat untuk disparitas, tetapi tidak bebas memilih kelas dan bukan di Peta Jabatan | Ditolak (bisa menyusul memakai endpoint yang sama) |

---

## 5. Arsitektur Backend

### 5.1 Kontrak API

**Action**: `updateKelasJabatanBatch`  
**Entity**: `jabatan`  
**Method**: POST (mengikuti pola `apiCall` yang ada)

**Request body**:

```json
{
  "ids": ["jab_1", "jab_2", "jab_3"],
  "kelasJabatan": 12
}
```

**Response sukses**:

```json
{
  "success": true,
  "count": 3,
  "kelasJabatan": 12,
  "updatedIds": ["jab_1", "jab_2", "jab_3"]
}
```

**Validasi (fail-closed, sebelum menulis apa pun)**:

1. `ids` harus array tidak kosong, maksimal **10.000** item, setiap item string tidak kosong.
2. ID duplikat ditolak dengan pesan jelas.
3. `kelasJabatan` harus bilangan bulat **1–17**.
4. Semua ID harus ada pada data tahun aktif. Jika ada yang tidak ditemukan, seluruh permintaan ditolak.
5. Untuk operator: setiap record harus lolos pemeriksaan akses unit. Record tanpa `unitKerjaId` ditolak untuk non-admin (fail-closed). Satu saja gagal → seluruh permintaan ditolak.

**Pesan error yang disarankan**:

- `"Daftar jabatan yang dipilih kosong."`
- `"Maksimal 10.000 jabatan per perubahan."`
- `"Kelas jabatan harus bilangan bulat 1–17."`
- `"Jabatan dengan ID ... tidak ditemukan."`
- `"Forbidden"` (dari helper akses yang sudah ada).

### 5.2 Homeserver (`sianjab-db-server/server.js`)

Tambahkan `case 'updateKelasJabatanBatch'` pada blok `switch (action)` di dekat `updateUrutanBatch`.

Alur:

1. Ambil `ids` dan `kelasJabatan` dari `body`.
2. Validasi sesuai 5.1.
3. **Pass 1 — verifikasi**: untuk setiap ID, baca `${year}/jabatan/${id}`. Jika tidak ada → lempar error. Jika `currentUser.role !== 'admin'` → `assertUnitAccess(currentUser, rec.unitKerjaId, year)`; jika `rec.unitKerjaId` kosong → tolak.
4. **Pass 2 — tulis**: untuk setiap ID:
   - `updated = { ...rec, kelasJabatan, updatedAt: now }`
   - `setDbNode(`${year}/jabatan/${id}`, updated)`
   - Tidak perlu `indexAddJabatan` karena secondary index hanya memetakan `unitKerjaId → id`; kelas tidak memengaruhi index.
5. **Outbox**: panggil `markDirtyPath(`${year}/jabatan`)` **sekali** setelah loop. `markDirtyPath` otomatis memangkas path anak yang sudah tercatat, sehingga outbox menyimpan satu path induk dan flush RTDB mengirim satu PATCH tabel `jabatan` (bukan ribuan PATCH/file write per record).
6. `scheduleSaveDb()` sekali di akhir.
7. Kembalikan response sukses.

Catatan: karena Pass 1 memvalidasi semua ID lebih dulu, kegagalan validasi tidak meninggalkan penulisan sebagian. Satu PATCH tabel pada flush berikutnya juga jauh lebih ringan daripada ribuan path terpisah.

### 5.3 GAS (`gas/Code.gs`)

Tambahkan pada `switch (action)`:

```javascript
case 'updateKelasJabatanBatch':
  result = updateKelasJabatanBatch_(currentUser, data);
  break;
```

Fungsi `updateKelasJabatanBatch_(currentUser, payload)`:

1. Ambil `LockService.getScriptLock()` (pola `updateUrutanBatch_`).
2. Validasi 5.1.
3. `var allRecords = fbGet_(getFirebasePath_('jabatan')) || {};` — baca **fresh**, bukan dari cache.
4. Pass verifikasi: untuk setiap ID:
   - Pastikan `allRecords[id]` ada.
   - Jika non-admin: `assertUnitAccess_(currentUser, allRecords[id].unitKerjaId)`; jika `unitKerjaId` kosong → tolak.
5. Susun `patchPayload[id] = { kelasJabatan: kelas, updatedAt: now }`.
6. `fbPatch_(getFirebasePath_('jabatan'), patchPayload)` — satu round-trip, field lain tidak tersentuh karena PATCH bersifat merge.
7. `invalidateCache_('jabatan')` (menghapus cache daftar `fb_<tahun>_jabatan` yang juga dipakai `getCachedJabatanById_`) dan hapus cache `statusSummary`.
8. **Invalidasi cache detail tanpa loop per ID**: tambahkan mekanisme *cache epoch* untuk `jfull`:
   - Script property `JABATAN_CACHE_EPOCH` (default `'0'`).
   - Helper `getJabatanFullCacheKey_(id)` menghasilkan `'fb_' + CURRENT_TAHUN + '_jfull_' + id + '_e' + epoch`.
   - `getJabatanFull_` dan `invalidateJabatanCache_` sama-sama memakai helper ini.
   - Batch memanggil `bumpJabatanCacheEpoch_()` sekali (increment + set property). Semua cache `jfull` lama otomatis tidak terpakai dan kedaluwarsa sendiri sesuai TTL. Ini menghindari ribuan operasi `CacheService` yang bisa melewati kuota/waktu eksekusi.
9. Kembalikan `{ success: true, count, kelasJabatan, updatedIds }`.

Tidak perlu menambahkan action ke `ADMIN_ONLY_ACTIONS_`; otorisasi per record ditangani `assertUnitAccess_` dengan data fresh, sehingga operator (jika nanti diberi halaman) tetap terbatas pada OPD-nya. Halaman saat ini tetap admin-only karena berada di `/dashboard`.

### 5.4 Invalidasi Cache di Klien (`src/lib/api.ts`)

- Tambahkan `'updateKelasJabatanBatch'` ke daftar `isWriteOperation` (baris sekitar 496) agar masuk write queue dan invalidasi berjalan.
- Tambahkan penanganan khusus di `invalidateTargetedCache`:
  - `affectedEntities` sudah memuat `jabatan` (karena `entity === 'jabatan'`), sehingga cache list `entity_{year}_jabatan`, `getBulkData`, dan `statusSummary` ikut terhapus.
  - Karena payload tidak punya `id` tunggal, hapus seluruh namespace detail sekali saja: `deleteCacheByPrefix(`jfull_${activeYear}_`)` dan `deleteCacheByPrefix('id=')`.
  - Pada loop `API_CACHE`, hapus key yang mengandung `jfull_${activeYear}_` atau `id=`. Tidak perlu loop per ID, sehingga tetap ringan untuk ribuan record.

### 5.5 Keamanan

- Halaman berada di `/dashboard` yang sudah menjaga `user.role === 'admin'`.
- Meski demikian, endpoint tetap memeriksa akses per record. Ini mencegah pemanggilan langsung dari luar UI dan menyiapkan dukungan operator.
- `kelasJabatan` dibatasi 1–17 agar tidak merusak laporan/ekspor.
- Tidak menerima field lain dari klien; hanya `ids` dan `kelasJabatan`.
- Record tanpa `unitKerjaId` ditolak untuk non-admin (fail-closed), sejalan dengan perilaku homeserver.

---

## 6. Klien API (`src/lib/api.ts`)

Tambahkan:

```typescript
updateKelasJabatanBatch: (ids: string[], kelasJabatan: number) =>
  apiCall<{ success: boolean; count: number; kelasJabatan: number; updatedIds: string[] }>(
    'updateKelasJabatanBatch',
    'jabatan',
    { data: { ids, kelasJabatan } }
  ),
```

Karena `apiCall` menulis `body = JSON.stringify(options.data)`, GAS akan menerima objek `{ ids, kelasJabatan }` sebagai `data`, dan homeserver menerimanya sebagai `body`. Ini konsisten dengan pola `updateUrutanBatch`.

Tambahkan juga `updateKelasJabatanBatch: 180000` pada `EXTENDED_TIMEOUT_ACTIONS` agar aksi besar tidak diputus timeout 30 detik. Penulisan tidak di-retry otomatis (perilaku yang sudah ada), jadi timeout yang longgar lebih aman daripada laporan gagal padahal server berhasil.

---

## 7. Desain Antarmuka

### 7.1 Rute & Navigasi

- File baru: `src/app/dashboard/kelas-jabatan/page.tsx` + `page.module.css`.
- Menu sidebar di `src/app/dashboard/layout.tsx`, pada kelompok **Administrasi**, setelah "Referensi Jabatan":
  - Ikon: `🎚️`
  - Label: **Kelas Jabatan**
  - `href="/dashboard/kelas-jabatan"`
- `getPageTitle()`: tambahkan `if (pathname.includes('/kelas-jabatan')) return 'Kelas Jabatan Massal';`

### 7.2 Tata Letak Halaman

```
┌──────────────────────────────────────────────────────────────────┐
│ 🎚️ Kelas Jabatan Massal                                          │
│ Ubah kelas jabatan secara massal untuk satu OPD atau seluruh OPD  │
├──────────────────────────────────────────────────────────────────┤
│ [OPD/Unit: Semua ▾] [🔍 Cari nama/kode...] [Jenis ▾]             │
│ 6.059 jabatan · 812 nama unik · 42 OPD induk · 82 unit            │
├──────────────────────────────────────────────────────────────────┤
│ ☐  Nama Jabatan              Jenis        OPD/Unit        Kelas   │
│ ☐  Dokter Spesialis Ahli...  Fungsional   Dinkes          10      │
│ ☑  Dokter Spesialis Ahli...  Fungsional   RSUD            12      │
│ ...                                                              │
│                                    « 1 2 3 ... 122 »             │
├──────────────────────────────────────────────────────────────────┤
│ 34 dipilih   Kelas tujuan: [ 12 ]   [Ubah Kelas]   [Batal pilih] │
└──────────────────────────────────────────────────────────────────┘
```

### 7.3 Filter & Pencarian

- **OPD/Unit**: dropdown berisi `Semua OPD` + **seluruh unit kerja**, dengan label unit dan induknya (mis. `Puskesmas Mendalo — Dinkes`). Memilih satu unit mencakup seluruh turunannya (traversal `parentId`, sama seperti Peta Jabatan). Ini memungkinkan lingkup "satu OPD" maupun "satu sub-unit".
- **Pencarian**: mencocokkan `namaJabatan` dan `kodeJabatan` (case-insensitive, trim).
- **Jenis**: dropdown dari nilai unik `jenisJabatan` (`Semua Jenis`, `Pimpinan Tinggi`, `Administrator`, `Pengawas`, `Pelaksana`, `Fungsional Keahlian`, `Fungsional Keterampilan`, dst.).
- Mengubah filter apa pun **mengosongkan pilihan** untuk mencegah perubahan pada baris yang tidak terlihat. Tampilkan toast singkat: "Pilihan direset karena filter berubah."
- Ringkasan di bawah filter: jumlah jabatan hasil filter, jumlah nama unik (ternormalisasi), jumlah OPD induk, jumlah unit kerja.

### 7.4 Tabel

Kolom:

1. Checkbox (baris).
2. Nama Jabatan (teks tebal).
3. Jenis Jabatan (badge, warna mengikuti pola yang ada).
4. OPD/Unit — nama unit; jika sub-unit, tampilkan nama OPD induk dalam teks kecil.
5. Kelas — angka saat ini, dengan penanda warna bila menyimpang dari kelas dominan nama tersebut (opsional, memakai logika `investigasiUtils` bila murah).
6. Kode Jabatan (opsional, teks sekunder).

Perilaku:

- Urut default: `namaJabatan` A–Z, lalu `OPD/Unit` A–Z.
- Pagination client-side 50 baris/halaman.
- Header checkbox: memilih semua baris **hasil filter saat ini** (lintas halaman), dengan status indeterminate bila sebagian terpilih.
- Baris terpilih tetap ditandai saat berpindah halaman.
- Empty state: "Tidak ada jabatan yang cocok dengan filter."

### 7.5 Bilah Aksi Massal

Muncul lengket di bawah saat `selectedIds.size > 0`:

- Teks: `"{n} jabatan dipilih"`.
- Input angka **Kelas tujuan** (min 1, max 17, hanya bilangan bulat). Placeholder `1–17`.
- Tombol **Ubah Kelas** (disabled jika input kosong/tidak valid atau `n > 10.000`).
- Tombol **Batal pilih**.

### 7.6 Modal Konfirmasi

Sebelum memanggil API, tampilkan modal:

- Judul: `Konfirmasi Ubah Kelas Jabatan`.
- Ringkasan: `Anda akan mengubah {n} jabatan menjadi Kelas {x}.`
- Lingkup: `Semua OPD` atau nama unit terpilih (beserta induknya bila sub-unit).
- **Sebaran kelas saat ini** dari baris terpilih, mis. `Kelas 10: 28 record · Kelas 11: 6 record`.
- **Dampak**: `{a} OPD induk · {b} unit kerja` + daftar OPD induk (scroll, tinggi terbatas) dan jumlah record per OPD.
- Catatan: `Hanya atribut kelas jabatan yang diubah. Uraian Anjab, ABK, dan struktur organisasi tidak tersentuh.`
- Tombol `Batal` dan `Terapkan Perubahan` (primary).
- Saat proses: tombol menjadi `Menyimpan...` dan dinonaktifkan.

### 7.7 Setelah Aksi

- Sukses: toast `"✅ {n} jabatan berhasil diubah ke Kelas {x}."`, perbarui state lokal (`allJabatans`) tanpa fetch ulang, kosongkan pilihan, tutup modal.
- Gagal: tampilkan pesan error dari server di modal, jangan ubah state lokal, pertahankan pilihan agar bisa dicoba lagi.
- Jika ada baris yang sudah bernilai kelas tujuan, tetap dihitung sebagai sukses (idempoten); modal dapat menampilkan catatan `"{m} sudah berada di kelas tujuan"`.

### 7.8 State, Tahun Aktif & Performa

- Muat data dengan `api.getBulkData(['unitKerja', 'jabatan'])` sekali di awal.
- Semua filter, pencarian, pengurutan, dan pagination dilakukan di memori (data sudah dipakai halaman lain).
- Gunakan `useMemo` untuk hasil filter dan `Set` untuk pilihan.
- Tidak ada fetch ulang per perubahan filter.
- **Tahun aktif**: halaman mendengarkan event `yearChanged`, lalu mengosongkan pilihan dan memuat ulang data. Ini mencegah aksi massal mengenai tahun yang berbeda dari yang terlihat.
- Perbaiki juga sumber bug tahun basi di `src/app/dashboard/layout.tsx`: panggil `setActiveYearCache(newYear)` di `handleYearChange` (sebelum dispatch) dan saat sinkronisasi pengaturan tahun dari database. Tanpa ini, `getActiveYear()` yang di-memoize bisa tetap menunjuk tahun lama setelah pergantian tahun di tab yang sama.

---

## 8. Alur Data

1. Halaman dimuat → `getBulkData(['unitKerja','jabatan'])` → simpan `opds` dan `allJabatans`.
2. Pengguna memfilter/mencari → tabel terderivasi.
3. Pengguna memilih baris → `selectedIds` bertambah.
4. Pengguna mengisi kelas tujuan → validasi lokal.
5. Klik **Ubah Kelas** → modal konfirmasi dihitung dari `selectedIds`.
6. Klik **Terapkan** → `api.updateKelasJabatanBatch(Array.from(selectedIds), kelas)`.
7. `apiCall` menginvalidasi cache terkait, mengantrekan write, lalu memanggil homeserver (dengan fallback GAS sesuai mekanisme yang ada).
8. Backend memvalidasi seluruh ID, menulis `kelasJabatan` + `updatedAt`, menyimpan.
9. Klien memperbarui `allJabatans` lokal dan menampilkan toast.

---

## 9. Pengujian

### 9.1 Homeserver (`sianjab-db-server/server.test.js`)

Tambahkan test dengan fixture tahun `2027` yang sudah ada (`jab_1`, `jab_2` milik Dinkes; `jab_3` milik Bappeda):

1. **Admin berhasil mengubah banyak jabatan**: kirim `{ ids: ['jab_1','jab_3'], kelasJabatan: 12 }` dengan `adminToken`. Pastikan `count === 2`, lalu `readAll` menunjukkan `kelasJabatan === 12` pada keduanya dan field lain (mis. `namaJabatan`, `unitKerjaId`) tidak berubah.
2. **Operator ditolak untuk OPD lain**: operator mengirim `ids: ['jab_1','jab_3']` → reject `/Forbidden/`; pastikan `jab_1` juga tidak berubah (fail-closed).
3. **Operator boleh untuk OPD sendiri**: operator mengirim `ids: ['jab_1','jab_2']` → sukses.
4. **Validasi kelas**: `kelasJabatan: 0`, `18`, `12.5`, dan `"12"` (string) → reject.
5. **Validasi ID**: `ids: []`, ID tidak dikenal, dan ID duplikat → reject; tidak ada record yang berubah.
6. **Batas atas**: 10.001 ID → reject.
7. **Outbox**: setelah aksi, `dirtyPaths` memuat path `2027/jabatan` (bukan ribuan path per record).

### 9.2 GAS

- Verifikasi melalui sandbox test yang sudah ada (`gas/tests/`) atau skrip simulasi kecil yang memuat `Code.gs`, menyiapkan `fbGet_`/`fbPatch_` stub, lalu memanggil `updateKelasJabatanBatch_` untuk:
  - sukses mengubah 2 record,
  - menolak kelas tidak valid,
  - menolak ID tidak dikenal,
  - menolak operator untuk OPD lain dan untuk record tanpa `unitKerjaId`,
  - memastikan epoch cache bertambah sehingga `getJabatanFull_` tidak mengembalikan cache lama.
- Jika sandbox dinilai terlalu mahal, minimal lakukan uji manual pada deployment test dan catat hasilnya di laporan.

### 9.3 Frontend

- `npm run lint`
- `npm run build`
- Uji manual:
  - Filter "Semua OPD" → cari `Dokter Spesialis Ahli Madya` → pilih semua hasil → ubah ke 12 → konfirmasi → verifikasi tabel dan Peta Jabatan menampilkan 12.
  - Filter satu unit → ubah 2 baris → pastikan hanya unit tersebut (beserta turunannya) yang berubah.
  - Ganti filter setelah memilih → pilihan tereset.
  - Ganti tahun aktif → pilihan tereset dan data tahun baru dimuat; aksi berikutnya mengenai tahun yang benar.
  - Input kelas 0/18/kosong → tombol disabled.
  - Simulasi error server (mis. matikan backend) → modal menampilkan error, pilihan tidak hilang.

### 9.4 Regresi

- Pastikan halaman Struktur Organisasi dan Peta Jabatan masih menampilkan kelas terbaru setelah perubahan (cache tidak basi).
- Pastikan halaman detail Anjab/Beban Kerja (yang memakai `getJabatanFull`) menampilkan kelas terbaru pada jalur GAS.
- Pastikan ekspor laporan memakai kelas terbaru.

---

## 10. Deployment

1. Deploy homeserver (`sianjab-db-server`) dengan endpoint baru.
2. Deploy GAS (`gas/Code.gs`) melalui clasp agar fallback tetap paritas.
3. Build & deploy frontend Next.js.
4. Urutan disarankan: backend (homeserver + GAS) lebih dulu, baru frontend, agar UI tidak memanggil action yang belum ada.

---

## 11. Keputusan Teknis yang Diambil Saat Review

- **Batas 10.000 ID satu panggilan** (bukan chunking) agar tidak ada penulisan sebagian; data saat ini ±6.059 sehingga masih aman.
- **Timeout diperpanjang 180 detik** untuk aksi ini.
- **Outbox homeserver memakai satu path induk** `${tahun}/jabatan`, bukan ribuan path per record.
- **GAS memakai cache epoch** untuk `jfull`, bukan loop `CacheService` per ID.
- **Akses non-admin memakai record fresh** dari `fbGet_`, dan record tanpa `unitKerjaId` ditolak (fail-closed).
- **Pratinjau menghitung OPD induk dan unit kerja secara terpisah** agar dampak terlihat akurat.
- **Dropdown OPD/Unit memuat seluruh unit** (termasuk sub-unit seperti Puskesmas), bukan hanya OPD induk.
- **Perbaikan tahun aktif** di layout dashboard disertakan karena tanpanya aksi massal berisiko menyasar tahun yang salah.

---

## 12. Keputusan yang Diserahkan ke Builder

- Gaya visual detail (warna badge, spacing) mengikuti `page.module.css` dan pola halaman lain.
- Apakah kolom "Kode Jabatan" ditampilkan; disarankan ya bila tidak membuat tabel terlalu lebar.
- Ukuran halaman pagination (default 50).
- Apakah penanda "kelas menyimpang dari dominan" ditampilkan; opsional dan tidak boleh menambah beban berarti.
- Cara pengujian GAS (sandbox vs manual) selama bukti hasil dicatat.
- Penamaan ikon menu akhir.

---

## 13. Risiko & Mitigasi

| Risiko | Mitigasi |
|---|---|
| Salah pilih massal | Modal konfirmasi dengan jumlah, sebaran kelas, dan daftar OPD |
| Data berubah sebagian | Validasi semua ID lebih dulu; GAS memakai satu `fbPatch_` |
| Aksi mengenai tahun yang salah | Perbaikan `setActiveYearCache` + reload saat `yearChanged` |
| Cache basi | Invalidasi list + namespace `jfull` di klien; cache epoch di GAS |
| Payload terlalu besar | Batas 10.000 ID per aksi dengan pesan jelas |
| Operator lintas OPD | Pemeriksaan akses per record dengan data fresh |
| Outbox/RTDB kebanjiran path | Satu path induk `${tahun}/jabatan` per aksi |
