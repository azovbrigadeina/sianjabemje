# Ubah Kelas Jabatan Massal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Menambahkan halaman admin `/dashboard/kelas-jabatan` untuk mengubah `kelasJabatan` banyak jabatan sekaligus, dengan lingkup satu OPD/unit atau seluruh OPD.

**Architecture:** Logika filter/validasi/ringkasan ditaruh di modul TypeScript murni yang bisa diuji dengan `node:test`. Endpoint batch baru `updateKelasJabatanBatch` ditambahkan ke homeserver dan GAS dengan validasi fail-closed, lalu dipakai halaman client yang memuat `unitKerja` + `jabatan` sekali lewat `getBulkData`.

**Tech Stack:** Next.js App Router (client component), TypeScript, Node.js homeserver + Firebase RTDB, Google Apps Script, `node:test`.

**Spec:** `docs/superpowers/specs/2026-11-24-ubah-kelas-jabatan-massal-design.md`

## Global Constraints

- Kelas jabatan yang valid: bilangan bulat **1–17**.
- Maksimal **10.000 ID** per aksi; tidak ada chunking.
- Hanya `kelasJabatan` dan `updatedAt` yang boleh berubah.
- Halaman hanya untuk admin; endpoint tetap memeriksa akses per record.
- Record tanpa `unitKerjaId` ditolak untuk non-admin (fail-closed).
- Perilaku homeserver dan GAS harus setara.
- UI memakai bahasa Indonesia.
- Node minimal 22.18 (type stripping untuk test `.ts`).

## Review Focus

- **Ganti tahun aktif setelah memilih baris:** pilihan harus kosong dan data/aksi memakai tahun baru. Diverifikasi manual di Task 4 dan Task 5.
- **"Pilih semua hasil filter" saat hasil >10.000:** tombol harus nonaktif dengan pesan batas. Diuji lewat `validateBulkUpdate` di Task 1.
- **Buka detail jabatan setelah batch lewat GAS:** kelas harus baru, bukan cache lama. Diuji lewat cache epoch di Task 3.
- **Operator mengubah record OPD lain atau record tanpa unit:** seluruh permintaan ditolak tanpa penulisan sebagian. Diuji di Task 2 dan Task 3.
- **Ganti filter setelah memilih:** pilihan tidak boleh tertinggal pada baris yang tidak terlihat. Diverifikasi manual di Task 5.

---

### Task 1: Modul Logika Kelas Jabatan + Unit Test

**Files:**
- Create: `src/lib/kelasJabatanUtils.ts`
- Create: `src/lib/kelasJabatanUtils.test.ts`
- Modify: `package.json` (script `test:unit`)

**Interfaces:**
- Consumes: `Jabatan`, `UnitKerja` dari `src/lib/types.ts`; `normalizeName` dari `src/lib/investigasiUtils.ts`.
- Produces:
  - `interface KelasJabatanFilter { unitId: string; search: string; jenis: string }`
  - `interface KelasJabatanSummary { count: number; classDistribution: Array<{ kelas: number; count: number }>; alreadyAtTarget: number; rootOpdNames: string[]; rootOpdCounts: Array<{ nama: string; count: number }>; unitNames: string[] }`
  - `interface KelasJabatanFilterSummary { count: number; uniqueNameCount: number; rootOpdCount: number; unitCount: number }`
  - `collectUnitAndDescendantIds(units: UnitKerja[], rootId: string): Set<string>`
  - `filterJabatanRows(rows: Jabatan[], units: UnitKerja[], filter: KelasJabatanFilter): Jabatan[]`
  - `validateKelasTarget(value: number | null): string | null`
  - `validateBulkUpdate(count: number, kelas: number | null): string | null`
  - `summarizeFilteredRows(rows: Jabatan[], units: UnitKerja[]): KelasJabatanFilterSummary`
  - `summarizeKelasSelection(rows: Jabatan[], selectedIds: Set<string>, units: UnitKerja[], targetKelas: number): KelasJabatanSummary`

- [ ] **Step 1: Write the failing test**

Create `src/lib/kelasJabatanUtils.test.ts`:

```ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  collectUnitAndDescendantIds,
  filterJabatanRows,
  validateKelasTarget,
  validateBulkUpdate,
  summarizeFilteredRows,
  summarizeKelasSelection,
} from "./kelasJabatanUtils.ts";
import type { Jabatan, UnitKerja } from "./types.ts";

const units: UnitKerja[] = [
  { id: "u_dinkes", nama: "Dinas Kesehatan", kode: "DINKES", parentId: "" },
  { id: "u_bid", nama: "Bidang P2P", kode: "BID", parentId: "u_dinkes" },
  { id: "u_pkm", nama: "Puskesmas A", kode: "PKM", parentId: "u_bid" },
  { id: "u_bappeda", nama: "Bappeda", kode: "BAP", parentId: "" },
];

const rows: Jabatan[] = [
  { id: "j1", unitKerjaId: "u_dinkes", namaJabatan: "Dokter Spesialis Ahli Madya", kodeJabatan: "DOK-01", jenisJabatan: "Fungsional Keahlian", ikhtisarJabatan: "", kelasJabatan: 10, level: 1 },
  { id: "j2", unitKerjaId: "u_pkm", namaJabatan: "Dokter Spesialis Ahli Madya", kodeJabatan: "DOK-02", jenisJabatan: "Fungsional Keahlian", ikhtisarJabatan: "", kelasJabatan: 12, level: 1 },
  { id: "j3", unitKerjaId: "u_bappeda", namaJabatan: "Analis Kebijakan", kodeJabatan: "ANA-01", jenisJabatan: "Fungsional Keahlian", ikhtisarJabatan: "", kelasJabatan: 9, level: 1 },
];

test("collectUnitAndDescendantIds mencakup seluruh turunan", () => {
  const ids = collectUnitAndDescendantIds(units, "u_dinkes");
  assert.deepEqual([...ids].sort(), ["u_bid", "u_dinkes", "u_pkm"]);
});

test("filter unit mencakup turunan dan mengecualikan unit lain", () => {
  const result = filterJabatanRows(rows, units, { unitId: "u_dinkes", search: "", jenis: "" });
  assert.deepEqual(result.map((r) => r.id), ["j1", "j2"]);
});

test("pencarian mencocokkan nama dan kode secara case-insensitive", () => {
  assert.deepEqual(
    filterJabatanRows(rows, units, { unitId: "", search: "DOKTER", jenis: "" }).map((r) => r.id),
    ["j1", "j2"]
  );
  assert.deepEqual(
    filterJabatanRows(rows, units, { unitId: "", search: "dok-02", jenis: "" }).map((r) => r.id),
    ["j2"]
  );
});

test("pencarian mengabaikan spasi berlebih dan huruf besar/kecil", () => {
  assert.deepEqual(
    filterJabatanRows(rows, units, { unitId: "", search: "  DOKTER   spesialis ", jenis: "" }).map((r) => r.id),
    ["j1", "j2"]
  );
});

test("filter jenis tidak cocok menghasilkan daftar kosong", () => {
  assert.deepEqual(
    filterJabatanRows(rows, units, { unitId: "", search: "", jenis: "Administrator" }),
    []
  );
});

test("hasil diurutkan berdasarkan nama lalu nama unit", () => {
  assert.deepEqual(
    filterJabatanRows(rows, units, { unitId: "", search: "", jenis: "" }).map((r) => r.id),
    ["j3", "j1", "j2"]
  );
});

test("validateKelasTarget hanya menerima bilangan bulat 1-17", () => {
  assert.equal(validateKelasTarget(1), null);
  assert.equal(validateKelasTarget(17), null);
  assert.equal(validateKelasTarget(0), "Kelas jabatan harus bilangan bulat 1–17.");
  assert.equal(validateKelasTarget(18), "Kelas jabatan harus bilangan bulat 1–17.");
  assert.equal(validateKelasTarget(12.5), "Kelas jabatan harus bilangan bulat 1–17.");
  assert.equal(validateKelasTarget(null), "Kelas jabatan harus bilangan bulat 1–17.");
});

test("validateBulkUpdate menolak kosong dan lebih dari 10.000", () => {
  assert.equal(validateBulkUpdate(0, 12), "Pilih minimal satu jabatan.");
  assert.equal(validateBulkUpdate(10_000, 12), null);
  assert.equal(validateBulkUpdate(10_001, 12), "Maksimal 10.000 jabatan per perubahan.");
  assert.equal(validateBulkUpdate(1, null), "Kelas jabatan harus bilangan bulat 1–17.");
});

test("summarizeFilteredRows menghitung ringkasan hasil filter", () => {
  const summary = summarizeFilteredRows(rows, units);
  assert.equal(summary.count, 3);
  assert.equal(summary.uniqueNameCount, 2);
  assert.equal(summary.rootOpdCount, 2);
  assert.equal(summary.unitCount, 3);
});

test("summarizeKelasSelection menghitung distribusi, target, OPD induk, dan unit", () => {
  const summary = summarizeKelasSelection(rows, new Set(["j1", "j2"]), units, 12);
  assert.equal(summary.count, 2);
  assert.deepEqual(summary.classDistribution, [
    { kelas: 10, count: 1 },
    { kelas: 12, count: 1 },
  ]);
  assert.equal(summary.alreadyAtTarget, 1);
  assert.deepEqual(summary.rootOpdNames, ["Dinas Kesehatan"]);
  assert.deepEqual(summary.rootOpdCounts, [{ nama: "Dinas Kesehatan", count: 2 }]);
  assert.deepEqual(summary.unitNames, ["Dinas Kesehatan", "Puskesmas A"]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test src/lib/kelasJabatanUtils.test.ts`
Expected: FAIL karena modul `./kelasJabatanUtils.ts` belum ada.

- [ ] **Step 3: Implement `src/lib/kelasJabatanUtils.ts`**

Aturan implementasi:

- `collectUnitAndDescendantIds`: BFS dari `rootId` memakai `parentId`; selalu sertakan `rootId`; abaikan unit yang tidak ditemukan.
- `filterJabatanRows`: jika `filter.unitId` tidak kosong, batasi ke `collectUnitAndDescendantIds`; `search` dan nilai `namaJabatan`/`kodeJabatan` dinormalisasi dengan `normalizeName` sebelum dicocokkan via `includes`; `jenis` dicocokkan case-insensitive dan persis; urutkan `namaJabatan` A–Z lalu nama unit A–Z (fallback `unitKerjaId`).
- `validateKelasTarget`: `null`/`NaN`/bukan integer/`<1`/`>17` mengembalikan persis `"Kelas jabatan harus bilangan bulat 1–17."`; valid mengembalikan `null`.
- `validateBulkUpdate`: `count === 0` → persis `"Pilih minimal satu jabatan."`; `count > 10000` → persis `"Maksimal 10.000 jabatan per perubahan."`; selain itu delegasikan ke `validateKelasTarget`.
- `summarizeFilteredRows`: hitung jumlah baris, jumlah nama unik (pakai `normalizeName`), jumlah OPD induk unik, dan jumlah unit unik.
- `summarizeKelasSelection`: hanya baris yang ID-nya ada di `selectedIds`; hitung `count`, distribusi kelas (urut kelas menaik), jumlah yang sudah di `targetKelas`, daftar nama OPD induk unik (naikkan `parentId` sampai root), jumlah record per OPD induk, dan daftar nama unit unik; semua daftar diurutkan A–Z.

- [ ] **Step 4: Run test to verify it passes**

Run: `node --test src/lib/kelasJabatanUtils.test.ts`
Expected: semua test PASS.

- [ ] **Step 5: Daftarkan test ke script unit**

Modify `package.json`:

```json
"test:unit": "node --no-warnings --test src/lib/utils.wke.test.ts src/lib/homeserver-failure.test.ts src/lib/kelasJabatanUtils.test.ts"
```

- [ ] **Step 6: Run the unit suite**

Run: `npm run test:unit`
Expected: semua test PASS.

- [ ] **Step 7: Commit**

```bash
git add src/lib/kelasJabatanUtils.ts src/lib/kelasJabatanUtils.test.ts package.json
git commit -m "feat(kelas-jabatan): add bulk class selection utilities"
```

---

### Task 2: Endpoint Homeserver `updateKelasJabatanBatch`

**Files:**
- Modify: `sianjab-db-server/server.js` (switch action di dekat `updateUrutanBatch`, tambah helper)
- Test: `sianjab-db-server/server.test.js` (setelah test `createBatchReferensi`)

**Interfaces:**
- Consumes: `getDbNode`, `setDbNode`, `markDirtyPath`, `scheduleSaveDb`, `assertUnitAccess` dari `server.js`.
- Produces: action `updateKelasJabatanBatch`; helper `updateKelasJabatanBatch(currentUser, ids, kelasJabatan, year)` yang mengembalikan `{ success: true, count: number, kelasJabatan: number, updatedIds: string[] }`.

- [ ] **Step 1: Write the failing tests**

Tambahkan subtest berikut di dalam `test('Sianjab Homeserver DB Engine ...')` setelah test `createBatchReferensi`:

```js
await t.test('updateKelasJabatanBatch mengubah banyak kelas sekaligus (admin)', async () => {
  dirtyPaths.clear();
  const res = await handleSianjabAction(
    'updateKelasJabatanBatch',
    { token: adminToken, tahun: '2027' },
    { ids: ['jab_1', 'jab_3'], kelasJabatan: 12 },
    '127.0.0.1'
  );
  assert.equal(res.count, 2);
  assert.equal(getDbNode('2027/jabatan/jab_1').kelasJabatan, 12);
  assert.equal(getDbNode('2027/jabatan/jab_3').kelasJabatan, 12);
  assert.equal(getDbNode('2027/jabatan/jab_1').nama, 'Kepala Dinas Kesehatan');
  assert.ok(dirtyPaths.has('2027/jabatan'));
});

await t.test('updateKelasJabatanBatch menolak operator lintas OPD tanpa partial write', async () => {
  const before = getDbNode('2027/jabatan/jab_1').kelasJabatan;
  await assert.rejects(
    () => handleSianjabAction(
      'updateKelasJabatanBatch',
      { token: operatorToken, tahun: '2027' },
      { ids: ['jab_1', 'jab_3'], kelasJabatan: 11 },
      '127.0.0.1'
    ),
    /Forbidden/
  );
  assert.equal(getDbNode('2027/jabatan/jab_1').kelasJabatan, before);
});

await t.test('updateKelasJabatanBatch mengizinkan operator pada OPD sendiri', async () => {
  const res = await handleSianjabAction(
    'updateKelasJabatanBatch',
    { token: operatorToken, tahun: '2027' },
    { ids: ['jab_1', 'jab_2'], kelasJabatan: 11 },
    '127.0.0.1'
  );
  assert.equal(res.count, 2);
  assert.equal(getDbNode('2027/jabatan/jab_1').kelasJabatan, 11);
  assert.equal(getDbNode('2027/jabatan/jab_2').kelasJabatan, 11);
});

await t.test('updateKelasJabatanBatch memvalidasi kelas dan daftar ID', async () => {
  const call = (body) => handleSianjabAction(
    'updateKelasJabatanBatch',
    { token: adminToken, tahun: '2027' },
    body,
    '127.0.0.1'
  );
  const before = getDbNode('2027/jabatan/jab_1').kelasJabatan;
  await assert.rejects(() => call({ ids: [], kelasJabatan: 12 }), /kosong/i);
  await assert.rejects(() => call({ ids: ['jab_1'], kelasJabatan: 0 }), /Kelas jabatan/);
  await assert.rejects(() => call({ ids: ['jab_1'], kelasJabatan: 18 }), /Kelas jabatan/);
  await assert.rejects(() => call({ ids: ['jab_1'], kelasJabatan: 12.5 }), /Kelas jabatan/);
  await assert.rejects(() => call({ ids: ['jab_1'], kelasJabatan: '12' }), /Kelas jabatan/);
  await assert.rejects(() => call({ ids: ['jab_1', 'jab_1'], kelasJabatan: 12 }), /duplikat/i);
  await assert.rejects(() => call({ ids: ['tidak_ada'], kelasJabatan: 12 }), /tidak ditemukan/i);
  await assert.rejects(
    () => call({ ids: Array.from({ length: 10001 }, (_, i) => `x${i}`), kelasJabatan: 12 }),
    /10\.000/
  );
  assert.equal(getDbNode('2027/jabatan/jab_1').kelasJabatan, before);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd sianjab-db-server && npm test`
Expected: FAIL karena action `updateKelasJabatanBatch` belum dikenali.

- [ ] **Step 3: Tambahkan case action dan validasi input**

Di blok `switch (action)` tambahkan:

```js
case 'updateKelasJabatanBatch': {
  const payload = (body && body.data && typeof body.data === 'object') ? body.data : (body || {});
  const ids = Array.isArray(payload.ids) ? payload.ids : [];
  return updateKelasJabatanBatch(currentUser, ids, payload.kelasJabatan, year);
}
```

Lalu buat helper `updateKelasJabatanBatch(currentUser, ids, kelasJabatan, year)` dekat `updateRecord`, dengan validasi berikut (belum menulis data):

- `ids` harus array dengan panjang 1–10.000; semua item string non-kosong; tidak ada duplikat (pesan mengandung `duplikat`).
- `kelasJabatan` harus `typeof === 'number'`, `Number.isInteger`, dan 1–17; jika tidak → `"Kelas jabatan harus bilangan bulat 1–17."`.
- Pesan lain: `"Daftar jabatan yang dipilih kosong."`, `"Maksimal 10.000 jabatan per perubahan."`.

- [ ] **Step 4: Implementasikan pass verifikasi dan penulisan**

Lanjutkan helper yang sama. Gunakan `const jabatanPath = getEntityFirebasePath('jabatan', year)`:

- Pass 1: baca setiap `${jabatanPath}/${id}`; jika tidak ada → `throw new Error(\`Jabatan dengan ID ${id} tidak ditemukan.\`)`; jika `currentUser.role !== 'admin'` → `assertUnitAccess(currentUser, rec.unitKerjaId, year)`.
- Pass 2: `setDbNode(\`${jabatanPath}/${id}\`, { ...rec, kelasJabatan, updatedAt: now })`. Indeks tidak perlu diperbarui karena `idxJabatanByYearUnit` hanya menyimpan ID dan `unitKerjaId` tidak berubah.
- Setelah loop: `markDirtyPath(jabatanPath)` **sekali**, lalu `scheduleSaveDb()`.
- Return `{ success: true, count: ids.length, kelasJabatan, updatedIds: ids }`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd sianjab-db-server && npm test`
Expected: semua test PASS, termasuk 4 subtest baru.

- [ ] **Step 6: Commit**

```bash
git add sianjab-db-server/server.js sianjab-db-server/server.test.js
git commit -m "feat(homeserver): add bulk jabatan class update endpoint"
```

---

### Task 3: Endpoint GAS + Cache Epoch + Parity Test

**Files:**
- Modify: `gas/Code.gs` (switch action, helper batch, cache epoch, `getJabatanFull_`, `invalidateJabatanCache_`)
- Test: `gas/tests/parity-gas-homeserver.js` (section baru sebelum Ringkasan)

**Interfaces:**
- Consumes: `fbGet_`, `fbPatch_`, `getFirebasePath_`, `assertUnitAccess_`, `invalidateCache_`, `removeLargeCache_`, `PropertiesService`, `LockService`.
- Produces:
  - `updateKelasJabatanBatch_(currentUser, payload)`
  - `getJabatanCacheEpoch_(): string`
  - `bumpJabatanCacheEpoch_(): void`
  - `getJabatanFullCacheKey_(id: string): string`

- [ ] **Step 1: Write the failing parity test**

Tambahkan sebelum blok `// Ringkasan` di `gas/tests/parity-gas-homeserver.js`:

```js
  // ----------------------------------------------------------
  // 11. Paritas updateKelasJabatanBatch
  // ----------------------------------------------------------
  const bulkGasDb = {
    '2026/unitKerja': {
      u_dinkes: { id: 'u_dinkes', nama: 'Dinas Kesehatan', parentId: '' },
      u_bid: { id: 'u_bid', nama: 'Bidang P2P', parentId: 'u_dinkes' },
      u_bappeda: { id: 'u_bappeda', nama: 'Bappeda', parentId: '' },
    },
    '2026/jabatan': {
      j1: { id: 'j1', nama: 'Dokter', kelasJabatan: 10, unitKerjaId: 'u_dinkes' },
      j2: { id: 'j2', nama: 'Perawat', kelasJabatan: 9, unitKerjaId: 'u_bid' },
      j3: { id: 'j3', nama: 'Analis', kelasJabatan: 8, unitKerjaId: 'u_bappeda' },
      j4: { id: 'j4', nama: 'Tanpa Unit', kelasJabatan: 5 },
    },
  };
  let gasPatch = null;
  sandbox.fbGet_ = (p) => bulkGasDb[p] || null;
  sandbox.fbPatch_ = (p, patch) => { gasPatch = { path: p, patch }; };

  const gasAdminRes = sandbox.updateKelasJabatanBatch_(
    { role: 'admin' },
    { ids: ['j1', 'j3'], kelasJabatan: 12 }
  );
  check('KELAS-BATCH: GAS admin mengubah 2 record', gasAdminRes.count === 2 && gasPatch.path === '2026/jabatan' && gasPatch.patch.j1.kelasJabatan === 12 && gasPatch.patch.j3.kelasJabatan === 12 && !gasPatch.patch.j2);
  check('KELAS-BATCH: GAS menaikkan epoch cache jfull', scriptProps.get('JABATAN_CACHE_EPOCH') === '1' && sandbox.getJabatanFullCacheKey_('j1').endsWith('_e1'));

  gasPatch = null;
  const gasOpRes = sandbox.updateKelasJabatanBatch_(
    { role: 'operator', unitKerjaId: 'u_dinkes' },
    { ids: ['j1', 'j2'], kelasJabatan: 11 }
  );
  check('KELAS-BATCH: GAS operator boleh pada OPD sendiri', gasOpRes.count === 2 && gasPatch.patch.j1.kelasJabatan === 11 && gasPatch.patch.j2.kelasJabatan === 11);

  let gasDenied = false;
  gasPatch = null;
  try {
    sandbox.updateKelasJabatanBatch_(
      { role: 'operator', unitKerjaId: 'u_dinkes' },
      { ids: ['j3'], kelasJabatan: 11 }
    );
  } catch (e) {
    gasDenied = /Akses ditolak/.test(String(e && e.message));
  }
  check('KELAS-BATCH: GAS menolak operator lintas OPD', gasDenied && gasPatch === null);

  let gasNoUnitDenied = false;
  try {
    sandbox.updateKelasJabatanBatch_(
      { role: 'operator', unitKerjaId: 'u_dinkes' },
      { ids: ['j4'], kelasJabatan: 11 }
    );
  } catch (e) {
    gasNoUnitDenied = /Akses ditolak/.test(String(e && e.message));
  }
  check('KELAS-BATCH: GAS menolak record tanpa unit untuk operator', gasNoUnitDenied);

  let gasInvalidClass = false;
  try {
    sandbox.updateKelasJabatanBatch_({ role: 'admin' }, { ids: ['j1'], kelasJabatan: 18 });
  } catch (e) {
    gasInvalidClass = /Kelas jabatan/.test(String(e && e.message));
  }
  check('KELAS-BATCH: GAS menolak kelas 18', gasInvalidClass);

  let gasMissingDenied = false;
  gasPatch = null;
  try {
    sandbox.updateKelasJabatanBatch_({ role: 'admin' }, { ids: ['tidak_ada'], kelasJabatan: 12 });
  } catch (e) {
    gasMissingDenied = /tidak ditemukan/.test(String(e && e.message));
  }
  check('KELAS-BATCH: GAS menolak ID tidak dikenal tanpa menulis', gasMissingDenied && gasPatch === null);

  server.setDbNode('2026/unitKerja', bulkGasDb['2026/unitKerja']);
  server.setDbNode('2026/jabatan', bulkGasDb['2026/jabatan']);
  server.setDbNode('users', {
    u_admin: { id: 'u_admin', username: 'admin', role: 'admin', isActive: true },
    u_op: { id: 'u_op', username: 'op', role: 'operator', unitKerjaId: 'u_dinkes', isActive: true },
  });
  const hsAdminToken = server.generateAuthToken('admin');
  const hsOpToken = server.generateAuthToken('op');

  const hsAdminRes = await server.handleSianjabAction(
    'updateKelasJabatanBatch',
    { token: hsAdminToken, tahun: '2026' },
    { ids: ['j1', 'j3'], kelasJabatan: 12 },
    '127.0.0.1'
  );
  check('KELAS-BATCH: Homeserver admin mengubah 2 record', hsAdminRes.count === 2 && server.getDbNode('2026/jabatan/j1').kelasJabatan === 12 && server.getDbNode('2026/jabatan/j3').kelasJabatan === 12);

  const hsOpRes = await server.handleSianjabAction(
    'updateKelasJabatanBatch',
    { token: hsOpToken, tahun: '2026' },
    { ids: ['j1', 'j2'], kelasJabatan: 11 },
    '127.0.0.1'
  );
  check('KELAS-BATCH: Homeserver operator boleh pada OPD sendiri', hsOpRes.count === 2 && server.getDbNode('2026/jabatan/j1').kelasJabatan === 11 && server.getDbNode('2026/jabatan/j2').kelasJabatan === 11);

  let hsDenied = false;
  try {
    await server.handleSianjabAction(
      'updateKelasJabatanBatch',
      { token: hsOpToken, tahun: '2026' },
      { ids: ['j3'], kelasJabatan: 11 },
      '127.0.0.1'
    );
  } catch (e) {
    hsDenied = /Forbidden/.test(String(e && e.message));
  }
  check('KELAS-BATCH: Homeserver menolak operator lintas OPD', hsDenied);
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node gas/tests/parity-gas-homeserver.js`
Expected: FAIL karena `updateKelasJabatanBatch_` belum ada.

- [ ] **Step 3: Tambahkan helper cache epoch dan pakai di cache detail**

1. Tambahkan case di `switch (action)`:

```javascript
case 'updateKelasJabatanBatch':
  result = updateKelasJabatanBatch_(currentUser, data);
  break;
```

2. Tambahkan helper cache di dekat `invalidateJabatanCache_`:

```javascript
var jabatanCacheEpochMemo_ = null;
function getJabatanCacheEpoch_() { /* baca ScriptProperties JABATAN_CACHE_EPOCH, default '0', memoize */ }
function bumpJabatanCacheEpoch_() { /* baca nilai saat ini, increment, setProperty dengan String(nilaiBaru), perbarui memo */ }
function getJabatanFullCacheKey_(id) { /* 'fb_' + CURRENT_TAHUN + '_jfull_' + id + '_e' + getJabatanCacheEpoch_() */ }
```

3. Ubah `getJabatanFull_` agar memakai `getJabatanFullCacheKey_(jabatanId)`.
4. Ubah `invalidateJabatanCache_` agar `removeLargeCache_(getJabatanFullCacheKey_(jabatanId))`.

- [ ] **Step 4: Implementasikan `updateKelasJabatanBatch_`**

- Lock `LockService.getScriptLock()`, `waitLock(10000)`.
- Validasi sama seperti Task 2 (array 1–10.000, string non-kosong, tanpa duplikat, kelas integer 1–17).
- `var allRecords = fbGet_(getFirebasePath_('jabatan')) || {};`
- Verifikasi semua ID ada; untuk non-admin `assertUnitAccess_(currentUser, allRecords[id].unitKerjaId)`.
- Susun payload patch **bersarang per ID** (bukan key bertanda garis miring): `patchPayload[id] = { kelasJabatan: kelas, updatedAt: now }`. Bentuk ini penting agar sesuai assertion parity test (`gasPatch.patch.j1.kelasJabatan`).
- `fbPatch_(getFirebasePath_('jabatan'), patchPayload)`.
- `invalidateCache_('jabatan')`, `removeLargeCache_('fb_' + CURRENT_TAHUN + '_statusSummary')`, `bumpJabatanCacheEpoch_()`.
- Return `{ success: true, count, kelasJabatan, updatedIds }`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `node gas/tests/parity-gas-homeserver.js`
Expected: semua `KELAS-BATCH` PASS dan ringkasan `FAIL: 0`.

Run: `npm run test:gas`
Expected: seluruh suite GAS PASS.

- [ ] **Step 6: Commit**

```bash
git add gas/Code.gs gas/tests/parity-gas-homeserver.js
git commit -m "feat(gas): add bulk jabatan class update with cache epoch"
```

---

### Task 4: Klien API, Invalidasi Cache, Timeout, dan Perbaikan Tahun Aktif

**Files:**
- Modify: `src/lib/api.ts` (write action, timeout, invalidasi, method baru)
- Modify: `src/app/dashboard/layout.tsx` (import, `setActiveYearCache`, menu, judul halaman)

**Interfaces:**
- Produces: `api.updateKelasJabatanBatch(ids: string[], kelasJabatan: number): Promise<{ success: boolean; count: number; kelasJabatan: number; updatedIds: string[] }>`.
- Consumes: `deleteCacheByPrefix`, `API_CACHE`, `EXTENDED_TIMEOUT_ACTIONS`, `getActiveYear`, `setActiveYearCache`.

- [ ] **Step 1: Tambahkan action ke write queue dan timeout**

Di `src/lib/api.ts`:

- Tambahkan `'updateKelasJabatanBatch'` ke array `writeActions` (sekitar baris 495–503).
- Tambahkan `updateKelasJabatanBatch: 180000` ke `EXTENDED_TIMEOUT_ACTIONS` (sekitar baris 335–341).

- [ ] **Step 2: Invalidasi cache detail sekali, bukan per ID**

Di `invalidateTargetedCache`, setelah blok `if (parentId)`, tambahkan:

```ts
if (action === 'updateKelasJabatanBatch') {
  await deleteCacheByPrefix(`jfull_${activeYear}_`);
  await deleteCacheByPrefix('id=');
}
```

`deleteCacheByPrefix` sudah membersihkan cache memori dan IndexedDB sekaligus, jadi tidak perlu menambah kondisi pada loop `API_CACHE` di bawahnya.

- [ ] **Step 3: Tambahkan method API**

Di objek `api`, setelah `updateJabatan`:

```ts
updateKelasJabatanBatch: (ids: string[], kelasJabatan: number) =>
  apiCall<{ success: boolean; count: number; kelasJabatan: number; updatedIds: string[] }>(
    'updateKelasJabatanBatch',
    'jabatan',
    { data: { ids, kelasJabatan } }
  ),
```

- [ ] **Step 4: Perbaiki cache tahun aktif di layout**

Di `src/app/dashboard/layout.tsx`:

- Import `setActiveYearCache` dari `@/lib/constants`.
- Di `syncSettings`, saat `yearRes.activeYear` ada: panggil `setActiveYearCache(yearRes.activeYear)` sebelum/sesudah menyimpan localStorage.
- Di `handleYearChange`: panggil `setActiveYearCache(newYear)` sebelum `window.dispatchEvent`.
- Tambahkan menu setelah "Referensi Jabatan":

```tsx
<Link href="/dashboard/kelas-jabatan" className={`${styles.navItem} ${pathname.includes('/kelas-jabatan') ? styles.active : ''}`}>
  <span className={styles.navIcon}>🎚️</span> <span className={styles.navText}>Kelas Jabatan</span>
</Link>
```

- Tambahkan `if (pathname.includes('/kelas-jabatan')) return 'Kelas Jabatan Massal';` di `getPageTitle()` **sebelum** pengecekan `/organisasi` (tidak bentrok, tetapi letakkan dekat `/referensi`).

- [ ] **Step 5: Verify build and lint**

Run: `npm run lint`
Expected: tidak ada error baru.

Run: `npm run build`
Expected: build sukses.

- [ ] **Step 6: Manual verification — pergantian tahun**

Dengan `npm run dev` dan login admin: buka halaman lain yang memuat data, ganti tahun di header, lalu periksa Network/console bahwa request memakai `tahun=` yang baru. Ini memverifikasi `getActiveYear()` tidak lagi basi.

- [ ] **Step 7: Commit**

```bash
git add src/lib/api.ts src/app/dashboard/layout.tsx
git commit -m "feat(api): wire bulk class update and fix active-year cache"
```

---

### Task 5: Halaman `/dashboard/kelas-jabatan`

**Files:**
- Create: `src/app/dashboard/kelas-jabatan/page.tsx`
- Create: `src/app/dashboard/kelas-jabatan/page.module.css`

**Interfaces:**
- Consumes: `api.getBulkData`, `api.updateKelasJabatanBatch`, `filterJabatanRows`, `summarizeKelasSelection`, `validateBulkUpdate`, `Jabatan`, `UnitKerja`.
- Produces: halaman default export `KelasJabatanPage`.

- [ ] **Step 1: Buat kerangka halaman dan pemuatan data**

`page.tsx` diawali `"use client";`. Kontrak state/handler:

- Judul halaman: `🎚️ Kelas Jabatan Massal` dengan subjudul `Ubah kelas jabatan secara massal untuk satu OPD atau seluruh OPD`.
- `opds: UnitKerja[]`, `allJabatans: Jabatan[]`, `isLoading`, `toast: string | null`, `error: string | null`.
- `selectedUnitId: string` (default `""` = semua), `search: string`, `jenisFilter: string` (default `""`).
- `selectedIds: Set<string>`, `targetKelas: string`, `page: number` (default 1), `showConfirm: boolean`, `isSubmitting: boolean`.
- `loadData()`: `api.getBulkData(['unitKerja', 'jabatan'])`, set kedua state, urutkan unit berdasarkan `nama`.
- `useEffect` awal memanggil `loadData()`.
- `useEffect` mendengarkan `yearChanged`: kosongkan pilihan, reset halaman, panggil `loadData()`; bersihkan listener saat unmount.

- [ ] **Step 2: Filter, tabel, dan pagination**

- `filteredRows = filterJabatanRows(allJabatans, opds, { unitId: selectedUnitId, search, jenis: jenisFilter })` dibungkus `useMemo`.
- `filterSummary = summarizeFilteredRows(filteredRows, opds)` ditampilkan di bawah toolbar: `"{count} jabatan · {uniqueNameCount} nama unik · {rootOpdCount} OPD induk · {unitCount} unit"`.
- `pagedRows = filteredRows.slice((page - 1) * 50, page * 50)`.
- `jenisOptions`: nilai unik `jenisJabatan` yang diurutkan.
- Setiap perubahan `selectedUnitId`, `search`, atau `jenisFilter`: `setSelectedIds(new Set())`, `setPage(1)`, dan bila sebelumnya ada pilihan tampilkan toast `"Pilihan direset karena filter berubah."`.
- Tabel: checkbox, Nama Jabatan, badge Jenis, OPD/Unit (nama unit; jika `parentId` ada, tampilkan nama induk kecil), Kelas, Kode (opsional). Baris terpilih tetap ditandai saat berpindah halaman karena pilihan disimpan di `selectedIds`.
- Kolom Kelas boleh diberi penanda warna bila menyimpang dari kelas dominan nama tersebut; ini **opsional** dan boleh dilewati pada iterasi ini.
- Header checkbox: centang = semua `filteredRows` terpilih; indeterminate bila sebagian. Gunakan `ref` callback untuk `input.indeterminate`.
- Tombol **"Pilih semua hasil filter (N)"** di toolbar: menambahkan seluruh ID `filteredRows` ke `selectedIds`. Tombol nonaktif bila `filteredRows.length > 10_000` dengan keterangan `"Maksimal 10.000 jabatan per perubahan."`
- Empty state: `"Tidak ada jabatan yang cocok dengan filter."`

- [ ] **Step 3: Bilah aksi massal dan modal konfirmasi**

- Bilah muncul bila `selectedIds.size > 0`: jumlah, input `targetKelas` (number, min 1, max 17), tombol `Ubah Kelas`, tombol `Batal pilih`.
- `kelasNum = targetKelas.trim() === '' ? null : Number(targetKelas)`.
- `bulkError = validateBulkUpdate(selectedIds.size, kelasNum)`.
- Tombol disabled bila `bulkError !== null` atau `isSubmitting`.
- Klik `Ubah Kelas` → `setShowConfirm(true)`; modal menampilkan:
  - jumlah terpilih dan kelas tujuan,
  - lingkup (`Semua OPD` atau nama unit),
  - `summary.classDistribution`,
  - `summary.alreadyAtTarget` dengan catatan `"{m} sudah berada di kelas tujuan"`,
  - `summary.rootOpdNames.length` + `summary.unitNames.length` + daftar `rootOpdNames` beserta `count` dari `rootOpdCounts`,
  - catatan bahwa hanya `kelasJabatan` yang berubah.
- Hitung `summary = summarizeKelasSelection(allJabatans, selectedIds, opds, kelasNum ?? 0)`; `alreadyAtTarget` hanya ditampilkan bila `kelasNum` valid.
- Saat `isSubmitting`, tombol konfirmasi berlabel `Menyimpan...` dan nonaktif.
- `applyBulkUpdate()`:
  - panggil ulang `validateBulkUpdate` dan batalkan bila masih ada error,
  - `await api.updateKelasJabatanBatch(Array.from(selectedIds), kelasNum!)`,
  - perbarui `allJabatans` lokal untuk ID terpilih (`kelasJabatan`, `updatedAt`),
  - toast sukses `"✅ {n} jabatan berhasil diubah ke Kelas {x}."`, kosongkan pilihan, tutup modal,
  - saat gagal: set `error` dari `err.message` dan tampilkan di dalam modal, pertahankan pilihan dan modal.
- Toast hilang otomatis setelah 3 detik.

- [ ] **Step 4: Gaya `page.module.css`**

Ikuti pola `src/app/dashboard/referensi/page.module.css` dan `src/app/dashboard/organisasi/page.module.css`. Minimal sediakan kelas: `container`, `header`, `title`, `subtitle`, `toolbar`, `select`, `searchInput`, `summary`, `tableWrap`, `table`, `badge`, `badgeKelas`, `bulkBar`, `kelasInput`, `btnPrimary`, `btnSecondary`, `modalOverlay`, `modal`, `modalList`, `toast`, `error`. Pastikan tabel bisa di-scroll horizontal pada layar kecil dan bilah aksi tetap terlihat.

- [ ] **Step 5: Verify build and lint**

Run: `npm run lint`
Expected: tidak ada error baru.

Run: `npm run build`
Expected: build sukses dan route `/dashboard/kelas-jabatan` terdaftar.

- [ ] **Step 6: Manual verification**

Dengan `npm run dev`, login admin, lalu periksa:

1. Halaman menampilkan jumlah jabatan, nama unik, OPD induk, dan unit.
2. Cari `Dokter Spesialis Ahli Madya`, pilih **Semua OPD**, klik pilih semua hasil, isi `12`, konfirmasi. Tabel berubah ke 12; buka Peta Jabatan dan pastikan badge juga 12.
3. Pilih satu unit, ubah 2 baris ke `11`; cari unit lain dan pastikan tidak berubah.
4. Pilih beberapa baris lalu ganti filter → pilihan kosong dan bilah aksi hilang.
5. Ganti tahun aktif → pilihan kosong dan data tahun baru dimuat.
6. Isi kelas `0`, `18`, atau kosong → tombol `Ubah Kelas` nonaktif.
7. Matikan homeserver lalu terapkan perubahan → modal menampilkan error dan pilihan tetap ada.

- [ ] **Step 7: Commit**

```bash
git add src/app/dashboard/kelas-jabatan/page.tsx src/app/dashboard/kelas-jabatan/page.module.css
git commit -m "feat(ui): add bulk jabatan class management page"
```

---

### Task 6: Verifikasi Akhir

**Files:**
- Add/commit: `docs/superpowers/specs/2026-11-24-ubah-kelas-jabatan-massal-design.md` dan `docs/superpowers/plans/2026-11-24-ubah-kelas-jabatan-massal.md`

- [ ] **Step 1: Jalankan seluruh test**

```bash
npm run test:unit
npm run test:gas
cd sianjab-db-server && npm test
```

Expected: semua PASS.

- [ ] **Step 2: Jalankan lint dan build**

```bash
npm run lint
npm run build
```

Expected: sukses tanpa error baru.

- [ ] **Step 3: Regresi cache dan tampilan**

Dengan `npm run dev` dan login admin, setelah satu aksi batch:

1. Buka kembali Peta Jabatan dan Struktur Organisasi — kelas pada record terkait harus nilai baru.
2. Buka detail Anjab/Beban Kerja salah satu record — kelas harus nilai baru (jalur homeserver dan, bila diuji, jalur GAS).
3. Jalankan ekspor laporan yang memuat kelas jabatan — nilainya harus nilai baru.

- [ ] **Step 4: Periksa status git dan commit dokumen**

```bash
git status
git add docs/superpowers/specs/2026-11-24-ubah-kelas-jabatan-massal-design.md docs/superpowers/plans/2026-11-24-ubah-kelas-jabatan-massal.md
git commit -m "docs(kelas-jabatan): add design and implementation plan"
```

- [ ] **Step 5: Laporkan bukti**

Catat hasil perintah test/lint/build dan hasil manual verification Task 4–6. Sertakan juga catatan urutan deployment: homeserver + GAS lebih dulu, frontend belakangan. Jangan menyatakan selesai tanpa output yang mendukung.
