import { test } from "node:test";
import assert from "node:assert/strict";
import {
  collectUnitAndDescendantIds,
  filterJabatanRows,
  validateKelasTarget,
  validateBulkUpdate,
  parseKelasTargetInput,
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

test("parseKelasTargetInput membedakan kosong dari nilai tidak valid", () => {
  // Kotak kosong berarti "belum diisi", bukan galat — halaman wajib menampilkan
  // petunjuk, bukan pesan merah, dan tombol tetap nonaktif.
  assert.equal(parseKelasTargetInput(""), null);
  assert.equal(parseKelasTargetInput("   "), null);
  assert.equal(parseKelasTargetInput("12"), 12);
  assert.equal(parseKelasTargetInput(" 12 "), 12);
  // Nilai yang benar-benar diketik tapi tidak valid tetap harus ditolak validasi.
  assert.equal(parseKelasTargetInput("12,5"), null);
  assert.equal(parseKelasTargetInput("abc"), null);
  assert.equal(validateBulkUpdate(1, parseKelasTargetInput("12")), null);
  assert.equal(
    validateBulkUpdate(1, parseKelasTargetInput("12,5")),
    "Kelas jabatan harus bilangan bulat 1–17."
  );
});
