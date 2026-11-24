import type { Jabatan, UnitKerja } from "./types.ts";
import { normalizeName } from "./investigasiUtils.ts";

export interface KelasJabatanFilter {
  unitId: string;
  search: string;
  jenis: string;
}

export interface KelasJabatanSummary {
  count: number;
  classDistribution: Array<{ kelas: number; count: number }>;
  alreadyAtTarget: number;
  rootOpdNames: string[];
  rootOpdCounts: Array<{ nama: string; count: number }>;
  unitNames: string[];
}

export interface KelasJabatanFilterSummary {
  count: number;
  uniqueNameCount: number;
  rootOpdCount: number;
  unitCount: number;
}

const KELAS_TARGET_ERROR = "Kelas jabatan harus bilangan bulat 1–17.";
const BULK_EMPTY_ERROR = "Pilih minimal satu jabatan.";
const BULK_LIMIT_ERROR = "Maksimal 10.000 jabatan per perubahan.";
const MAX_BULK_UPDATE = 10_000;

export function collectUnitAndDescendantIds(
  units: UnitKerja[],
  rootId: string
): Set<string> {
  const ids = new Set<string>([rootId]);
  const childrenByParent = new Map<string, UnitKerja[]>();

  for (const unit of units) {
    if (!unit.parentId) continue;
    const siblings = childrenByParent.get(unit.parentId) ?? [];
    siblings.push(unit);
    childrenByParent.set(unit.parentId, siblings);
  }

  const queue = [rootId];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const child of childrenByParent.get(current) ?? []) {
      if (ids.has(child.id)) continue;
      ids.add(child.id);
      queue.push(child.id);
    }
  }

  return ids;
}

function resolveRootUnitName(
  unitId: string,
  unitIndex: Map<string, UnitKerja>
): string {
  const start = unitIndex.get(unitId);
  if (!start) return unitId;

  let current = start;
  const visited = new Set<string>([start.id]);
  while (current.parentId) {
    const parent = unitIndex.get(current.parentId);
    if (!parent) return start.nama;
    if (visited.has(parent.id)) break;
    visited.add(parent.id);
    current = parent;
  }

  return current.nama;
}

function sortedUniqueNames(names: string[]): string[] {
  const unique = new Map<string, string>();
  for (const name of names) {
    const key = normalizeName(name);
    if (!unique.has(key)) unique.set(key, name);
  }
  return [...unique.values()].sort((a, b) => a.localeCompare(b));
}

export function filterJabatanRows(
  rows: Jabatan[],
  units: UnitKerja[],
  filter: KelasJabatanFilter
): Jabatan[] {
  const unitIndex = new Map(units.map((unit) => [unit.id, unit]));
  const allowedUnitIds = filter.unitId
    ? collectUnitAndDescendantIds(units, filter.unitId)
    : null;
  const search = normalizeName(filter.search);
  const jenis = normalizeName(filter.jenis);

  return rows
    .filter((row) => {
      if (allowedUnitIds && !allowedUnitIds.has(row.unitKerjaId)) return false;
      if (jenis && normalizeName(row.jenisJabatan) !== jenis) return false;
      if (
        search &&
        !normalizeName(row.namaJabatan).includes(search) &&
        !normalizeName(row.kodeJabatan).includes(search)
      ) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const byName = normalizeName(a.namaJabatan).localeCompare(
        normalizeName(b.namaJabatan)
      );
      if (byName !== 0) return byName;

      const unitNameA = unitIndex.get(a.unitKerjaId)?.nama ?? a.unitKerjaId;
      const unitNameB = unitIndex.get(b.unitKerjaId)?.nama ?? b.unitKerjaId;
      return normalizeName(unitNameA).localeCompare(normalizeName(unitNameB));
    });
}

export function validateKelasTarget(value: number | null): string | null {
  if (value === null || !Number.isInteger(value) || value < 1 || value > 17) {
    return KELAS_TARGET_ERROR;
  }
  return null;
}

/**
 * Ubah isi kotak "Kelas tujuan" menjadi angka, atau `null` bila kotak kosong
 * atau isinya bukan angka. Kotak kosong berarti "belum diisi" (tampilkan
 * petunjuk, jangan galat); isi yang bukan angka berarti "salah isi" (galat).
 */
export function parseKelasTargetInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

export function validateBulkUpdate(
  count: number,
  kelas: number | null
): string | null {
  if (count === 0) return BULK_EMPTY_ERROR;
  if (count > MAX_BULK_UPDATE) return BULK_LIMIT_ERROR;
  return validateKelasTarget(kelas);
}

export function summarizeFilteredRows(
  rows: Jabatan[],
  units: UnitKerja[]
): KelasJabatanFilterSummary {
  const unitIndex = new Map(units.map((unit) => [unit.id, unit]));

  const uniqueNames = new Set(rows.map((row) => normalizeName(row.namaJabatan)));
  const rootNames = new Set(
    rows.map((row) => normalizeName(resolveRootUnitName(row.unitKerjaId, unitIndex)))
  );
  const unitIds = new Set(rows.map((row) => row.unitKerjaId));

  return {
    count: rows.length,
    uniqueNameCount: uniqueNames.size,
    rootOpdCount: rootNames.size,
    unitCount: unitIds.size,
  };
}

export function summarizeKelasSelection(
  rows: Jabatan[],
  selectedIds: Set<string>,
  units: UnitKerja[],
  targetKelas: number
): KelasJabatanSummary {
  const unitIndex = new Map(units.map((unit) => [unit.id, unit]));
  const selected = rows.filter((row) => selectedIds.has(row.id));

  const classCounts = new Map<number, number>();
  let alreadyAtTarget = 0;
  for (const row of selected) {
    classCounts.set(row.kelasJabatan, (classCounts.get(row.kelasJabatan) ?? 0) + 1);
    if (row.kelasJabatan === targetKelas) alreadyAtTarget += 1;
  }

  const classDistribution = [...classCounts.entries()]
    .map(([kelas, count]) => ({ kelas, count }))
    .sort((a, b) => a.kelas - b.kelas);

  const rootCountsByKey = new Map<string, { nama: string; count: number }>();
  for (const row of selected) {
    const nama = resolveRootUnitName(row.unitKerjaId, unitIndex);
    const key = normalizeName(nama);
    const entry = rootCountsByKey.get(key);
    if (entry) {
      entry.count += 1;
    } else {
      rootCountsByKey.set(key, { nama, count: 1 });
    }
  }
  const rootOpdCounts = [...rootCountsByKey.values()].sort((a, b) =>
    a.nama.localeCompare(b.nama)
  );

  return {
    count: selected.length,
    classDistribution,
    alreadyAtTarget,
    rootOpdNames: rootOpdCounts.map((entry) => entry.nama),
    rootOpdCounts,
    unitNames: sortedUniqueNames(
      selected.map((row) => unitIndex.get(row.unitKerjaId)?.nama ?? row.unitKerjaId)
    ),
  };
}
