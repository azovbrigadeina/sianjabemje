/**
 * =============================================================
 * PARITY TEST: LOGIKA BISNIS GAS ↔ HOMESERVER ↔ KLIEN (ARC-F2)
 * =============================================================
 * Logika formasi ABK terduplikasi di tiga tempat:
 *   - gas/Code.gs            : calculateFormasiPembulatanServer_ / applyFormasiBatasServer_ / saveABK_
 *   - sianjab-db-server      : calculateFormasiPembulatanServer / applyFormasiBatasServer / saveABK
 *   - src/lib/utils.ts       : calculateFormasiPembulatan / applyFormasiBatas / hitungKebutuhanPegawai
 * Test ini memastikan ketiganya menghasilkan angka identik untuk input yang sama,
 * sehingga perubahan di satu sisi tidak diam-diam menyimpang dari sisi lain.
 *
 * Jalankan: node gas/tests/parity-gas-homeserver.js
 * Exit code 0 = semua lulus; 1 = ada kegagalan.
 */
'use strict';

const fs = require('fs');
const vm = require('vm');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS: ' + name); }
  else { fail++; console.error('FAIL: ' + name + (detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 400) : '')); }
}

// ------------------------------------------------------------
// 1. Sandbox GAS (stub layanan Apps Script)
// ------------------------------------------------------------
const code = fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8');
const scriptProps = new Map();
// ARC-F3: samakan secret GAS dengan env Homeserver agar paritas hash bermakna.
scriptProps.set('API_SECRET', 'parity-api-secret');
scriptProps.set('PASSWORD_PEPPER', 'parity-password-pepper');
const sandbox = {
  console: { log: () => {}, error: () => {}, warn: () => {} },
  Logger: { log: () => {} },
  PropertiesService: {
    getScriptProperties: () => ({
      getProperty: (k) => (scriptProps.has(k) ? scriptProps.get(k) : null),
      setProperty: (k, v) => { scriptProps.set(k, v); },
    }),
  },
  CacheService: {
    getScriptCache: () => ({ get: () => null, put: () => {}, putAll: () => {}, getAll: () => ({}), remove: () => {}, removeAll: () => {} }),
  },
  LockService: { getScriptLock: () => ({ waitLock: () => {}, tryLock: () => true, releaseLock: () => {} }) },
  Utilities: {
    getUuid: () => 'uuid-' + Math.random().toString(36).slice(2),
    MacAlgorithm: { HMAC_SHA_256: 'HMAC_SHA_256' },
    computeHmacSignature: (_a, data, k) => [...crypto.createHmac('sha256', String(k)).update(String(data), 'utf8').digest()].map((b) => (b > 127 ? b - 256 : b)),
    computeDigest: (_alg, data) => [...crypto.createHash('sha256').update(String(data), 'utf8').digest()].map((b) => (b > 127 ? b - 256 : b)),
    DigestAlgorithm: { SHA_256: 'SHA_256' },
    base64Encode: (s) => Buffer.from(String(s), 'utf8').toString('base64'),
    base64Decode: (s) => Buffer.from(String(s), 'base64'),
    newBlob: (b) => ({ getDataAsString: () => Buffer.from(b).toString('utf8') }),
    sleep: () => {},
  },
  Session: { getScriptTimeZone: () => 'Asia/Jakarta' },
  UrlFetchApp: {
    fetch: () => { throw new Error('UrlFetchApp tidak boleh dipanggil dalam parity test'); },
    fetchAll: () => { throw new Error('UrlFetchApp tidak boleh dipanggil dalam parity test'); },
  },
  ContentService: {
    MimeType: { JSON: 'application/json' },
    createTextOutput: () => ({ setMimeType: () => ({}) }),
  },
};
vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: 'Code.gs' });

// ------------------------------------------------------------
// 2. Homeserver (require server.js dengan env test)
// ------------------------------------------------------------
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sianjab-parity-'));
process.env.DATA_DIR = tmpDataDir;
process.env.WRITE_BEHIND_INTERVAL_MS = '0';
process.env.BACKUP_INTERVAL_MS = '0';
process.env.HOMESERVER_SECRET = 'parity-hs-secret';
process.env.API_SECRET = 'parity-api-secret';
process.env.FIREBASE_SECRET = 'parity-fb-secret';
process.env.SITPP_SECRET = 'parity-sitpp-secret';
process.env.PASSWORD_PEPPER = 'parity-password-pepper';

const server = require('../../sianjab-db-server/server.js');

async function main() {
  // ----------------------------------------------------------
  // 3. Klien (src/lib/utils.ts) — Node 26 strip types otomatis
  // ----------------------------------------------------------
  const utils = await import('../../src/lib/utils.ts');

  // ----------------------------------------------------------
  // 4. Paritas konstanta WKE
  // ----------------------------------------------------------
  check('ARC-F2: WKE server = 1250', server.WKE_FIX_JAM === 1250, server.WKE_FIX_JAM);
  check('ARC-F2: WKE klien = 1250', utils.WKE_DEFAULT_JAM === 1250, utils.WKE_DEFAULT_JAM);
  check('ARC-F2: WKE server = WKE klien', server.WKE_FIX_JAM === utils.WKE_DEFAULT_JAM);

  // ----------------------------------------------------------
  // 5. Paritas calculateFormasiPembulatan
  // ----------------------------------------------------------
  const pembulatanInputs = [-5, 0, 0.1, 0.49, 0.5, 1, 1.49, 1.5, 1.51, 2, 2.4, 2.5, 3.5, 4.2, 12, 100.5, NaN, null, undefined, '3.7'];
  for (const input of pembulatanInputs) {
    const gas = sandbox.calculateFormasiPembulatanServer_(input);
    const hs = server.calculateFormasiPembulatanServer(input);
    const klien = utils.calculateFormasiPembulatan(input);
    check(
      `ARC-F2: pembulatan(${String(input)}) GAS=${gas} HS=${hs} klien=${klien}`,
      gas === hs && hs === klien,
      { gas, hs, klien }
    );
  }

  // ----------------------------------------------------------
  // 6. Paritas applyFormasiBatas
  // ----------------------------------------------------------
  const jenisList = [
    'Jabatan Pimpinan Tinggi Pratama',
    'Jabatan Administrator',
    'Jabatan Pengawas',
    'Jabatan Struktural',
    'Jabatan Fungsional',
    'Jabatan Pelaksana',
    'Jabatan Fungsional Umum',
    'Jabatan Pelaksana Teknis',
    '',
    null,
    undefined,
  ];
  const nilaiList = [0, 0.4, 1, 1.5, 2, 3.7, 12];
  for (const jenis of jenisList) {
    for (const nilai of nilaiList) {
      const gas = sandbox.applyFormasiBatasServer_(nilai, jenis);
      const hs = server.applyFormasiBatasServer(nilai, jenis);
      const klien = utils.applyFormasiBatas(nilai, jenis);
      check(
        `ARC-F2: batas(${nilai}, ${JSON.stringify(jenis)}) GAS=${gas} HS=${hs} klien=${klien}`,
        gas === hs && hs === klien,
        { gas, hs, klien }
      );
    }
  }

  // ----------------------------------------------------------
  // 7. Paritas pipeline saveABK (rumus WKE + pembulatan + batas)
  // ----------------------------------------------------------
  const rows = [
    { waktu: 4, volume: 150 },   // 600 jam
    { waktu: 2.5, volume: 40 },  // 100 jam
    { waktu: 8, volume: 10 },    // 80 jam
  ];
  const totalWaktu = rows.reduce((s, r) => s + r.waktu * r.volume, 0); // 780
  const kebutuhan = totalWaktu / 1250; // 0.624

  // GAS: saveABK_ dengan stub Firebase
  let gasSaved = null;
  sandbox.fbGet_ = (p) => {
    if (p === '2026/jabatan/j_parity') return { id: 'j_parity', jenisJabatan: 'Jabatan Fungsional' };
    return null;
  };
  sandbox.fbPut_ = (p, data) => { gasSaved = { path: p, data }; };
  sandbox.saveABK_('j_parity', { rows: rows.map((r) => ({ ...r })) });

  // Homeserver: handleSianjabAction('saveABK') dengan admin
  server.setDbNode('users', { u_admin: { id: 'u_admin', username: 'admin', role: 'admin', isActive: true } });
  server.setDbNode('2026/jabatan/j_parity', { id: 'j_parity', jenisJabatan: 'Jabatan Fungsional' });
  const token = server.generateAuthToken('admin');
  await server.handleSianjabAction(
    'saveABK',
    { tahun: '2026', parentId: 'j_parity' },
    { token, data: { rows: rows.map((r) => ({ ...r })) } },
    '127.0.0.1'
  );
  const hsSaved = server.getDbNode('2026/abk/j_parity');

  // Klien: pipeline util
  const klienKebutuhan = rows.reduce((s, r) => s + utils.hitungKebutuhanPegawai(r.waktu, r.volume, utils.WKE_DEFAULT_JAM), 0);
  const klienFormasi = utils.applyFormasiBatas(utils.calculateFormasiPembulatan(klienKebutuhan), 'Jabatan Fungsional');

  check('ARC-F2: saveABK totalWaktuEfektif GAS = HS', gasSaved.data.totalWaktuEfektif === hsSaved.totalWaktuEfektif, { gas: gasSaved.data.totalWaktuEfektif, hs: hsSaved.totalWaktuEfektif });
  check('ARC-F2: saveABK totalWaktuEfektif = 780', hsSaved.totalWaktuEfektif === totalWaktu, hsSaved.totalWaktuEfektif);
  check('ARC-F2: saveABK totalKebutuhan GAS = HS', gasSaved.data.totalKebutuhan === hsSaved.totalKebutuhan, { gas: gasSaved.data.totalKebutuhan, hs: hsSaved.totalKebutuhan });
  check('ARC-F2: saveABK totalKebutuhan = klien', Math.abs(hsSaved.totalKebutuhan - klienKebutuhan) < 1e-12, { hs: hsSaved.totalKebutuhan, klien: klienKebutuhan });
  check('ARC-F2: saveABK totalKebutuhan = 0.624', Math.abs(hsSaved.totalKebutuhan - kebutuhan) < 1e-12, hsSaved.totalKebutuhan);
  check('ARC-F2: saveABK formasiPembulatan GAS = HS', gasSaved.data.formasiPembulatan === hsSaved.formasiPembulatan, { gas: gasSaved.data.formasiPembulatan, hs: hsSaved.formasiPembulatan });
  check('ARC-F2: saveABK formasiPembulatan = klien', hsSaved.formasiPembulatan === klienFormasi, { hs: hsSaved.formasiPembulatan, klien: klienFormasi });
  check('ARC-F2: saveABK formasiPembulatan = 2 (fungsional min 2)', hsSaved.formasiPembulatan === 2, hsSaved.formasiPembulatan);
  check('ARC-F2: saveABK waktuSatuan = jam (GAS & HS)', gasSaved.data.waktuSatuan === 'jam' && hsSaved.waktuSatuan === 'jam', { gas: gasSaved.data.waktuSatuan, hs: hsSaved.waktuSatuan });

  // ----------------------------------------------------------
  // 8. Paritas penolakan waktu > 8 jam (BE-T1)
  // ----------------------------------------------------------
  let gasThrew = false;
  try {
    sandbox.saveABK_('j_parity', { rows: [{ waktu: 9, volume: 1 }] });
  } catch (e) {
    gasThrew = /maksimal 8 jam/.test(String(e && e.message));
  }
  let hsThrew = false;
  try {
    await server.handleSianjabAction(
      'saveABK',
      { tahun: '2026', parentId: 'j_parity' },
      { token, data: { rows: [{ waktu: 9, volume: 1 }] } },
      '127.0.0.1'
    );
  } catch (e) {
    hsThrew = /maksimal 8 jam/.test(String(e && e.message));
  }
  const klienValid = utils.validasiWaktuJam(9);
  check('ARC-F2: tolak waktu 9 jam — GAS', gasThrew);
  check('ARC-F2: tolak waktu 9 jam — Homeserver', hsThrew);
  check('ARC-F2: tolak waktu 9 jam — klien', klienValid.valid === false, klienValid);

  // ----------------------------------------------------------
  // 9. Paritas ambang TPP (konstanta GAS = 1350 jam/tahun)
  // ----------------------------------------------------------
  check('ARC-F2: AMBANG_TPP_JAM_TAHUN GAS = 1350', sandbox.AMBANG_TPP_JAM_TAHUN === 1350, sandbox.AMBANG_TPP_JAM_TAHUN);
  check('ARC-F2: AMBANG_TPP_MENIT_TAHUN = 81000', sandbox.AMBANG_TPP_MENIT_TAHUN === 81000, sandbox.AMBANG_TPP_MENIT_TAHUN);

  // ----------------------------------------------------------
  // 10. Paritas hash password v2 (ARC-F3)
  // ----------------------------------------------------------
  const fixedSalt = '0123456789abcdef0123456789abcdef';
  const gasHash = sandbox.hashPasswordWithSalt_('rahasia', 'budi', fixedSalt);
  const hsHash = server.hashPasswordWithSalt('rahasia', 'budi', fixedSalt);
  check('ARC-F3: hash v2 GAS = Homeserver (salt sama)', gasHash === hsHash, { gas: gasHash, hs: hsHash });
  check('ARC-F3: format hash v2', /^v2\$[0-9a-f]{32}\$[0-9a-f]{64}$/.test(hsHash), hsHash);

  const gasV1 = sandbox.hashPasswordV1_('rahasia', 'budi');
  const hsV1 = server.hashPasswordV1('rahasia', 'budi');
  check('ARC-F3: hash v1 GAS = Homeserver', gasV1 === hsV1, { gas: gasV1, hs: hsV1 });
  check('ARC-F3: verifikasi v1 GAS butuh rehash', sandbox.verifyPassword_('rahasia', 'budi', gasV1).needsRehash === true);
  check('ARC-F3: verifikasi v1 Homeserver butuh rehash', server.verifyPassword('rahasia', 'budi', hsV1).needsRehash === true);
  check('ARC-F3: password salah ditolak GAS', sandbox.verifyPassword_('salah', 'budi', gasHash).valid === false);
  check('ARC-F3: password salah ditolak Homeserver', server.verifyPassword('salah', 'budi', hsHash).valid === false);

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

  var gasHostileDenied = 0;
  gasPatch = null;
  var hostileIds = ['constructor', '__proto__', '__proto__/toString', 'j1/nama'];
  for (var hi = 0; hi < hostileIds.length; hi++) {
    try {
      sandbox.updateKelasJabatanBatch_({ role: 'admin' }, { ids: [hostileIds[hi]], kelasJabatan: 12 });
    } catch (e) {
      if (/ID jabatan tidak valid/.test(String(e && e.message))) gasHostileDenied++;
    }
  }
  check('KELAS-BATCH: GAS menolak ID berbahaya tanpa menulis', gasHostileDenied === hostileIds.length && gasPatch === null, { gasHostileDenied: gasHostileDenied });

  // ----------------------------------------------------------
  // Ringkasan
  // ----------------------------------------------------------
  console.log(`\nPASS: ${pass}  FAIL: ${fail}`);
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('FATAL:', err && err.stack ? err.stack : err);
  process.exit(1);
});
