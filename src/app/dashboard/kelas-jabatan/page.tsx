"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import styles from "./page.module.css";
import { api } from "@/lib/api";
import type { Jabatan, UnitKerja } from "@/lib/types";
import {
  filterJabatanRows,
  parseKelasTargetInput,
  summarizeFilteredRows,
  summarizeKelasSelection,
  validateBulkUpdate,
} from "@/lib/kelasJabatanUtils";
import { getActiveYear } from "@/lib/constants";
import { useUser } from "@/lib/UserContext";

const PAGE_SIZE = 50;
const MAX_BULK_UPDATE = 10_000;

export default function KelasJabatanPage() {
  const { user, isLoading: isUserLoading } = useUser();

  const [opds, setOpds] = useState<UnitKerja[]>([]);
  const [allJabatans, setAllJabatans] = useState<Jabatan[]>([]);
  const [loadedYear, setLoadedYear] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [toast, setToast] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [selectedUnitId, setSelectedUnitId] = useState("");
  const [search, setSearch] = useState("");
  const [jenisFilter, setJenisFilter] = useState("");

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [targetKelas, setTargetKelas] = useState("");
  const [page, setPage] = useState(1);
  const [showConfirm, setShowConfirm] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadSeqRef = useRef(0);
  const kelasInputRef = useRef<HTMLInputElement | null>(null);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 3000);
  }, []);

  const loadData = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const yearAtRequest = getActiveYear();
    setIsLoading(true);
    setError(null);
    try {
      const bulk = (await api.getBulkData(["unitKerja", "jabatan"])) as {
        unitKerja?: UnitKerja[];
        jabatan?: Jabatan[];
      };
      if (seq !== loadSeqRef.current) return;
      const units = [...(bulk.unitKerja ?? [])].sort((a, b) =>
        a.nama.localeCompare(b.nama)
      );
      setOpds(units);
      setAllJabatans(bulk.jabatan ?? []);
      setLoadedYear(yearAtRequest);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeqRef.current) setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    // Pola sama dengan halaman referensi: hindari setState sinkron di body effect.
    Promise.resolve().then(() => loadData());
  }, [loadData]);

  useEffect(() => {
    const handleYearChanged = () => {
      setAllJabatans([]);
      setOpds([]);
      setSelectedIds(new Set());
      setTargetKelas("");
      setError(null);
      setPage(1);
      setShowConfirm(false);
      void loadData();
    };

    window.addEventListener("yearChanged", handleYearChanged);
    return () => window.removeEventListener("yearChanged", handleYearChanged);
  }, [loadData]);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const unitById = useMemo(
    () => new Map(opds.map((unit) => [unit.id, unit])),
    [opds]
  );

  const filteredRows = useMemo(
    () =>
      filterJabatanRows(allJabatans, opds, {
        unitId: selectedUnitId,
        search,
        jenis: jenisFilter,
      }),
    [allJabatans, opds, selectedUnitId, search, jenisFilter]
  );

  const filterSummary = useMemo(
    () => summarizeFilteredRows(filteredRows, opds),
    [filteredRows, opds]
  );

  const jenisOptions = useMemo(() => {
    const unique = new Map<string, string>();
    for (const row of allJabatans) {
      if (!unique.has(row.jenisJabatan)) unique.set(row.jenisJabatan, row.jenisJabatan);
    }
    return [...unique.values()].sort((a, b) => a.localeCompare(b));
  }, [allJabatans]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));

  const pagedRows = useMemo(
    () => filteredRows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    [filteredRows, page]
  );

  const selectedFilteredCount = useMemo(
    () =>
      filteredRows.reduce(
        (count, row) => (selectedIds.has(row.id) ? count + 1 : count),
        0
      ),
    [filteredRows, selectedIds]
  );

  const kelasIsEmpty = targetKelas.trim() === "";
  const kelasNum = parseKelasTargetInput(targetKelas);
  const hasSelection = selectedIds.size > 0;
  // Galat hanya muncul untuk isian yang benar-benar salah. Kotak yang masih
  // kosong menampilkan petunjuk, bukan pesan merah — pengguna baru saja memilih
  // baris dan belum tentu tahu harus mengisi kelas tujuan.
  const bulkError = useMemo(
    () => (kelasIsEmpty ? null : validateBulkUpdate(selectedIds.size, kelasNum)),
    [selectedIds.size, kelasNum, kelasIsEmpty]
  );

  const summary = useMemo(
    () => summarizeKelasSelection(allJabatans, selectedIds, opds, kelasNum ?? 0),
    [allJabatans, selectedIds, opds, kelasNum]
  );

  // Begitu bilah aksi muncul (pilihan pertama), arahkan fokus ke kotak kelas
  // supaya jelas langkah berikutnya adalah mengisi kelas tujuan.
  useEffect(() => {
    if (hasSelection) kelasInputRef.current?.focus();
  }, [hasSelection]);

  const scopeLabel = selectedUnitId
    ? unitById.get(selectedUnitId)?.nama ?? selectedUnitId
    : "Semua OPD";

  const applyFilterChange = (setter: () => void) => {
    setter();
    setPage(1);
    setSelectedIds(new Set());
    if (selectedIds.size > 0) {
      showToast("Pilihan direset karena filter berubah.");
    }
  };

  const toggleRow = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleToggleAllFiltered = (checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const row of filteredRows) {
        if (checked) next.add(row.id);
        else next.delete(row.id);
      }
      return next;
    });
  };

  const handleSelectAllFiltered = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const row of filteredRows) next.add(row.id);
      return next;
    });
  };

  const openConfirm = () => {
    setError(null);
    setShowConfirm(true);
  };

  const applyBulkUpdate = async () => {
    const validationError = validateBulkUpdate(selectedIds.size, kelasNum);
    if (validationError || kelasNum === null) {
      setError(validationError ?? "Kelas jabatan tidak valid.");
      return;
    }

    if (loadedYear !== getActiveYear()) {
      setError("Tahun aktif berubah. Muat ulang data sebelum menerapkan perubahan.");
      return;
    }
    const submitYear = getActiveYear();

    setIsSubmitting(true);
    setError(null);
    try {
      const result = await api.updateKelasJabatanBatch(
        Array.from(selectedIds),
        kelasNum
      );
      if (getActiveYear() !== submitYear) {
        setError(
          "Tahun aktif berubah saat perubahan dikirim. Muat ulang data untuk memastikan hasilnya."
        );
        return;
      }
      const updatedIds = new Set(selectedIds);
      const updatedAt = new Date().toISOString();
      setAllJabatans((prev) =>
        prev.map((row) =>
          updatedIds.has(row.id)
            ? { ...row, kelasJabatan: kelasNum, updatedAt }
            : row
        )
      );
      showToast(
        `✅ ${result.count} jabatan berhasil diubah ke Kelas ${kelasNum}.`
      );
      setSelectedIds(new Set());
      setShowConfirm(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSubmitting(false);
    }
  };

  if (isUserLoading) {
    return (
      <div className={styles.container}>
        <p className={styles.loading}>Memuat sesi pengguna...</p>
      </div>
    );
  }

  if (!user || user.role !== "admin") {
    return (
      <div className={styles.container}>
        <div className={styles.accessDenied}>
          <span className={styles.accessDeniedIcon}>🚫</span>
          <div>
            <strong>Akses Ditolak</strong>
            <p>
              Hanya Administrator / Superadmin yang memiliki izin untuk
              mengakses halaman Kelas Jabatan Massal.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <h1 className={styles.title}>🎚️ Kelas Jabatan Massal</h1>
        <p className={styles.subtitle}>
          Ubah kelas jabatan secara massal untuk satu OPD atau seluruh OPD.
        </p>
      </div>

      {error && !showConfirm && <div className={styles.error}>{error}</div>}
      {toast && <div className={styles.toast}>{toast}</div>}

      <div className={styles.toolbar}>
        <select
          className={styles.select}
          value={selectedUnitId}
          onChange={(e) =>
            applyFilterChange(() => setSelectedUnitId(e.target.value))
          }
          aria-label="Filter unit kerja"
        >
          <option value="">Semua OPD</option>
          {opds.map((unit) => (
            <option key={unit.id} value={unit.id}>
              {unit.nama}
            </option>
          ))}
        </select>

        <select
          className={styles.select}
          value={jenisFilter}
          onChange={(e) =>
            applyFilterChange(() => setJenisFilter(e.target.value))
          }
          aria-label="Filter jenis jabatan"
        >
          <option value="">Semua Jenis</option>
          {jenisOptions.map((jenis) => (
            <option key={jenis} value={jenis}>
              {jenis}
            </option>
          ))}
        </select>

        <input
          className={styles.searchInput}
          type="search"
          placeholder="🔍 Cari nama atau kode jabatan..."
          value={search}
          onChange={(e) => applyFilterChange(() => setSearch(e.target.value))}
          aria-label="Cari jabatan"
        />

        <button
          type="button"
          className={styles.btnSecondary}
          onClick={handleSelectAllFiltered}
          disabled={
            filteredRows.length === 0 ||
            filteredRows.length > MAX_BULK_UPDATE
          }
        >
          Pilih semua hasil filter ({filteredRows.length})
        </button>
      </div>

      {filteredRows.length > MAX_BULK_UPDATE && (
        <p className={styles.caption}>Maksimal 10.000 jabatan per perubahan.</p>
      )}

      <p className={styles.summary}>
        {filterSummary.count} jabatan · {filterSummary.uniqueNameCount} nama
        unik · {filterSummary.rootOpdCount} OPD induk ·{" "}
        {filterSummary.unitCount} unit
      </p>

      {selectedIds.size > 0 && (
        <div className={styles.bulkBar}>
          <span className={styles.bulkInfo}>
            <strong>{selectedIds.size}</strong> jabatan dipilih
          </span>
          <label className={styles.bulkKelasLabel}>
            Kelas tujuan (1–17)
            <input
              ref={kelasInputRef}
              className={styles.kelasInput}
              type="number"
              min={1}
              max={17}
              value={targetKelas}
              onChange={(e) => setTargetKelas(e.target.value)}
              placeholder="1–17"
            />
          </label>
          <button
            type="button"
            className={styles.btnPrimary}
            onClick={openConfirm}
            disabled={bulkError !== null || kelasIsEmpty || isSubmitting}
          >
            Ubah Kelas
          </button>
          <button
            type="button"
            className={styles.btnSecondary}
            onClick={() => setSelectedIds(new Set())}
            disabled={isSubmitting}
          >
            Batal pilih
          </button>
          {bulkError && <span className={styles.bulkError}>{bulkError}</span>}
          {kelasIsEmpty && (
            <span className={styles.bulkHint}>
              Isi kelas tujuan 1–17 untuk mengaktifkan tombol.
            </span>
          )}
        </div>
      )}

      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <thead>
            <tr>
              <th className={styles.checkboxCell}>
                <input
                  type="checkbox"
                  aria-label="Pilih semua jabatan pada hasil filter"
                  checked={
                    filteredRows.length > 0 &&
                    selectedFilteredCount === filteredRows.length
                  }
                  ref={(el) => {
                    if (el) {
                      el.indeterminate =
                        selectedFilteredCount > 0 &&
                        selectedFilteredCount < filteredRows.length;
                    }
                  }}
                  onChange={(e) => handleToggleAllFiltered(e.target.checked)}
                  disabled={filteredRows.length === 0}
                />
              </th>
              <th>Nama Jabatan</th>
              <th>Jenis</th>
              <th>OPD / Unit</th>
              <th>Kelas</th>
              <th>Kode</th>
            </tr>
          </thead>
          <tbody>
            {isLoading ? (
              <tr>
                <td colSpan={6} className={styles.empty}>
                  Memuat data...
                </td>
              </tr>
            ) : pagedRows.length === 0 ? (
              <tr>
                <td colSpan={6} className={styles.empty}>
                  Tidak ada jabatan yang cocok dengan filter.
                </td>
              </tr>
            ) : (
              pagedRows.map((row) => {
                const unit = unitById.get(row.unitKerjaId);
                const parent = unit?.parentId
                  ? unitById.get(unit.parentId)
                  : undefined;
                const isSelected = selectedIds.has(row.id);

                return (
                  <tr
                    key={row.id}
                    className={isSelected ? styles.rowSelected : undefined}
                  >
                    <td className={styles.checkboxCell}>
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggleRow(row.id)}
                        aria-label={`Pilih ${row.namaJabatan}`}
                      />
                    </td>
                    <td>{row.namaJabatan}</td>
                    <td>
                      <span className={styles.badge}>{row.jenisJabatan}</span>
                    </td>
                    <td className={styles.unitCell}>
                      <span>{unit?.nama ?? row.unitKerjaId}</span>
                      {parent && (
                        <span className={styles.unitParent}>{parent.nama}</span>
                      )}
                    </td>
                    <td>
                      <span className={styles.badgeKelas}>
                        {row.kelasJabatan}
                      </span>
                    </td>
                    <td>{row.kodeJabatan}</td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {!isLoading && totalPages > 1 && (
        <div className={styles.pagination}>
          <button
            type="button"
            className={styles.pageButton}
            onClick={() => setPage((prev) => Math.max(prev - 1, 1))}
            disabled={page === 1}
          >
            Sebelumnya
          </button>
          <span>
            Halaman {page} dari {totalPages}
          </span>
          <button
            type="button"
            className={styles.pageButton}
            onClick={() => setPage((prev) => Math.min(prev + 1, totalPages))}
            disabled={page === totalPages}
          >
            Berikutnya
          </button>
        </div>
      )}

      {showConfirm && (
        <div className={styles.modalOverlay}>
          <div className={styles.modal}>
            <h2>Konfirmasi Ubah Kelas</h2>
            <p>
              <strong>{selectedIds.size}</strong> jabatan akan diubah ke{" "}
              <strong>Kelas {kelasNum}</strong>.
            </p>
            <p>
              Lingkup: <strong>{scopeLabel}</strong>
            </p>

            {error && <div className={styles.error}>{error}</div>}

            <div>
              <h3>Distribusi kelas saat ini</h3>
              {summary.classDistribution.length === 0 ? (
                <p>-</p>
              ) : (
                <ul className={styles.modalList}>
                  {summary.classDistribution.map((item) => (
                    <li key={item.kelas}>
                      Kelas {item.kelas}: {item.count} jabatan
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {kelasNum !== null && bulkError === null && (
              <p>{summary.alreadyAtTarget} sudah berada di kelas tujuan</p>
            )}

            <div>
              <h3>Dampak perubahan</h3>
              <p>
                {summary.rootOpdNames.length} OPD induk ·{" "}
                {summary.unitNames.length} unit
              </p>
              <ul className={styles.modalList}>
                {summary.rootOpdCounts.map((item) => (
                  <li key={item.nama}>
                    {item.nama} — {item.count} jabatan
                  </li>
                ))}
              </ul>
            </div>

            <p className={styles.modalNote}>
              Hanya <code>kelasJabatan</code> yang diubah. Data lain tidak
              disentuh.
            </p>

            <div className={styles.modalActions}>
              <button
                type="button"
                className={styles.btnSecondary}
                onClick={() => setShowConfirm(false)}
                disabled={isSubmitting}
              >
                Batal
              </button>
              <button
                type="button"
                className={styles.btnPrimary}
                onClick={applyBulkUpdate}
                disabled={isSubmitting}
              >
                {isSubmitting ? "Menyimpan..." : "Konfirmasi Ubah"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
