// =============================================
// Sianjab ABK - Google Apps Script Backend
// Koneksi ke Firebase Realtime Database
// =============================================

function testAuth() {
  // Fungsi pancingan untuk memicu layar persetujuan OAuth Google
  UrlFetchApp.fetch("https://google.com");
}

// KONFIGURASI - Diambil dari Script Properties
var FIREBASE_URL = PropertiesService.getScriptProperties().getProperty('FIREBASE_URL') || 'YOUR_FIREBASE_URL';
var FIREBASE_SECRET = PropertiesService.getScriptProperties().getProperty('FIREBASE_SECRET') || 'YOUR_FIREBASE_SECRET';
var SITPP_FIREBASE_URL = PropertiesService.getScriptProperties().getProperty('SITPP_FIREBASE_URL') || 'YOUR_SITPP_FIREBASE_URL';
var SITPP_SECRET = PropertiesService.getScriptProperties().getProperty('SITPP_SECRET') || 'YOUR_SITPP_SECRET';
var BASE_YEAR = PropertiesService.getScriptProperties().getProperty('BASE_YEAR') || '2026';
// API_SECRET untuk validasi token HMAC — fail-closed
var API_SECRET = PropertiesService.getScriptProperties().getProperty('API_SECRET') || '';

function getApiSecret_() {
  if (API_SECRET) return API_SECRET;
  var props = PropertiesService.getScriptProperties();
  var secret = props.getProperty('API_SECRET');
  if (!secret) {
    secret = Utilities.getUuid() + '-' + Utilities.getUuid();
    try {
      props.setProperty('API_SECRET', secret);
    } catch (e) {
      Logger.log('Gagal menyimpan API_SECRET: ' + e.message);
    }
  }
  API_SECRET = secret;
  return API_SECRET;
}

// =============================================
// CACHING (GAS CacheService)
// Cache data master agar tidak selalu baca Firebase.
// TTL 5 menit. Otomatis dihapus saat ada operasi write.
// =============================================

var scriptCache_ = CacheService.getScriptCache();

function putLargeCache_(key, data, ttlSeconds) {
  try {
    var serialized = JSON.stringify(data);
    var chunkSize = 80000; // 80KB safe limit per key
    var len = serialized.length;
    var ttl = ttlSeconds || 300;
    
    removeLargeCache_(key);

    if (len < chunkSize) {
      var simpleCache = {};
      simpleCache[key] = serialized;
      simpleCache[key + '_chunks'] = '1';
      scriptCache_.putAll(simpleCache, ttl);
      return;
    }

    var numChunks = Math.ceil(len / chunkSize);
    var cacheData = {};
    for (var i = 0; i < numChunks; i++) {
      var start = i * chunkSize;
      var chunk = serialized.substring(start, start + chunkSize);
      cacheData[key + '_' + i] = chunk;
    }
    cacheData[key + '_chunks'] = numChunks.toString();

    // Batch putAll maks 25 keys per panggilan untuk mematuhi limit CacheService
    var allKeys = Object.keys(cacheData);
    var batchSize = 25;
    for (var b = 0; b < allKeys.length; b += batchSize) {
      var sliceKeys = allKeys.slice(b, b + batchSize);
      var batchMap = {};
      for (var k = 0; k < sliceKeys.length; k++) {
        batchMap[sliceKeys[k]] = cacheData[sliceKeys[k]];
      }
      scriptCache_.putAll(batchMap, ttl);
    }
  } catch (e) {
    Logger.log('Error putting large cache for ' + key + ': ' + e.message);
  }
}

function getLargeCache_(key) {
  try {
    var numChunksStr = scriptCache_.get(key + '_chunks');
    if (!numChunksStr) {
      var normal = scriptCache_.get(key);
      if (normal) {
        return JSON.parse(normal);
      }
      return null;
    }

    var numChunks = parseInt(numChunksStr, 10);
    if (numChunks === 1) {
      var normal = scriptCache_.get(key);
      if (normal) {
        return JSON.parse(normal);
      }
      return null;
    }

    var chunkKeys = [];
    for (var i = 0; i < numChunks; i++) {
      chunkKeys.push(key + '_' + i);
    }

    // Batch getAll maks 25 keys per panggilan
    var chunksMap = {};
    var batchSize = 25;
    for (var b = 0; b < chunkKeys.length; b += batchSize) {
      var sliceKeys = chunkKeys.slice(b, b + batchSize);
      var partialMap = scriptCache_.getAll(sliceKeys);
      for (var pk in partialMap) {
        chunksMap[pk] = partialMap[pk];
      }
    }

    var serialized = '';
    for (var i = 0; i < numChunks; i++) {
      var chunk = chunksMap[key + '_' + i];
      if (!chunk) {
        return null;
      }
      serialized += chunk;
    }
    return JSON.parse(serialized);
  } catch (e) {
    Logger.log('Error getting large cache for ' + key + ': ' + e.message);
    return null;
  }
}

function removeLargeCache_(key) {
  try {
    var numChunksStr = scriptCache_.get(key + '_chunks');
    var keys = [key, key + '_chunks'];
    if (numChunksStr) {
      var numChunks = parseInt(numChunksStr, 10);
      for (var i = 0; i < numChunks; i++) {
        keys.push(key + '_' + i);
      }
    }
    // Batch removeAll maks 25 keys per panggilan
    var batchSize = 25;
    for (var b = 0; b < keys.length; b += batchSize) {
      scriptCache_.removeAll(keys.slice(b, b + batchSize));
    }
  } catch (e) {
    Logger.log('Error removing large cache for ' + key + ': ' + e.message);
  }
}

function cachedFbGet_(path, ttlSeconds) {
  var cacheKey = 'fb_' + path.replace(/\//g, '_');
  var cached = getLargeCache_(cacheKey);
  if (cached !== null && cached !== undefined) {
    return cached;
  }
  var data = fbGet_(path);
  if (data !== null && data !== undefined) {
    putLargeCache_(cacheKey, data, ttlSeconds || 300);
  }
  return data;
}

function invalidateCache_(entity) {
  var key1 = 'fb_' + entity;
  var key2 = 'fb_' + CURRENT_TAHUN + '_' + entity;
  removeLargeCache_(key1);
  removeLargeCache_(key2);
}

// ID jabatan wajib aman dipakai sebagai segmen path RTDB: tanpa '/', tanpa '.',
// tanpa karakter khusus, dan bukan kunci warisan objek (prototype pollution).
var SAFE_JABATAN_ID_RE_ = /^[A-Za-z0-9_-]+$/;
var RESERVED_DB_KEYS_ = { '__proto__': true, 'constructor': true, 'prototype': true };

// Epoch cache detail jabatan: satu angka di ScriptProperties yang ikut menjadi
// bagian key cache jfull. Menaikkan epoch membuat SELURUH cache detail jabatan
// (semua ID) langsung tidak terpakai tanpa perlu menghapus satu per satu —
// dipakai oleh updateKelasJabatanBatch_ yang mengubah banyak record sekaligus.
var jabatanCacheEpochMemo_ = null;

function getJabatanCacheEpoch_() {
  if (jabatanCacheEpochMemo_ !== null) return jabatanCacheEpochMemo_;
  var raw = PropertiesService.getScriptProperties().getProperty('JABATAN_CACHE_EPOCH');
  var epoch = parseInt(raw, 10);
  if (!isFinite(epoch) || epoch < 0) epoch = 0;
  jabatanCacheEpochMemo_ = String(epoch);
  return jabatanCacheEpochMemo_;
}

function bumpJabatanCacheEpoch_() {
  var current = parseInt(getJabatanCacheEpoch_(), 10);
  if (!isFinite(current) || current < 0) current = 0;
  var next = String(current + 1);
  PropertiesService.getScriptProperties().setProperty('JABATAN_CACHE_EPOCH', next);
  jabatanCacheEpochMemo_ = next;
}

function getJabatanFullCacheKey_(id) {
  return 'fb_' + CURRENT_TAHUN + '_jfull_' + id + '_e' + getJabatanCacheEpoch_();
}

function invalidateJabatanCache_(jabatanId) {
  if (jabatanId) {
    removeLargeCache_(getJabatanFullCacheKey_(jabatanId));
  }
  removeLargeCache_('fb_' + CURRENT_TAHUN + '_statusSummary');
}

function invalidateAllCaches_() {
  var entities = [
    'unitKerja', 'jabatan', 'users', 'settings', 'template_docx', 'abk', 'referensiJabatan', 
    'tugasPokok', 'syaratJabatan', 'kualifikasi', 'bahanKerja', 'anomaliExclusion',
    'perangkatKerja', 'tanggungJawab', 'wewenang', 'korelasiJabatan',
    'kondisiLingkungan', 'risikoBahaya', 'prestasiKerja', 'hasilKerja'
  ];
  var years = ['2024', '2025', '2026', '2027', '2028', '2029', '2030'];
  entities.forEach(function(ent) {
    removeLargeCache_('fb_' + ent);
    years.forEach(function(y) {
      removeLargeCache_('fb_' + y + '_' + ent);
    });
  });
  removeLargeCache_('fb_' + CURRENT_TAHUN + '_statusSummary');
}

// =============================================
// AUTH TOKEN VALIDATION (HMAC-SHA256)
// =============================================

// Action yang diizinkan TANPA token (public endpoints)
var PUBLIC_ACTIONS_ = ['login', 'autoRegisterOperator', 'ping', 'checkVerificationCode', 'getDashboardStats', 'getBulkData', 'logout'];

// Action khusus ADMIN (Role-Based Access Control)
var ADMIN_ONLY_ACTIONS_ = [
  'createUser', 'updateUser', 'deleteUser',
  'cloneYearData', 'deleteYearData', 'cleanupOrphanedRecords', 'migrateRootTo2026',
  'saveTemplate', 'saveTagMappings', 'saveDeadline',
  'exportFullDatabase', 'restoreFullDatabase',
  'duplicateUnitKerja', 'createBatchReferensi', 'invalidateAllCaches',
  'restoreBatchEntities', 'restoreBatchJabatans',
  'exportForSitpp', 'testAiConnection'
];

// SEC-R1: perbandingan constant-time untuk signature HMAC (hindari timing leak).
function constantTimeEqual_(a, b) {
  var sa = String(a || '');
  var sb = String(b || '');
  if (sa.length !== sb.length) return false;
  var diff = 0;
  for (var i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function computeHmacHex_(dataStr, secretKey) {
  var bytes = Utilities.computeHmacSignature(Utilities.MacAlgorithm.HMAC_SHA_256, dataStr, secretKey);
  var hexString = '';
  for (var i = 0; i < bytes.length; i++) {
    var byte = bytes[i];
    if (byte < 0) byte += 256;
    var byteStr = byte.toString(16);
    if (byteStr.length == 1) byteStr = '0' + byteStr;
    hexString += byteStr;
  }
  return hexString;
}

// A8 (audit 2026-10-07): token kini memuat nonce (jti) sehingga per-sesi
// dan dapat dicabut di server saat logout. Format baru:
//   base64(username:timestamp:nonce:hmac(username:timestamp:nonce))
// Token format lama (3 bagian) otomatis tidak berlaku setelah deploy.
function generateAuthToken_(username) {
  var timestamp = Date.now();
  var nonce = Utilities.getUuid();
  var secret = getApiSecret_();
  var sig = computeHmacHex_(username + ':' + timestamp + ':' + nonce, secret);
  return Utilities.base64Encode(username + ':' + timestamp + ':' + nonce + ':' + sig);
}

function validateToken_(token) {
  if (!token) return false;
  try {
    var decoded = Utilities.newBlob(Utilities.base64Decode(token)).getDataAsString();
    var parts = decoded.split(':');
    // Wajib memiliki 4 bagian: username:timestamp:nonce:hmacSignature (A8)
    if (parts.length < 4) return false;
    var username = parts[0];
    var timestamp = parseInt(parts[1], 10);
    var nonce = parts[2];
    var signature = parts[3];
    if (!username || isNaN(timestamp) || !nonce || !signature) return false;

    // Token berlaku 24 jam (1 hari)
    var oneDayMs = 24 * 60 * 60 * 1000;
    if (Date.now() - timestamp > oneDayMs) return false;

    // HMAC Signature Check (fail-closed) — nonce ikut ditandatangani
    var secret = getApiSecret_();
    var expectedSig = computeHmacHex_(username + ':' + timestamp + ':' + nonce, secret);
    if (!constantTimeEqual_(signature, expectedSig)) return false;

    // A8: cek daftar pencabutan (logout) — fail-closed
    if (isTokenRevoked_(nonce)) return false;

    // Verifikasi user masih ada dan aktif
    var users = cachedFbGet_('users', 300);
    if (!users) return false;
    for (var key in users) {
      if (users[key].username === username && users[key].isActive !== false) {
        return true;
      }
    }
    return false;
  } catch (e) {
    return false;
  }
}

// A8 (audit 2026-10-07) + PRF-02: daftar pencabutan token per nonce (jti), non-tahunan.
// Di-cache negatif selama 180 detik di scriptCache_ agar tidak memukul RTDB pada setiap request.
// Fail-closed: bila pembacaan gagal, token dianggap dicabut.
function isTokenRevoked_(nonce) {
  if (!nonce) return true;
  try {
    var cacheKey = 'rev_chk_' + nonce;
    var cached = scriptCache_.get(cacheKey);
    if (cached === 'OK') return false;
    if (cached === 'REVOKED') return true;

    var isRevoked = fbGet_(getFirebasePath_('revokedTokens', nonce)) != null;
    scriptCache_.put(cacheKey, isRevoked ? 'REVOKED' : 'OK', isRevoked ? 3600 : 180);
    return isRevoked;
  } catch (err) {
    try { console.error('Gagal membaca daftar pencabutan token: ' + err.message); } catch (e2) {}
    return true;
  }
}

// A8: tandai token sebagai dicabut. Hanya token dengan HMAC valid dan masih
// dalam masa berlaku yang dicatat (mencegah key sampah dari token palsu).
function revokeToken_(token) {
  var decoded, parts;
  try {
    decoded = Utilities.newBlob(Utilities.base64Decode(token)).getDataAsString();
    parts = decoded.split(':');
  } catch (err) {
    return { success: false, reason: 'format' };
  }
  if (!parts || parts.length < 4) return { success: false, reason: 'format' };
  var username = parts[0];
  var timestamp = parseInt(parts[1], 10);
  var nonce = parts[2];
  var signature = parts[3];
  if (!username || isNaN(timestamp) || !nonce || !signature) {
    return { success: false, reason: 'format' };
  }
  var secret = getApiSecret_();
  if (signature !== computeHmacHex_(username + ':' + timestamp + ':' + nonce, secret)) {
    return { success: false, reason: 'signature' };
  }
  var oneDayMs = 24 * 60 * 60 * 1000;
  if (Date.now() - timestamp > oneDayMs) return { success: false, reason: 'expired' };

  var payload = {};
  payload[nonce] = {
    username: username,
    revokedAt: new Date().toISOString(),
    expiresAt: new Date(timestamp + oneDayMs).toISOString()
  };
  fbPatch_(getFirebasePath_('revokedTokens'), payload);
  try { scriptCache_.put('rev_chk_' + nonce, 'REVOKED', 21600); } catch (eC) {}
  return { success: true, reason: 'revoked', username: username };
}

// Hapus entri pencabutan yang sudah lewat masa berlaku token aslinya
function pruneExpiredRevocations_() {
  try {
    var all = fbGet_(getFirebasePath_('revokedTokens')) || {};
    var now = Date.now();
    var del = {};
    var keys = Object.keys(all);
    for (var i = 0; i < keys.length; i++) {
      var entry = all[keys[i]];
      var exp = entry && entry.expiresAt ? new Date(entry.expiresAt).getTime() : 0;
      if (!exp || exp < now) del[keys[i]] = null;
    }
    if (Object.keys(del).length > 0) {
      fbPatch_(getFirebasePath_('revokedTokens'), del);
      invalidateCache_('revokedTokens');
    }
  } catch (err) {
    try { console.error('Gagal membersihkan daftar pencabutan: ' + err.message); } catch (e2) {}
  }
}

// A8: aksi logout — mencabut token di server (dulu: hanya cookie browser).
// Idempotent: token tak valid/kedaluwarsa tetap mengembalikan sukses.
function logoutUser_(token) {
  if (!token) return { success: true, message: 'Tidak ada token untuk dicabut.' };
  var res = revokeToken_(token);
  if (res.success) {
    invalidateCache_('revokedTokens');
    pruneExpiredRevocations_();
    return { success: true, message: 'Logout berhasil; token sudah dicabut di server.' };
  }
  return { success: true, message: 'Logout berhasil (token tidak dikenali atau di luar masa berlaku).' };
}

function getUserFromToken_(token) {
  if (!token) return null;
  // SEC-K4: JANGAN percaya isi token tanpa verifikasi HMAC. Action publik
  // (mis. getBulkData) juga memanggil fungsi ini — token palsu harus null.
  if (!validateToken_(token)) return null;
  try {
    var decoded = Utilities.newBlob(Utilities.base64Decode(token)).getDataAsString();
    var parts = decoded.split(':');
    if (parts.length < 2) return null;
    var username = parts[0];

    var users = cachedFbGet_('users', 300);
    if (!users) return null;
    for (var key in users) {
      var u = users[key];
      if (u.username === username && u.isActive !== false) {
        return {
          id: key,
          username: u.username,
          role: u.role,
          unitKerjaId: u.unitKerjaId || ""
        };
      }
    }
    return null;
  } catch (e) {
    return null;
  }
}


// =============================================
// KONFIGURASI PERIODE TAHUN & JALUR DATA
// =============================================
var CURRENT_TAHUN = '2026';

function isYearlyEntity_(entity) {
  var nonYearly = ['users', 'settings', 'template_docx', 'sianjab_export', 'referensiJabatan', 'security_logs', 'revokedTokens'];
  return nonYearly.indexOf(entity) === -1;
}

var ALLOWED_ENTITIES_ = [
  'unitKerja','jabatan','users','settings','template_docx','abk','referensiJabatan',
  'security_logs','tugasPokok','bahanKerja','perangkatKerja','tanggungJawab',
  'wewenang','korelasiJabatan','kondisiLingkungan','risikoBahaya','syaratJabatan',
  'kualifikasi','hasilKerja','prestasiKerja','verification_logs','sianjab_export','anomaliExclusion','revokedTokens'
];

function getFirebasePath_(entity, id) {
  if (entity && ALLOWED_ENTITIES_.indexOf(entity) === -1) {
    throw new Error("Entitas tidak valid atau tidak diizinkan: " + entity);
  }
  var cleanId = id ? String(id).replace(/[^a-zA-Z0-9_-]/g, '') : '';
  var prefix = '';
  if (isYearlyEntity_(entity)) {
    prefix = CURRENT_TAHUN + '/';
  }
  return prefix + entity + (cleanId ? '/' + cleanId : '');
}

// =============================================
// WEB APP ENTRY POINTS
// =============================================

function doGet(e) {
  return handleRequest_(e);
}

function doPost(e) {
  return handleRequest_(e);
}

function handleRequest_(e) {
  try {
    var params = e.parameter || {};
    CURRENT_TAHUN = params.tahun || BASE_YEAR;

    // A4 (audit 2026-10-07): whitelist format tahun — getFirebasePath_ hanya
    // memvalidasi entity, bukan prefix tahun. Bila params.tahun bebas, pemegang
    // token sah bisa menulis di luar jalur tahun (mis. tahun=users → users/jabatan/...).
    // Karena itu format yang diizinkan dibatasi 4 digit angka.
    if (!/^\d{4}$/.test(CURRENT_TAHUN)) {
      return ContentService
        .createTextOutput(JSON.stringify({ success: false, error: 'Parameter tahun tidak valid. Gunakan periode 4 digit (contoh: 2026).' }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    var action = params.action || '';
    var entity = params.entity || '';
    var id = params.id || '';
    var parentId = params.parentId || '';
    var unitId = params.unitId || '';

    // === AUTH TOKEN VALIDATION (FAIL-CLOSED) ===
    var token = params.token || '';
    if (PUBLIC_ACTIONS_.indexOf(action) === -1) {
      if (!token || !validateToken_(token)) {
        return ContentService
          .createTextOutput(JSON.stringify({ success: false, error: 'Token tidak valid atau sudah kadaluarsa. Silakan login ulang.' }))
          .setMimeType(ContentService.MimeType.JSON);
      }
    }

    // === ROLE-BASED ACCESS CONTROL (RBAC) ===
    var currentUser = getUserFromToken_(token);
    if (ADMIN_ONLY_ACTIONS_.indexOf(action) !== -1) {
      if (!currentUser || currentUser.role !== 'admin') {
        return ContentService
          .createTextOutput(JSON.stringify({ success: false, error: 'Akses ditolak: Aksi ini hanya dapat dilakukan oleh Administrator.' }))
          .setMimeType(ContentService.MimeType.JSON);
      }
    }

    var data = null;
    if (e.postData && e.postData.contents) {
      data = JSON.parse(e.postData.contents);
    }

    var result;

    switch (action) {
      case 'ping':
        result = 'pong';
        break;
      case 'logout':
        // A8 (audit 2026-10-07): cabut token di server saat logout
        result = logoutUser_(token);
        break;
      case 'create':
        assertWritePermission_(currentUser, entity, null, data);
        result = createRecord_(entity, data);
        break;
      case 'read':
        assertSensitiveReadPermission_(currentUser, entity);
        result = readRecord_(entity, id, currentUser);
        break;
      case 'readAll': {
        assertSensitiveReadPermission_(currentUser, entity);
        // SEC-T6: scoping baca — operator tidak boleh membaca baris OPD lain.
        if (currentUser && currentUser.role !== 'admin') {
          if (parentId) {
            assertJabatanAccess_(currentUser, parentId);
          }
        }
        result = readAllRecords_(entity, parentId, currentUser);
        break;
      }
      case 'update':
        assertWritePermission_(currentUser, entity, id, data);
        result = updateRecord_(entity, id, data);
        break;
      case 'delete':
        assertWritePermission_(currentUser, entity, id, null);
        assertNotSelfDelete_(currentUser, entity, id);
        result = deleteRecord_(entity, id);
        break;

      case 'getJabatanFull':
        // A3 (audit 2026-10-07): operator hanya boleh membaca detail jabatan
        // pada OPD dalam lingkupnya (admin bebas).
        assertJabatanReadAccess_(currentUser, id);
        result = getJabatanFull_(id);
        break;
      case 'getJabatanByUnit':
        // SEC-T6: operator hanya boleh membaca jabatan pada OPD-nya.
        if (!currentUser || currentUser.role !== 'admin') assertUnitAccess_(currentUser, unitId);
        result = getJabatanByUnit_(unitId);
        break;
      case 'getDashboardStats':
        result = getDashboardStats_();
        break;
      case 'getUnitKerja':
        result = readAllRecords_('unitKerja', '');
        break;
      case 'getHierarchy':
        assertJabatanReadAccess_(currentUser, id);
        result = getJabatanHierarchy_(id);
        break;
      case 'saveSingleEntity':
        assertJabatanAccess_(currentUser, parentId);
        result = saveSingleEntity_(entity, parentId, data);
        break;
      case 'saveMultiEntity':
        assertJabatanAccess_(currentUser, parentId);
        result = saveMultiEntity_(entity, parentId, data);
        break;
      case 'updateUrutanBatch':
        // A6 (audit 2026-10-07): currentUser wajib — cek kepemilikan tiap baris
        result = updateUrutanBatch_(currentUser, entity, data);
        break;
      case 'updateKelasJabatanBatch':
        result = updateKelasJabatanBatch_(currentUser, data);
        break;
      case 'saveBulkAnjabData':
        assertJabatanAccess_(currentUser, parentId);
        result = saveBulkAnjabData_(parentId, data);
        break;
      case 'login':
        result = loginUser_(data);
        break;
      case 'createUser':
        result = createUser_(data);
        break;
      case 'autoRegisterOperator':
        result = autoRegisterOperator_(data);
        break;
      case 'updateUser':
        result = updateUser_(currentUser, id, data);
        break;
      case 'exportForSitpp':
        result = exportForSitpp_();
        break;
      case 'cloneYearData':
        result = cloneYearData_(params.fromYear, params.toYear);
        break;
      case 'deleteYearData':
        result = deleteYearData_(params.tahun);
        break;
      case 'duplicateUnitKerja':
        result = duplicateUnitKerja_(data || params);
        break;
      case 'createBatchJabatans':
        result = createBatchJabatans_(data && data.items ? data.items : data, currentUser);
        break;
      case 'createBatchReferensi':
        result = createBatchReferensi_(data && data.items ? data.items : data);
        break;
      case 'invalidateAllCaches':
        invalidateAllCaches_();
        result = { invalidated: true };
        break;
      case 'cleanupOrphanedRecords':
        result = cleanupOrphanedRecords_();
        break;
      case 'migrateRootTo2026':
        result = migrateRootTo2026_();
        break;
      case 'generateAnjabWithAI':
        result = generateAnjabWithAI_(params.namaJabatan, params.unitKerja, params.namaOPD, params.jabatanId, params.unitKerjaId);
        break;
      case 'testAiConnection':
        result = testAiConnection_(data);
        break;

      case 'restoreBatchJabatans':
        result = restoreBatchJabatans_(data);
        break;
      case 'restoreBatchEntities':
        result = restoreBatchEntities_(entity, data);
        break;
      case 'saveABK':
        assertJabatanAccess_(currentUser, parentId);
        result = saveABK_(parentId, data);
        break;
      case 'getABK':
        assertJabatanReadAccess_(currentUser, parentId);
        result = getABK_(parentId);
        break;
      case 'saveTemplate':
        result = fbPut_('template_docx', data);
        // Bersihkan legacy settings/templateDocx agar node settings turun dari 3.77 MB ke < 5 KB
        try { fbDelete_('settings/templateDocx'); } catch (eTpl) {}
        invalidateCache_('template_docx');
        invalidateCache_('settings');
        break;
      case 'getTemplate':
        result = fbGet_('template_docx') || fbGet_('settings/templateDocx');
        break;
      case 'saveTagMappings':
        result = fbPut_('settings/tagMappings', data);
        invalidateCache_('settings');
        break;
      case 'getTagMappings':
        result = fbGet_('settings/tagMappings');
        break;
      case 'saveDeadline':
        result = fbPut_('settings/deadline', data);
        invalidateCache_('settings');
        break;
      case 'getDeadline':
        result = fbGet_('settings/deadline');
        break;

      // === DOKUMEN VERIFIKASI (VERIFICATION LOGS) ===
      case 'registerVerificationCode':
        result = registerVerificationCode_(data);
        break;
      case 'checkVerificationCode':
        result = checkVerificationCode_(params.code || (data ? data.code : ''));
        break;

      // === BULK DATA (read-only) ===
      // Mengembalikan beberapa entity sekaligus dalam 1 request.
      // Mengurangi jumlah round-trip dari client ke GAS.
      // Hanya untuk operasi baca — tidak mengubah data apapun.
      case 'getBulkData':
        var bulkEntities = (params.entities || '').split(',').map(function(s) { return s.trim(); }).filter(Boolean);
        // Jika diakses tanpa token login valid, batasi hanya pada entitas publik organisasi
        if (!currentUser) {
          var allowedPublic = ['unitKerja', 'jabatan', 'abk'];
          for (var bIdx = 0; bIdx < bulkEntities.length; bIdx++) {
            if (allowedPublic.indexOf(bulkEntities[bIdx]) === -1) {
              return ContentService
                .createTextOutput(JSON.stringify({ success: false, error: 'Akses ditolak: Memerlukan login untuk melihat entitas ' + bulkEntities[bIdx] }))
                .setMimeType(ContentService.MimeType.JSON);
            }
          }
        }
        // A3 (audit 2026-10-07): entitas sensitif tidak ikut bulk untuk non-admin
        // (dulu operator bisa memaksa users/security_logs masuk getBulkData).
        for (var sIdx = 0; sIdx < bulkEntities.length; sIdx++) {
          assertSensitiveReadPermission_(currentUser, bulkEntities[sIdx]);
        }
        result = readMultipleEntities_(bulkEntities, params.unitKerjaId || params.unitId || '');
        break;

      case 'getAnjabStatusSummary':
        result = getAnjabStatusSummary_();
        break;

      case 'getBulkAnjabByUnit': {
        // SEC-T6: operator wajib menyertakan unitId dan hanya OPD-nya sendiri.
        var bulkUnitId = params.unitKerjaId || (data ? data.unitKerjaId : '');
        if (!currentUser || currentUser.role !== 'admin') {
          if (!bulkUnitId) throw new Error('Akses ditolak: unitKerjaId wajib disertakan.');
          assertUnitAccess_(currentUser, bulkUnitId);
        }
        result = getBulkAnjabByUnit_(bulkUnitId);
        break;
      }

      case 'exportFullDatabase':
        result = exportFullDatabase_();
        break;
      case 'restoreFullDatabase':
        result = restoreFullDatabase_(params.data || data, params._user || currentUser);
        break;

      case 'checkSptOpd':
        result = checkSptOpd_(params.unitKerjaId || (data ? data.unitKerjaId : '') || id);
        break;

      default:
        throw new Error('Aksi tidak dikenal: ' + action);
    }

    return ContentService
      .createTextOutput(JSON.stringify({ success: true, data: result }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ success: false, error: err.message }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}

// =============================================
// FIREBASE REST API HELPERS
// =============================================

// A1 (audit 2026-10-07): assert guarded Firebase REST helper.
// Semua helper wajib menolak respons non-2xx agar kegagalan tulis/baca
// (401 secret SALAH, 412 rules, 400 payload invalid, 429 limit) TIDAK lagi
// dipulihkan sebagai "data" (yang membuat createRecord_ mengembalikan id=undefined
// dan UI menganggap 'berhasil disimpan' padahal data hilang).
// Paritas perilaku dengan fbPutSitpp_/fbPatchSitpp_ yang sudah fail-closed.
function assertFirebaseOk_(res, label) {
  var code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    var bodySnippet = '';
    try {
      bodySnippet = res.getContentText().substring(0, 200);
    } catch (eBody) {
      bodySnippet = ''; // abaikan kegagalan baca body
    }
    throw new Error('Firebase REST API gagal (' + (label || 'request') + ') — HTTP ' + code + ': ' + bodySnippet);
  }
}

function fbGet_(path) {
  var url = FIREBASE_URL + '/' + path + '.json?auth=' + FIREBASE_SECRET;
  var res = UrlFetchApp.fetch(url, {
    headers: { 'Accept-Encoding': 'gzip' },
    muteHttpExceptions: true
  });
  assertFirebaseOk_(res, 'GET ' + path);
  var text = res.getContentText();
  return text ? JSON.parse(text) : null;
}

function fbPut_(path, data) {
  var url = FIREBASE_URL + '/' + path + '.json?auth=' + FIREBASE_SECRET + '&print=silent';
  var res = UrlFetchApp.fetch(url, {
    method: 'put',
    contentType: 'application/json',
    payload: JSON.stringify(data),
    muteHttpExceptions: true
  });
  assertFirebaseOk_(res, 'PUT ' + path);
  return data;
}

function fbPost_(path, data) {
  var url = FIREBASE_URL + '/' + path + '.json?auth=' + FIREBASE_SECRET;
  var res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: { 'Accept-Encoding': 'gzip' },
    payload: JSON.stringify(data),
    muteHttpExceptions: true
  });
  assertFirebaseOk_(res, 'POST ' + path);
  return JSON.parse(res.getContentText());
}

function fbPatch_(path, data) {
  var url = FIREBASE_URL + '/' + path + '.json?auth=' + FIREBASE_SECRET + '&print=silent';
  var res = UrlFetchApp.fetch(url, {
    method: 'patch',
    contentType: 'application/json',
    payload: JSON.stringify(data),
    muteHttpExceptions: true
  });
  assertFirebaseOk_(res, 'PATCH ' + path);
  return data;
}

function fbDelete_(path) {
  var url = FIREBASE_URL + '/' + path + '.json?auth=' + FIREBASE_SECRET;
  var res = UrlFetchApp.fetch(url, { method: 'delete', muteHttpExceptions: true });
  assertFirebaseOk_(res, 'DELETE ' + path);
  return { deleted: true };
}

// =============================================
// GENERIC CRUD OPERATIONS & RBAC
// =============================================

function stripSensitiveSettings_(item, currentUser) {
  if (!item || typeof item !== 'object') return item;
  if (currentUser && currentUser.role === 'admin') return item;
  var safe = {};
  for (var k in item) {
    if (k.toLowerCase().indexOf('apikey') !== -1 || k.toLowerCase().indexOf('secret') !== -1) {
      continue;
    }
    // N1: Cegah kebocoran riwayat kunci API di savedKeys ke non-admin
    if (k === 'savedKeys') {
      continue;
    }
    safe[k] = item[k];
  }
  return safe;
}

// PRF-14 & Quota Audit: Gunakan cachedFbGet_ (TTL 600s) + Adjacency Map BFS O(U)
function getAllowedUnitKerjaIds_(userUnitId) {
  if (!userUnitId) return {};
  var allUnits = cachedFbGet_(getFirebasePath_('unitKerja'), 600) || {};
  var childrenMap = {};
  for (var k in allUnits) {
    var u = allUnits[k];
    if (u && u.parentId) {
      if (!childrenMap[u.parentId]) childrenMap[u.parentId] = [];
      childrenMap[u.parentId].push(k);
    }
  }
  var allowed = {};
  allowed[userUnitId] = true;
  var queue = [userUnitId];
  while (queue.length > 0) {
    var curr = queue.shift();
    var children = childrenMap[curr] || [];
    for (var i = 0; i < children.length; i++) {
      var childId = children[i];
      if (!allowed[childId]) {
        allowed[childId] = true;
        queue.push(childId);
      }
    }
  }
  return allowed;
}

// Lookup jabatan O(1) dari cache master jabatan sebelum fallback ke readRecord_
function getCachedJabatanById_(jabatanId) {
  if (!jabatanId) return null;
  var allJab = cachedFbGet_(getFirebasePath_('jabatan'), 300);
  if (allJab && allJab[jabatanId]) {
    var found = allJab[jabatanId];
    found.id = jabatanId;
    return found;
  }
  return readRecord_('jabatan', jabatanId);
}

// A3 (audit 2026-10-07): daftar entitas berisi PII/security yang HANYA boleh
// dibaca admin. Operator tidak lagi bisa readAll/read/getBulkData entitas ini
// (dulu: daftar user seluruh kabupaten (NIP+email), security_logs (IP+userAgent),
// verification_logs).
var ADMIN_ONLY_READ_ENTITIES_ = ['users', 'security_logs', 'verification_logs'];

// Guard baca: blokir entitas sensitif untuk non-admin (fail-closed untuk anon).
function assertSensitiveReadPermission_(currentUser, entity) {
  if (ADMIN_ONLY_READ_ENTITIES_.indexOf(entity) === -1) return;
  if (!currentUser || currentUser.role !== 'admin') {
    throw new Error('Akses ditolak: Data ' + entity + ' hanya dapat dilihat oleh Administrator.');
  }
}

// Guard baca jabatan: operator hanya boleh membaca detail jabatan (dan ABK-
// Anjab terkait) di dalam lingkup OPD-nya. Admin bebas. Pemanggilan ini
// versi baca — dipakai untuk getJabatanFull/getHierarchy/getABK.
function assertJabatanReadAccess_(currentUser, jabatanId) {
  assertJabatanAccess_(currentUser, jabatanId);
}

function assertUnitAccess_(currentUser, targetUnitId) {
  // SEC-S1: fail-closed — user belum dikenal → tolak, bukan lolos.
  if (currentUser && currentUser.role === 'admin') return;
  if (!currentUser || !currentUser.unitKerjaId || !targetUnitId) {
    throw new Error('Akses ditolak: Anda tidak memiliki akses ke unit kerja ini.');
  }
  var allowed = getAllowedUnitKerjaIds_(currentUser.unitKerjaId);
  if (!allowed[targetUnitId]) {
    throw new Error('Akses ditolak: Anda hanya dapat mengakses data pada OPD Anda sendiri.');
  }
}

function assertJabatanAccess_(currentUser, jabatanId) {
  if (currentUser && currentUser.role === 'admin') {
    return; // Admin memiliki hak akses penuh
  }
  if (!currentUser || !jabatanId) {
    throw new Error('Akses ditolak: ID Jabatan wajib disertakan.');
  }
  var userUnitId = currentUser.unitKerjaId;
  if (!userUnitId) {
    throw new Error('Akses ditolak: Akun Anda tidak terikat pada Unit Kerja OPD mana pun.');
  }
  var targetJbt = getCachedJabatanById_(jabatanId);
  if (!targetJbt) {
    throw new Error('Akses ditolak: Jabatan tidak ditemukan.');
  }
  var allowedUnits = getAllowedUnitKerjaIds_(userUnitId);
  if (targetJbt.unitKerjaId && !allowedUnits[targetJbt.unitKerjaId]) {
    throw new Error('Akses ditolak: Anda tidak memiliki wewenang untuk mengubah data jabatan pada OPD ini.');
  }
}

// C1 (audit 2026-10-07): cegah admin menghapus akunnya sendiri (self-lockout).
// Guard di client saja tidak cukup — token masih sah sehingga aplikasi terasa
// normal lalu mati; server menolak keras di sini.
function assertNotSelfDelete_(currentUser, entity, id) {
  if (entity === 'users' && currentUser && currentUser.id && String(currentUser.id) === String(id)) {
    throw new Error('Akses ditolak: Anda tidak dapat menghapus akun Anda sendiri. Gunakan fitur nonaktifkan, atau minta Administrator lain.');
  }
}

function assertWritePermission_(currentUser, entity, id, data) {
  // 1. Entitas users dan settings WAJIB admin
  if (entity === 'users' || entity === 'settings') {
    if (!currentUser || currentUser.role !== 'admin') {
      throw new Error('Akses ditolak: Operasi pada entitas ' + entity + ' hanya dapat dilakukan oleh Administrator.');
    }
    return;
  }

  // Admin memiliki hak akses penuh
  if (!currentUser || currentUser.role === 'admin') {
    return;
  }

  // 2. Untuk role non-admin (operator): validasi pembatasan per OPD
  var userUnitId = currentUser.unitKerjaId;
  if (!userUnitId) {
    throw new Error('Akses ditolak: Akun Anda tidak terikat pada Unit Kerja OPD mana pun.');
  }

  var allowedUnits = getAllowedUnitKerjaIds_(userUnitId);

  if (entity === 'unitKerja') {
    if (id && !allowedUnits[id]) {
      throw new Error('Akses ditolak: Anda hanya dapat mengubah Unit Kerja di bawah lingkup OPD Anda.');
    }
    if (data && data.parentId && !allowedUnits[data.parentId]) {
      throw new Error('Akses ditolak: Unit Kerja induk harus berada dalam lingkup OPD Anda.');
    }
  } else if (entity === 'jabatan') {
    if (data && data.unitKerjaId && !allowedUnits[data.unitKerjaId]) {
      throw new Error('Akses ditolak: Anda tidak dapat menetapkan jabatan ke Unit Kerja di luar lingkup OPD Anda.');
    }
    if (id) {
      var targetJbt = getCachedJabatanById_(id);
      if (targetJbt && targetJbt.unitKerjaId && !allowedUnits[targetJbt.unitKerjaId]) {
        throw new Error('Akses ditolak: Jabatan ini milik OPD lain.');
      }
    }
  } else {
    // SEC-T9: baris anak (tugasPokok, abk, dst.) — cek jabatanId record lama
    // bila payload tidak menyertakannya.
    var childJabatanId = (data && data.jabatanId) || null;
    if (!childJabatanId && id) {
      var existingChild = fbGet_(getFirebasePath_(entity, id));
      childJabatanId = existingChild ? existingChild.jabatanId : null;
    }
    if (childJabatanId) {
      assertJabatanAccess_(currentUser, childJabatanId);
    }
  }
}

function createRecord_(entity, data) {
  data.createdAt = new Date().toISOString();
  data.updatedAt = new Date().toISOString();
  
  if (entity === 'unitKerja' && data.kode && data.kode.toString().trim() !== "") {
    var id = data.kode.toString().trim().replace(/[^a-zA-Z0-9_]/g, '_');
    // SEC-T10: kode unit kerja harus unik — jangan menimpa OPD lain.
    if (fbGet_(getFirebasePath_(entity, id))) {
      throw new Error('Kode unit kerja sudah dipakai. Gunakan kode lain.');
    }
    fbPut_(getFirebasePath_(entity, id), data);
    invalidateCache_(entity);
    return { id: id, data: data };
  }
  
  var result = fbPost_(getFirebasePath_(entity), data);
  invalidateCache_(entity);
  return { id: result.name, data: data };
}

function createBatchJabatans_(items, currentUser) {
  if (!items || !Array.isArray(items) || items.length === 0) {
    throw new Error("Daftar jabatan baru tidak boleh kosong.");
  }

  var patchPayload = {};
  var createdItems = [];
  var now = new Date().toISOString();

  items.forEach(function(data) {
    // A2 (audit 2026-10-07): RBAC per item — operator hanya boleh membuat jabatan
    // pada OPD dalam lingkupnya (unitKerjaId target & parent wajib lolos allowedUnits).
    assertWritePermission_(currentUser, 'jabatan', null, data);

    var newId = Utilities.getUuid();
    var record = JSON.parse(JSON.stringify(data));
    record.createdAt = now;
    record.updatedAt = now;
    patchPayload[newId] = record;

    var returnItem = JSON.parse(JSON.stringify(record));
    returnItem.id = newId;
    createdItems.push(returnItem);
  });

  fbPatch_(getFirebasePath_('jabatan'), patchPayload);
  invalidateCache_('jabatan');
  removeLargeCache_('fb_' + CURRENT_TAHUN + '_statusSummary');

  return {
    success: true,
    count: createdItems.length,
    items: createdItems
  };
}

// PRF-03: Batch import referensiJabatan dalam 1 kali fbPatch_ (menggantikan N sequential POST)
function createBatchReferensi_(items) {
  if (!items || !Array.isArray(items) || items.length === 0) {
    throw new Error("Daftar referensi jabatan tidak boleh kosong.");
  }

  var patchPayload = {};
  var createdItems = [];
  var now = new Date().toISOString();

  items.forEach(function(data) {
    if (!data || typeof data !== 'object') return;
    var newId = data.id || Utilities.getUuid();
    var record = JSON.parse(JSON.stringify(data));
    record.createdAt = now;
    record.updatedAt = now;
    patchPayload[newId] = record;

    var returnItem = JSON.parse(JSON.stringify(record));
    returnItem.id = newId;
    createdItems.push(returnItem);
  });

  if (Object.keys(patchPayload).length > 0) {
    fbPatch_(getFirebasePath_('referensiJabatan'), patchPayload);
    invalidateCache_('referensiJabatan');
  }

  return {
    success: true,
    createdCount: createdItems.length,
    count: createdItems.length,
    items: createdItems
  };
}

function readRecord_(entity, id, currentUser) {
  var record = fbGet_(getFirebasePath_(entity, id));
  if (!record) return null;
  record.id = id;
  if (entity === 'users') {
    delete record.password;
  }
  if (entity === 'settings') {
    record = stripSensitiveSettings_(record, currentUser);
  }
  return record;
}

function readAllRecords_(entity, parentId, currentUser) {
  // Gunakan cache untuk entity data master yang sering dibaca
  // TTL disesuaikan: entity yang jarang berubah di-cache lebih lama
  var cacheable = [
    'unitKerja', 'jabatan', 'users', 'settings', 'abk', 'referensiJabatan',
    'tugasPokok', 'syaratJabatan', 'kualifikasi', 'bahanKerja', 'perangkatKerja',
    'tanggungJawab', 'wewenang', 'korelasiJabatan', 'kondisiLingkungan',
    'risikoBahaya', 'prestasiKerja', 'hasilKerja', 'anomaliExclusion'
  ];
  var cacheEntityTTL = {
    'unitKerja': 600,          // 10 menit — jarang berubah
    'referensiJabatan': 1800,  // 30 menit — sangat jarang berubah
    'jabatan': 300,            // 5 menit
    'abk': 300,                // 5 menit
    'tugasPokok': 300,         // 5 menit
    'syaratJabatan': 300,      // 5 menit
    'kualifikasi': 300,        // 5 menit
    'bahanKerja': 300,         // 5 menit
    'perangkatKerja': 300,     // 5 menit
    'tanggungJawab': 300,      // 5 menit
    'wewenang': 300,           // 5 menit
    'korelasiJabatan': 300,    // 5 menit
    'kondisiLingkungan': 300,  // 5 menit
    'risikoBahaya': 300,       // 5 menit
    'prestasiKerja': 300,      // 5 menit
    'hasilKerja': 300,         // 5 menit
    'users': 300,              // 5 menit
    'settings': 300            // 5 menit
  };
  var path = getFirebasePath_(entity);
  var ttl = cacheEntityTTL[entity] || 300;
  var allData = (cacheable.indexOf(entity) !== -1)
    ? cachedFbGet_(path, ttl)
    : fbGet_(path);
  if (!allData) return [];

  var records = Object.keys(allData).map(function (key) {
    var item = allData[key];
    item.id = key;
    if (entity === 'users') {
      delete item.password;
    }
    if (entity === 'settings') {
      item = stripSensitiveSettings_(item, currentUser);
    }
    return item;
  });

  if (parentId) {
    records = records.filter(function (r) {
      return r.jabatanId === parentId || r.unitKerjaId === parentId;
    });
  }

  // Sort by nomorUrut if available (or timestamp descending if security_logs)
  records.sort(function (a, b) {
    if (entity === 'security_logs') {
      var timeA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
      var timeB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
      return timeB - timeA;
    }
    return (a.nomorUrut || 0) - (b.nomorUrut || 0);
  });

  // M4: Batasi security_logs ke 200 record terbaru
  if (entity === 'security_logs' && records.length > 200) {
    records = records.slice(0, 200);
  }

  return records;
}

function getDashboardStats_() {
  var bulk = readMultipleEntities_(['unitKerja', 'jabatan', 'abk', 'tugasPokok', 'syaratJabatan', 'kualifikasi', 'bahanKerja']);
  var unitKerjas = bulk.unitKerja || [];
  var jabatans = bulk.jabatan || [];
  var abks = bulk.abk || [];
  var tugasPokoks = bulk.tugasPokok || [];
  var syaratList = bulk.syaratJabatan || [];
  var kualifikasiList = bulk.kualifikasi || [];
  var bahanList = bulk.bahanKerja || [];

  var mainOpds = unitKerjas.filter(function (o) { return !o.parentId; });
  var subOpds = unitKerjas.filter(function (o) { return o.parentId; });

  var opdDisetujui = unitKerjas.filter(function (o) { return o.statusValidasi === 'Disetujui'; }).length;
  var opdDiajukan = unitKerjas.filter(function (o) { return o.statusValidasi === 'Diajukan'; }).length;
  var opdRevisi = unitKerjas.filter(function (o) { return o.statusValidasi === 'Revisi'; }).length;
  var opdDraft = unitKerjas.filter(function (o) { return !o.statusValidasi || o.statusValidasi === 'Draft'; }).length;

  var jpt = 0;
  var admin = 0;
  var pengawas = 0;
  var pelaksana = 0;
  var fungsional = 0;

  jabatans.forEach(function (jbt) {
    var jenis = (jbt.jenisJabatan || '').trim();
    if (jenis === 'Jabatan Pimpinan Tinggi') {
      jpt++;
    } else if (jenis === 'Administrator') {
      admin++;
    } else if (jenis === 'Pengawas') {
      pengawas++;
    } else if (jenis === 'Pelaksana') {
      pelaksana++;
    } else if (jenis.indexOf('Fungsional') === 0) {
      fungsional++;
    }
  });

  var filledMap = {};
  tugasPokoks.forEach(function(tp) { if (tp.jabatanId) filledMap[tp.jabatanId] = true; });
  syaratList.forEach(function(s) { if (s.jabatanId) filledMap[s.jabatanId] = true; });
  kualifikasiList.forEach(function(k) { if (k.jabatanId) filledMap[k.jabatanId] = true; });
  bahanList.forEach(function(b) { if (b.jabatanId) filledMap[b.jabatanId] = true; });

  var anjabSelesai = jabatans.filter(function (jbt) {
    var hasIkhtisar = jbt.ikhtisarJabatan && jbt.ikhtisarJabatan.trim().length > 5;
    return hasIkhtisar || !!filledMap[jbt.id];
  }).length;

  var abkFilledMap = {};
  abks.forEach(function(a) {
    var jId = a.jabatanId || a.id;
    if (jId) abkFilledMap[jId] = true;
  });

  return {
    totalOpdMain: mainOpds.length,
    totalOpdSub: subOpds.length,
    totalJabatan: jabatans.length,
    totalJPT: jpt,
    totalAdministrator: admin,
    totalPengawas: pengawas,
    totalPelaksana: pelaksana,
    totalFungsional: fungsional,
    opdDisetujui: opdDisetujui,
    opdDiajukan: opdDiajukan,
    opdRevisi: opdRevisi,
    opdDraft: opdDraft,
    anjabSelesai: anjabSelesai,
    abkSelesai: Object.keys(abkFilledMap).length
  };
}

function checkCycle_(entity, id, newParentId) {
  if (!newParentId || newParentId.toString().trim() === '') return;
  if (newParentId === id) {
    throw new Error("GAGAL UPDATE: Pilihan atasan tidak valid (pilihan atasan sama dengan entitas itu sendiri).");
  }

  var allData = fbGet_(getFirebasePath_(entity)) || {};
  var currentId = newParentId;
  var visited = {};
  visited[id] = true;

  while (currentId) {
    if (currentId === id) {
      throw new Error("GAGAL UPDATE: Pilihan atasan tidak valid (menyebabkan rantai hirarki melingkar / circular reference).");
    }
    if (visited[currentId]) {
      break;
    }
    visited[currentId] = true;
    var node = allData[currentId];
    currentId = node ? node.parentId : null;
  }
}

function updateRecord_(entity, id, data) {
  // C2 (audit 2026-10-07): tolak pengajuan berdasarkan status basi — operator
  // dengan UI lama tidak boleh menimpa 'Disetujui' kembali menjadi 'Diajukan'.
  if (entity === 'unitKerja' && data && data.statusValidasi === 'Diajukan') {
    var currentUnit = fbGet_(getFirebasePath_('unitKerja', id));
    if (currentUnit && currentUnit.statusValidasi === 'Disetujui') {
      throw new Error('Tidak dapat mengajukan validasi: data OPD ini sudah DISSETUJUI oleh Admin. Hubungi Admin Kabupaten bila ada perubahan.');
    }
  }
  if ((entity === 'unitKerja' || entity === 'jabatan') && data && data.parentId !== undefined) {
    checkCycle_(entity, id, data.parentId);
  }
  data.updatedAt = new Date().toISOString();
  fbPatch_(getFirebasePath_(entity, id), data);
  invalidateCache_(entity);
  if (entity === 'jabatan') {
    invalidateJabatanCache_(id);
  }
  data.id = id;
  return data;
}

function deleteRecord_(entity, id) {
  if (entity === 'unitKerja') {
    // 1. Cek sub-unit kerja di bawah unit ini
    var allUnits = fbGet_(getFirebasePath_('unitKerja')) || {};
    var childUnitCount = 0;
    Object.keys(allUnits).forEach(function(k) {
      if (allUnits[k] && allUnits[k].parentId === id) childUnitCount++;
    });
    if (childUnitCount > 0) {
      throw new Error("GAGAL HAPUS: Unit Kerja ini masih memiliki " + childUnitCount + " sub-unit di bawahnya. Hapus atau pindahkan sub-unit tersebut terlebih dahulu.");
    }

    // 2. Cek jabatan di bawah unit ini
    var allJbt = fbGet_(getFirebasePath_('jabatan')) || {};
    var childJbtCount = 0;
    Object.keys(allJbt).forEach(function(k) {
      if (allJbt[k] && allJbt[k].unitKerjaId === id) childJbtCount++;
    });
    if (childJbtCount > 0) {
      throw new Error("GAGAL HAPUS: Unit Kerja ini masih memiliki " + childJbtCount + " jabatan di bawahnya. Hapus atau pindahkan seluruh jabatan di unit ini terlebih dahulu.");
    }
  }

  if (entity === 'jabatan') {
    // 1. Cek jabatan bawahan
    var allJbt = fbGet_(getFirebasePath_('jabatan')) || {};
    var childJbtCount = 0;
    Object.keys(allJbt).forEach(function(k) {
      if (allJbt[k] && allJbt[k].parentId === id) childJbtCount++;
    });
    if (childJbtCount > 0) {
      throw new Error("GAGAL HAPUS: Jabatan ini masih memiliki " + childJbtCount + " bawahan langsung. Pindahkan atasan bawahan tersebut terlebih dahulu.");
    }

    // 2. Cascading Delete entitas anak (mencegah zombie/orphaned records di Firebase) menggunakan UrlFetchApp.fetchAll paralel
    var childEntities = [
      'kualifikasi', 'syaratJabatan', 'hasilKerja', 'prestasiKerja', 'abk',
      'tugasPokok', 'bahanKerja', 'perangkatKerja', 'tanggungJawab',
      'wewenang', 'korelasiJabatan', 'kondisiLingkungan', 'risikoBahaya'
    ];

    var baseUrl = FIREBASE_URL + '/';
    var authQuery = '.json?auth=' + FIREBASE_SECRET;

    var readRequests = childEntities.map(function(ent) {
      return {
        url: baseUrl + getFirebasePath_(ent) + authQuery,
        method: 'get',
        headers: { 'Accept-Encoding': 'gzip' },
        muteHttpExceptions: true
      };
    });

    var responses = UrlFetchApp.fetchAll(readRequests);
    var writeRequests = [];
    var entitiesToInvalidate = [];

    for (var i = 0; i < childEntities.length; i++) {
      var ent = childEntities[i];
      var res = responses[i];
      // A1 (audit 2026-10-07): fail-closed — gagal baca tabel anak menghentikan
      // delete jabatan agar tidak menghapus induk dengan sisa anak terkena zombie.
      assertFirebaseOk_(res, 'CASCADE-READ ' + ent);
      var tableData = JSON.parse(res.getContentText());
      if (tableData) {
        var patchPayload = {};
        var count = 0;
        Object.keys(tableData).forEach(function(key) {
          var item = tableData[key];
          if (item && (item.jabatanId === id || item.parentId === id)) {
            patchPayload[key] = null;
            count++;
          }
        });

        if (count > 0) {
          writeRequests.push({
            url: baseUrl + getFirebasePath_(ent) + authQuery + '&print=silent',
            method: 'patch',
            contentType: 'application/json',
            payload: JSON.stringify(patchPayload),
            muteHttpExceptions: true
          });
          entitiesToInvalidate.push(ent);
        }
      }
    }

    if (writeRequests.length > 0) {
      var cascadeWriteResponses = UrlFetchApp.fetchAll(writeRequests);
      cascadeWriteResponses.forEach(function(res, wIdx) {
        assertFirebaseOk_(res, 'CASCADE-WRITE #' + (wIdx + 1));
      });
      entitiesToInvalidate.forEach(function(ent) {
        invalidateCache_(ent);
      });
    }
  }

  fbDelete_(getFirebasePath_(entity, id));
  invalidateCache_(entity);
  if (entity === 'jabatan') {
    invalidateJabatanCache_(id);
  }
  return { id: id, deleted: true };
}

// Maintenance Utility: Cleanup orphaned child records across database
function cleanupOrphanedRecords_() {
  var allJbt = fbGet_(getFirebasePath_('jabatan')) || {};
  var validJabatanIds = {};
  Object.keys(allJbt).forEach(function(k) {
    validJabatanIds[k] = true;
  });

  var childEntities = [
    'kualifikasi', 'syaratJabatan', 'hasilKerja', 'prestasiKerja', 'abk',
    'tugasPokok', 'bahanKerja', 'perangkatKerja', 'tanggungJawab',
    'wewenang', 'korelasiJabatan', 'kondisiLingkungan', 'risikoBahaya'
  ];

  var deletedCount = 0;
  childEntities.forEach(function(ent) {
    var tableData = fbGet_(getFirebasePath_(ent));
    if (!tableData) return;

    var patchPayload = {};
    var count = 0;
    Object.keys(tableData).forEach(function(key) {
      var item = tableData[key];
      var jId = item ? (item.jabatanId || item.parentId) : null;
      if (jId && !validJabatanIds[jId]) {
        patchPayload[key] = null;
        count++;
      }
    });

    if (count > 0) {
      fbPatch_(getFirebasePath_(ent), patchPayload);
      invalidateCache_(ent);
      deletedCount += count;
    }
  });

  return { success: true, deletedOrphans: deletedCount };
}

// Save/upsert single entity (syaratJabatan, kualifikasi, prestasiKerja, hasilKerja)
function saveSingleEntity_(entity, jabatanId, data) {
  // A5 (audit 2026-10-07): LockService wajib — pola read-then-write tanpa lock
  // membuat dua saveSingleEntity_ bersamaan menghasilkan DUPLIKAT baris tunggal
  // (dua record syaratJabatan/kualifikasi/... untuk 1 jabatan; getJabatanFull_
  // hanya memuat yang pertama ditemukan sehingga duplikat tak terlihat di UI,
  // baru muncul saat ekspor/laporan). Paritas dengan saveMultiEntity_/saveBulkAnjabData_.
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (e) {
    throw new Error("Server sibuk: Operasi penyimpan bersamaan terdeteksi. Silakan coba beberapa saat lagi.");
  }

  try {
    var path = getFirebasePath_(entity);
    // BE-T3: read-modify-write WAJIB baca RTDB segar di dalam lock — cache 300s
    // bisa tidak memuat baris yang baru ditambahkan pengguna lain (duplikat permanen).
    var allData = fbGet_(path);
    var existingId = null;

    if (allData) {
      var keys = Object.keys(allData);
      for (var i = 0; i < keys.length; i++) {
        if (allData[keys[i]] && allData[keys[i]].jabatanId === jabatanId) {
          existingId = keys[i];
          break;
        }
      }
    }

    data.jabatanId = jabatanId;
    invalidateJabatanCache_(jabatanId);

    var result;
    if (existingId) {
      data.updatedAt = new Date().toISOString();
      fbPatch_(getFirebasePath_(entity, existingId), data);
      data.id = existingId;
      result = data;
    } else {
      data.createdAt = new Date().toISOString();
      data.updatedAt = new Date().toISOString();
      var postRes = fbPost_(path, data);
      result = { id: postRes.name, data: data };
    }
    // BE-T3: jangan menulis cache dari snapshot; cukup invalidasi.
    invalidateCache_(entity);
    return result;
  } finally {
    try { lock.releaseLock(); } catch (eRel) {}
  }
}

// Save multi-row entities (tugasPokok, bahanKerja, perangkatKerja, korelasiJabatan, etc.)
function saveMultiEntity_(entity, parentId, rows) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (e) {
    throw new Error("Server sibuk: Operasi penyimpan bersamaan terdeteksi. Silakan coba beberapa saat lagi.");
  }

  try {
    var path = getFirebasePath_(entity);
    // BE-T3: read-modify-write WAJIB baca RTDB segar di dalam lock (bukan cache):
    // baris dari pengguna lain dalam 5 menit terakhir tidak boleh tidak terlihat,
    // kalau tidak akan jadi duplikat permanen.
    var allData = fbGet_(path);
    var patchPayload = {};
    var preservedIds = [];

    // 1. Mark existing records with matching jabatanId for deletion
    if (allData) {
      var keys = Object.keys(allData);
      for (var i = 0; i < keys.length; i++) {
        if (allData[keys[i]] && allData[keys[i]].jabatanId === parentId) {
          patchPayload[keys[i]] = null;
        }
      }
    }

    // 2. Rebuild rows: pertahankan id lama bila klien mengirim id yang cocok,
    //    agar id & createdAt tidak berubah tiap simpan (BE-T3).
    if (rows && Array.isArray(rows)) {
      var leftoverKeys = {};
      if (allData) {
        var lKeys = Object.keys(allData);
        for (var j = 0; j < lKeys.length; j++) {
          var lRow = allData[lKeys[j]];
          if (lRow && lRow.jabatanId === parentId) {
            leftoverKeys[lKeys[j]] = lRow;
          }
        }
      }
      rows.forEach(function (row) {
        var newId = null;
        var oldRow = null;
        if (row && row.id && leftoverKeys[row.id]) {
          newId = row.id;
          oldRow = leftoverKeys[newId];
          delete leftoverKeys[newId];
        } else {
          var remaining = Object.keys(leftoverKeys);
          if (remaining.length > 0) {
            newId = remaining[0];
            oldRow = leftoverKeys[newId];
            delete leftoverKeys[newId];
          }
        }
        var cleanRow = Object.assign({}, row);
        delete cleanRow.id;
        cleanRow.jabatanId = parentId;
        if (oldRow && oldRow.createdAt) {
          cleanRow.createdAt = oldRow.createdAt; // pertahankan createdAt lama
        } else {
          cleanRow.createdAt = new Date().toISOString();
        }
        if (!newId) newId = 'row_' + new Date().getTime() + '_' + Math.random().toString(36).substr(2, 9);
        cleanRow.updatedAt = new Date().toISOString();
        patchPayload[newId] = cleanRow;
        preservedIds.push(newId);
      });
    }

    // 3. Perform atomic patch update + invalidasi cache (BE-T3: jangan tulis snapshot basi).
    fbPatch_(path, patchPayload);
    invalidateCache_(entity);
    invalidateJabatanCache_(parentId);
    return { success: true, count: rows ? rows.length : 0 };
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}

// Batch update urutan property without mutating/recreating items
// A6 (audit 2026-10-07): wajib cek kepemilikan — operator hanya boleh
// mengurutkan baris milik jabatan pada OPD yang diizinkan baginya;
// baris tak dikenal / tanpa jabatanId ditolak (fail-closed), bukan diabaikan.
function updateUrutanBatch_(currentUser, entity, updates) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (e) {
    throw new Error("Server sibuk: Operasi penyimpanan bersamaan terdeteksi. Silakan coba beberapa saat lagi.");
  }

  try {
    var basePath = getFirebasePath_(entity);
    var allRecords = fbGet_(basePath) || {};
    var patchPayload = {};
    var now = new Date().toISOString();
    var assertedJabatanIds = {};

    if (updates && Array.isArray(updates)) {
      updates.forEach(function (item) {
        if (item && item.id && typeof item.urutan === 'number') {
          var rec = allRecords[item.id];
          if (!rec) {
            throw new Error('Urutan gagal: baris "' + item.id + '" tidak ditemukan pada ' + entity + '.');
          }
          if (entity === 'unitKerja') {
            assertWritePermission_(currentUser, 'unitKerja', item.id, null);
          } else {
            var ownerJabatanId = (entity === 'jabatan') ? item.id : rec.jabatanId;
            if (!ownerJabatanId) {
              throw new Error('Akses ditolak: baris "' + item.id + '" tidak terikat pada jabatan mana pun.');
            }
            if (!assertedJabatanIds[ownerJabatanId]) {
              assertJabatanAccess_(currentUser, ownerJabatanId);
              assertedJabatanIds[ownerJabatanId] = true;
            }
          }
          patchPayload[item.id + '/urutan'] = item.urutan;
          patchPayload[item.id + '/updatedAt'] = now;
        }
      });
    }

    if (Object.keys(patchPayload).length > 0) {
      fbPatch_(basePath, patchPayload);
    }
    invalidateCache_(entity);
    return { success: true, count: updates ? updates.length : 0 };
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}

// Ubah kelas jabatan banyak record sekaligus (paritas Homeserver
// updateKelasJabatanBatch). Seluruh input divalidasi dan SEMUA record
// diotorisasi sebelum satu pun ditulis, sehingga kegagalan di tengah tidak
// meninggalkan tulisan parsial.
function updateKelasJabatanBatch_(currentUser, payload) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
  } catch (e) {
    throw new Error("Server sibuk: Operasi penyimpanan bersamaan terdeteksi. Silakan coba beberapa saat lagi.");
  }

  try {
    var data = payload || {};
    var ids = Array.isArray(data.ids) ? data.ids : [];
    var kelasJabatan = data.kelasJabatan;

    if (ids.length === 0) {
      throw new Error('Daftar jabatan yang dipilih kosong.');
    }
    if (ids.length > 10000) {
      throw new Error('Maksimal 10.000 jabatan per perubahan.');
    }

    var seenIds = Object.create(null);
    for (var i = 0; i < ids.length; i++) {
      var rawId = ids[i];
      if (typeof rawId !== 'string' || rawId.trim() === '' ||
          !SAFE_JABATAN_ID_RE_.test(rawId) || RESERVED_DB_KEYS_[rawId]) {
        throw new Error('ID jabatan tidak valid.');
      }
    }
    for (var d = 0; d < ids.length; d++) {
      if (seenIds[ids[d]]) {
        throw new Error('Daftar jabatan mengandung ID duplikat.');
      }
      seenIds[ids[d]] = true;
    }

    if (typeof kelasJabatan !== 'number' || !isFinite(kelasJabatan) ||
        Math.floor(kelasJabatan) !== kelasJabatan || kelasJabatan < 1 || kelasJabatan > 17) {
      throw new Error('Kelas jabatan harus bilangan bulat 1–17.');
    }

    var path = getFirebasePath_('jabatan');
    var allRecords = fbGet_(path) || {};

    // Otorisasi: peta unit yang diizinkan dihitung SEKALI di luar loop. Panggilan
    // assertUnitAccess_ per record akan mengulang pembacaan cache + parse seluruh
    // unitKerja + BFS untuk setiap ID (mahal pada batas 10.000 ID). Pesan galat
    // dipertahankan sama persis dengan assertUnitAccess_ (fail-closed).
    var isAdmin = !!(currentUser && currentUser.role === 'admin');
    var allowedUnits = null;
    if (!isAdmin) {
      allowedUnits = (currentUser && currentUser.unitKerjaId)
        ? getAllowedUnitKerjaIds_(currentUser.unitKerjaId)
        : null;
    }

    // Verifikasi SEMUA ID + otorisasi SEMUA record sebelum menulis.
    for (var j = 0; j < ids.length; j++) {
      var id = ids[j];
      var rec = allRecords[id];
      if (!Object.prototype.hasOwnProperty.call(allRecords, id) || !rec) {
        throw new Error('Jabatan dengan ID ' + id + ' tidak ditemukan.');
      }
      if (!isAdmin) {
        if (!allowedUnits || !rec.unitKerjaId) {
          throw new Error('Akses ditolak: Anda tidak memiliki akses ke unit kerja ini.');
        }
        if (!allowedUnits[rec.unitKerjaId]) {
          throw new Error('Akses ditolak: Anda hanya dapat mengakses data pada OPD Anda sendiri.');
        }
      }
    }

    var now = new Date().toISOString();
    var patchPayload = Object.create(null);
    for (var k = 0; k < ids.length; k++) {
      patchPayload[ids[k]] = { kelasJabatan: kelasJabatan, updatedAt: now };
    }
    fbPatch_(path, patchPayload);

    invalidateCache_('jabatan');
    removeLargeCache_('fb_' + CURRENT_TAHUN + '_statusSummary');
    bumpJabatanCacheEpoch_();

    return { success: true, count: ids.length, kelasJabatan: kelasJabatan, updatedIds: ids };
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}


// Save all Anjab/ABK draft data in bulk (1 parallel read + 1 parallel write)
function saveBulkAnjabData_(parentId, payload) {
  if (!payload) return { success: false, error: 'Payload data kosong' };

  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
  } catch (e) {
    throw new Error("Server sibuk: Operasi penyimpan massal bersamaan terdeteksi. Silakan coba beberapa saat lagi.");
  }

  try {
    var singleEntities = ['kualifikasi', 'syaratJabatan', 'hasilKerja', 'prestasiKerja'];
    var multiEntities = ['tugasPokok', 'bahanKerja', 'perangkatKerja', 'tanggungJawab', 'wewenang', 'korelasiJabatan', 'kondisiLingkungan', 'risikoBahaya'];
    var allEntities = singleEntities.concat(multiEntities);

    var baseUrl = FIREBASE_URL + '/';
    var authQuery = '.json?auth=' + FIREBASE_SECRET;

    // 1. Cek GAS CacheService terlebih dahulu; hanya fetch ke RTDB untuk tabel yang cache-miss!
    var currentData = {};
    var missEntities = [];
    var readRequests = [];
    allEntities.forEach(function(ent) {
      var p = getFirebasePath_(ent);
      var cKey = 'fb_' + p.replace(/\//g, '_');
      var cached = getLargeCache_(cKey);
      if (cached !== null && cached !== undefined) {
        currentData[ent] = cached;
      } else {
        missEntities.push(ent);
        readRequests.push({
          url: baseUrl + p + authQuery,
          method: 'get',
          headers: { 'Accept-Encoding': 'gzip' },
          muteHttpExceptions: true
        });
      }
    });

    if (readRequests.length > 0) {
      var readResponses = UrlFetchApp.fetchAll(readRequests);
      // A1 (audit 2026-10-07): fail-closed — HTTP gagal menghentikan seluruh saveBulk
      missEntities.forEach(function(ent, index) {
        assertFirebaseOk_(readResponses[index], 'BULK-READ ' + ent);
        currentData[ent] = JSON.parse(readResponses[index].getContentText()) || {};
      });
    }

    // 2. Prepare parallel write requests
    var writeRequests = [];

    // 2.1. Update Jabatan (ikhtisarJabatan)
    if (payload.jabatan) {
      payload.jabatan.updatedAt = new Date().toISOString();
      writeRequests.push({
        url: baseUrl + getFirebasePath_('jabatan', parentId) + authQuery + '&print=silent',
        method: 'patch',
        contentType: 'application/json',
        payload: JSON.stringify(payload.jabatan),
        muteHttpExceptions: true
      });
    }

    // 2.2. Single Entities
    singleEntities.forEach(function(ent) {
      if (payload[ent]) {
        var itemData = payload[ent];
        itemData.jabatanId = parentId;

        // Reset bersih (laporan 2026-10-07): payload single-entity TANPA konten
        // (mis. hasil "Reset Isian") berarti HAPUS record lama — jangan tulis
        // record kosong yang tetap dihitung "terisi" oleh statistik Anjab.
        if (!anjabRowHasContent_(itemData)) {
          var emptyDelId = null;
          var emptyTable = currentData[ent];
          if (emptyTable) {
            var emptyKeys = Object.keys(emptyTable);
            for (var ed = 0; ed < emptyKeys.length; ed++) {
              if (emptyTable[emptyKeys[ed]] && emptyTable[emptyKeys[ed]].jabatanId === parentId) { emptyDelId = emptyKeys[ed]; break; }
            }
          }
          if (emptyDelId) {
            var emptyPatch = {};
            emptyPatch[emptyDelId] = null;
            if (currentData[ent]) delete currentData[ent][emptyDelId];
            writeRequests.push({
              url: baseUrl + getFirebasePath_(ent) + authQuery + '&print=silent',
              method: 'patch',
              contentType: 'application/json',
              payload: JSON.stringify(emptyPatch),
              muteHttpExceptions: true
            });
          }
          return;
        }

        var existingId = null;
        var tableData = currentData[ent];
        if (tableData) {
          var keys = Object.keys(tableData);
          for (var i = 0; i < keys.length; i++) {
            if (tableData[keys[i]] && tableData[keys[i]].jabatanId === parentId) {
              existingId = keys[i];
              break;
            }
          }
        }

        if (existingId) {
          itemData.updatedAt = new Date().toISOString();
          if (currentData[ent]) {
            currentData[ent][existingId] = Object.assign({}, currentData[ent][existingId] || {}, itemData);
          }
          writeRequests.push({
            url: baseUrl + getFirebasePath_(ent, existingId) + authQuery + '&print=silent',
            method: 'patch',
            contentType: 'application/json',
            payload: JSON.stringify(itemData),
            muteHttpExceptions: true
          });
        } else {
          var newSingleId = 'row_' + new Date().getTime() + '_' + Math.random().toString(36).substr(2, 9);
          itemData.createdAt = new Date().toISOString();
          itemData.updatedAt = new Date().toISOString();
          var singlePatch = {};
          singlePatch[newSingleId] = itemData;
          if (!currentData[ent]) currentData[ent] = {};
          currentData[ent][newSingleId] = Object.assign({}, itemData, { id: newSingleId });
          writeRequests.push({
            url: baseUrl + getFirebasePath_(ent) + authQuery + '&print=silent',
            method: 'patch',
            contentType: 'application/json',
            payload: JSON.stringify(singlePatch),
            muteHttpExceptions: true
          });
        }
      }
    });

    // 2.3. Multi Entities
    multiEntities.forEach(function(ent) {
      if (payload[ent]) {
        var newRows = payload[ent];
        var patchPayload = {};

        // Mark existing ones for deletion
        var tableData = currentData[ent];
        if (tableData) {
          var keys = Object.keys(tableData);
          for (var i = 0; i < keys.length; i++) {
            if (tableData[keys[i]] && tableData[keys[i]].jabatanId === parentId) {
              patchPayload[keys[i]] = null;
              delete tableData[keys[i]];
            }
          }
        }

        // Add new rows
        if (newRows && Array.isArray(newRows)) {
          newRows.forEach(function(row) {
            delete row.id;
            var newId = 'row_' + new Date().getTime() + '_' + Math.random().toString(36).substr(2, 9);
            row.jabatanId = parentId;
            row.createdAt = new Date().toISOString();
            row.updatedAt = new Date().toISOString();
            patchPayload[newId] = row;
            if (!currentData[ent]) currentData[ent] = {};
            currentData[ent][newId] = Object.assign({}, row, { id: newId });
          });
        }

        writeRequests.push({
          url: baseUrl + getFirebasePath_(ent) + authQuery + '&print=silent',
          method: 'patch',
          contentType: 'application/json',
          payload: JSON.stringify(patchPayload),
          muteHttpExceptions: true
        });
      }
    });

    // 3. Execute all write requests in parallel
    if (writeRequests.length > 0) {
      var writeResponses = UrlFetchApp.fetchAll(writeRequests);
      writeResponses.forEach(function(res, wIdx) {
        assertFirebaseOk_(res, 'BULK-WRITE #' + (wIdx + 1));
      });
    }

    // 4. Write-Through Cache: perbarui cache secara in-place agar tidak menyebabkan cache stampede
    if (payload.jabatan) {
      var jabPath = getFirebasePath_('jabatan');
      var jabCacheKey = 'fb_' + jabPath.replace(/\//g, '_');
      var cachedJabs = getLargeCache_(jabCacheKey);
      if (cachedJabs && cachedJabs[parentId]) {
        cachedJabs[parentId] = Object.assign({}, cachedJabs[parentId], payload.jabatan);
        putLargeCache_(jabCacheKey, cachedJabs, 300);
      } else {
        invalidateCache_('jabatan');
      }
    }
    allEntities.forEach(function(ent) {
      if (payload[ent] !== undefined && currentData[ent]) {
        var p = getFirebasePath_(ent);
        var cKey = 'fb_' + p.replace(/\//g, '_');
        putLargeCache_(cKey, currentData[ent], 300);
      }
    });
    invalidateJabatanCache_(parentId);

    return { success: true, requestCount: writeRequests.length };
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}



// =============================================
// SPECIALIZED QUERIES
// =============================================

function getJabatanByUnit_(unitId) {
  var allJabatan = cachedFbGet_(getFirebasePath_('jabatan'), 300);
  if (!allJabatan) return [];
  // FE-T15: laporan per OPD harus mencakup sub-unit (seluruh turunan OPD).
  var allowedUnits = getAllowedUnitKerjaIds_(unitId);

  return Object.keys(allJabatan)
    .map(function (key) {
      var j = allJabatan[key];
      j.id = key;
      return j;
    })
    .filter(function (j) {
      return allowedUnits[j.unitKerjaId] === true;
    })
    .sort(function (a, b) {
      return (a.level || 0) - (b.level || 0);
    });
}

function getJabatanFull_(jabatanId) {
  if (!jabatanId) return null;
  var cacheKey = getJabatanFullCacheKey_(jabatanId);
  var cached = getLargeCache_(cacheKey);
  if (cached !== null && cached !== undefined) {
    return cached;
  }

  var multiEntities = [
    'tugasPokok', 'bahanKerja', 'perangkatKerja',
    'tanggungJawab', 'wewenang', 'korelasiJabatan',
    'kondisiLingkungan', 'risikoBahaya'
  ];
  var singleEntities = ['syaratJabatan', 'kualifikasi', 'prestasiKerja', 'hasilKerja'];
  var allReqEntities = ['jabatan'].concat(multiEntities).concat(singleEntities);

  var bulk = readMultipleEntities_(allReqEntities);
  var jabatans = bulk.jabatan || [];
  var jabatan = null;
  for (var i = 0; i < jabatans.length; i++) {
    if (jabatans[i].id === jabatanId) {
      jabatan = JSON.parse(JSON.stringify(jabatans[i]));
      break;
    }
  }
  if (!jabatan) return null;

  multiEntities.forEach(function(ent) {
    var items = bulk[ent] || [];
    jabatan[ent] = items
      .filter(function(item) { return item.jabatanId === jabatanId; })
      .sort(function(a, b) { return (a.nomorUrut || 0) - (b.nomorUrut || 0); });
  });

  singleEntities.forEach(function(ent) {
    var items = bulk[ent] || [];
    var found = null;
    for (var j = 0; j < items.length; j++) {
      if (items[j].jabatanId === jabatanId) {
        found = items[j];
        break;
      }
    }
    jabatan[ent] = found;
  });

  // Get hierarchy auto-fill in memory
  var allJabatanMap = {};
  jabatans.forEach(function(j) { allJabatanMap[j.id] = j; });
  jabatan.hierarchy = getJabatanHierarchy_(jabatanId, allJabatanMap);

  putLargeCache_(cacheKey, jabatan, 300);

  return jabatan;
}

function getJabatanHierarchy_(jabatanId, allJabatanMap) {
  var hierarchy = {
    jptUtama: '', jptMadya: '', jptPratama: '',
    administrator: '', pengawas: '', pelaksana: '',
    jabatanFungsional: ''
  };

  var currentId = jabatanId;
  var visited = {};

  if (!allJabatanMap) {
    allJabatanMap = cachedFbGet_(getFirebasePath_('jabatan'), 300) || {};
  }

  while (currentId && !visited[currentId]) {
    visited[currentId] = true;
    var current = allJabatanMap[currentId];
    if (!current) break;

    var jenis = (current.jenisJabatan || '').toLowerCase();
    if (jenis === 'jpt utama') hierarchy.jptUtama = current.namaJabatan;
    else if (jenis === 'jpt madya') hierarchy.jptMadya = current.namaJabatan;
    else if (jenis === 'jpt pratama') hierarchy.jptPratama = current.namaJabatan;
    else if (jenis === 'administrator') hierarchy.administrator = current.namaJabatan;
    else if (jenis === 'pengawas') hierarchy.pengawas = current.namaJabatan;
    else if (jenis === 'pelaksana') hierarchy.pelaksana = current.namaJabatan;
    else if (jenis === 'fungsional') hierarchy.jabatanFungsional = current.namaJabatan;

    currentId = current.parentId || null;
  }

  return hierarchy;
}

// =============================================
// AUTHENTICATION & USER MANAGEMENT
// =============================================

function hashPasswordOld_(password) {
  var signature = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, password);
  var hexString = '';
  for (var i = 0; i < signature.length; i++) {
    var byte = signature[i];
    if (byte < 0) byte += 256;
    var byteStr = byte.toString(16);
    if (byteStr.length == 1) byteStr = '0' + byteStr;
    hexString += byteStr;
  }
  return hexString;
}

// ARC-F3: pepper hash password dipisah dari API_SECRET agar rotasi API_SECRET
// tidak mengunci akun. Wajib terisi (fail-closed) sebelum user login.
function getPasswordPepper_() {
  var pepper = PropertiesService.getScriptProperties().getProperty('PASSWORD_PEPPER');
  if (!pepper || !String(pepper).trim()) {
    throw new Error('PASSWORD_PEPPER belum dikonfigurasi di Script Properties.');
  }
  return String(pepper).trim();
}

// v1: hash deterministik lama (salt = username:API_SECRET) — hanya untuk verifikasi.
function hashPasswordV1_(password, username) {
  var salt = (username || '') + ':' + getApiSecret_();
  return computeHmacHex_(password, salt);
}

// v2: v2$<salt32hex>$<hmac64hex>, key = salt:username:PASSWORD_PEPPER.
function hashPasswordWithSalt_(password, username, salt) {
  var key = salt + ':' + (username || '') + ':' + getPasswordPepper_();
  return 'v2$' + salt + '$' + computeHmacHex_(password, key);
}

function hashPassword_(password, username) {
  var salt = Utilities.getUuid().replace(/-/g, '');
  return hashPasswordWithSalt_(password, username, salt);
}

function verifyPassword_(password, username, stored) {
  var value = String(stored || '');
  if (!value) return { valid: false, needsRehash: false };
  if (value.indexOf('v2$') === 0) {
    var parts = value.split('$');
    if (parts.length !== 3) return { valid: false, needsRehash: false };
    return { valid: constantTimeEqual_(hashPasswordWithSalt_(password, username, parts[1]), value), needsRehash: false };
  }
  if (constantTimeEqual_(hashPasswordV1_(password, username), value)) return { valid: true, needsRehash: true };
  if (constantTimeEqual_(hashPasswordOld_(password), value)) return { valid: true, needsRehash: true };
  return { valid: false, needsRehash: false };
}

// A10 (audit 2026-10-07): rotasi security_logs — node dijaga tetap kecil agar
// tidak tumbuh tanpa batas (dulu: dibatasi hanya saat DIBACA). Sisakan
// SECURITY_LOGS_PRUNE_TO_ entri terbaru; fail-safe (kegagalan rotasi tidak
// pernah mengganggu alur utama).
var SECURITY_LOGS_MAX_KEEP_ = 500;
var SECURITY_LOGS_PRUNE_TO_ = 400;

function rotateSecurityLogs_() {
  try {
    // Jika dipanggil dalam frekuensi tinggi di produksi, throttle pengecekan penuh
    // menggunakan penanda di scriptCache_ selama 60 detik kecuali belum ada di cache
    var countHintStr = scriptCache_.get('sec_logs_count_hint');
    if (countHintStr) {
      var countHint = parseInt(countHintStr, 10);
      if (!isNaN(countHint) && countHint < SECURITY_LOGS_MAX_KEEP_) {
        scriptCache_.put('sec_logs_count_hint', String(countHint + 1), 60);
        return;
      }
    }

    var all = fbGet_('security_logs') || {};
    var keys = Object.keys(all);
    if (keys.length <= SECURITY_LOGS_MAX_KEEP_) {
      scriptCache_.put('sec_logs_count_hint', String(keys.length), 60);
      return;
    }
    keys.sort(function (a, b) {
      var ta = (all[a] && all[a].timestamp) ? String(all[a].timestamp) : '';
      var tb = (all[b] && all[b].timestamp) ? String(all[b].timestamp) : '';
      return ta < tb ? -1 : (ta > tb ? 1 : 0);
    });
    var overflow = keys.length - SECURITY_LOGS_PRUNE_TO_;
    var del = {};
    for (var i = 0; i < overflow; i++) del[keys[i]] = null;
    if (overflow > 0) fbPatch_('security_logs', del);
    scriptCache_.put('sec_logs_count_hint', String(SECURITY_LOGS_PRUNE_TO_), 60);
  } catch (err) {
    try { console.error('Gagal rotasi security_logs: ' + err.message); } catch (e2) {}
  }
}

function writeSecurityLog_(username, status, reason, ip, userAgent) {
  try {
    var logData = {
      timestamp: new Date().toISOString(),
      username: username || 'unknown',
      status: status, // "SUCCESS" or "FAILED" or "BLOCKED"
      reason: reason || '',
      ip: ip || 'unknown',
      userAgent: userAgent || 'unknown'
    };
    fbPost_('security_logs', logData);
    rotateSecurityLogs_();
  } catch (err) {
    console.error("Failed to write security log: " + err.message);
  }
}

function loginUser_(data) {
  // SEC-T7: GAS tidak punya socket — IP dari klien TIDAK dipercaya untuk rate-limit.
  // Kunci rate-limit = username saja; IP hanya dicatat untuk log.
  var ip = data ? (data.ip || 'unknown') : 'unknown';
  var userAgent = data ? (data.userAgent || 'unknown') : 'unknown';
  var attemptedUser = (data && data.username) ? String(data.username).trim() : 'unknown';

  // C6: Rate-limiting login (maks 5 kali gagal / 15 menit per username)
  var attemptKey = 'login_fail_' + attemptedUser.replace(/[^a-zA-Z0-9_.-]/g, '_');
  var attemptCountStr = scriptCache_.get(attemptKey);
  var attemptCount = attemptCountStr ? parseInt(attemptCountStr, 10) : 0;
  if (attemptCount >= 5) {
    writeSecurityLog_(attemptedUser, 'BLOCKED', 'Terlalu banyak percobaan login gagal (diblokir 15 menit)', ip, userAgent);
    throw new Error("Terlalu banyak percobaan login gagal. Akun/IP ini diblokir sementara selama 15 menit demi keamanan.");
  }

  function recordFail_(reason) {
    attemptCount++;
    scriptCache_.put(attemptKey, attemptCount.toString(), 900); // 15 menit
    writeSecurityLog_(attemptedUser, 'FAILED', reason, ip, userAgent);
  }

  if (!data || !data.username || !data.password) {
    recordFail_('Username dan password wajib diisi');
    throw new Error("Username dan password wajib diisi");
  }

  var users = fbGet_('users');
  if (!users) {
    recordFail_('Database pengguna kosong');
    throw new Error("Akun tidak ditemukan. Database pengguna sistem belum dikonfigurasi.");
  }

  var foundUserId = null;
  var userKeys = Object.keys(users);
  
  for (var i = 0; i < userKeys.length; i++) {
    if (users[userKeys[i]].username === data.username) {
      foundUserId = userKeys[i];
      break;
    }
  }

  if (!foundUserId) {
    recordFail_('Username atau password salah');
    throw new Error("Username atau password salah");
  }

  var user = users[foundUserId];
  var storedPass = user.password || user.passwordHash || '';
  var check = verifyPassword_(data.password, user.username, storedPass);
  var isPasswordValid = check.valid;
  var needsRehash = check.needsRehash;

  if (!isPasswordValid) {
    recordFail_('Username atau password salah');
    throw new Error("Username atau password salah");
  }

  if (user.isActive === false) {
    recordFail_('Akun telah dinonaktifkan');
    throw new Error("Akun ini telah dinonaktifkan. Silakan hubungi Administrator.");
  }

  // Berhasil login: reset hitungan percobaan gagal
  scriptCache_.remove(attemptKey);

  // Jika password masih memakai hashing lama tanpa salt, otomatis upgrade ke salted HMAC
  if (needsRehash) {
    try {
      fbPatch_('users/' + foundUserId, { password: hashPassword_(data.password, user.username), passwordHash: null, updatedAt: new Date().toISOString() });
      invalidateCache_('users');
    } catch (rehashErr) {
      Logger.log('Gagal migrasi hash password: ' + rehashErr.message);
    }
  }

  var token = generateAuthToken_(user.username);

  // Return user data without password
  var safeUser = {
    id: foundUserId,
    username: user.username,
    namaLengkap: user.namaLengkap,
    email: user.email || "",
    sptAdminNama: user.sptAdminNama || "",
    sptAdminNip: user.sptAdminNip || "",
    role: user.role,
    unitKerjaId: user.unitKerjaId,
    isActive: user.isActive
  };

  writeSecurityLog_(user.username, 'SUCCESS', 'Login berhasil', ip, userAgent);
  return { token: token, user: safeUser };
}

// C2: Manual bootstrap initial admin function (hanya dapat dijalankan via GAS editor jika node users kosong)
function bootstrapInitialAdmin_() {
  var users = fbGet_('users');
  if (users && Object.keys(users).length > 0) {
    throw new Error("Bootstrap ditolak: Node users sudah berisi akun.");
  }
  var initialAdmin = {
    username: 'admin',
    password: hashPassword_('admin', 'admin'),
    namaLengkap: 'Administrator Utama',
    role: 'admin',
    isActive: true,
    createdAt: new Date().toISOString()
  };
  var res = createRecord_('users', initialAdmin);
  Logger.log("Admin inisial berhasil dibuat: " + res.id);
  return res;
}

function createUser_(data) {
  if (!data.username || !data.password || !data.role) {
    throw new Error("Username, password, dan role wajib diisi");
  }

  var users = fbGet_('users') || {};
  
  // Check if username exists
  for (var key in users) {
    if (users[key].username === data.username) {
      throw new Error("Username sudah digunakan");
    }
  }

  var newUser = {
    username: data.username,
    password: hashPassword_(data.password, data.username),
    namaLengkap: data.namaLengkap || "",
    email: data.email || "",
    sptAdminNama: data.sptAdminNama || "",
    sptAdminNip: data.sptAdminNip || "",
    role: data.role,
    unitKerjaId: data.unitKerjaId || "",
    isActive: data.isActive !== undefined ? data.isActive : true,
    createdAt: new Date().toISOString()
  };

  var result = fbPost_('users', newUser);
  invalidateCache_('users');
  
  var safeUser = {
    id: result.name,
    username: newUser.username,
    namaLengkap: newUser.namaLengkap,
    email: newUser.email,
    sptAdminNama: newUser.sptAdminNama,
    sptAdminNip: newUser.sptAdminNip,
    role: newUser.role,
    unitKerjaId: newUser.unitKerjaId,
    isActive: newUser.isActive
  };

  return safeUser;
}

function updateUser_(currentUser, id, data) {
  var existingUser = fbGet_('users/' + id);
  if (!existingUser) throw new Error("User tidak ditemukan");

  // SEC-T5: self-update non-admin hanya boleh mengubah field aman.
  if (!currentUser || currentUser.role !== 'admin') {
    var allowed = ['nama', 'email', 'password'];
    Object.keys(data || {}).forEach(function (k) {
      if (allowed.indexOf(k) === -1) delete data[k];
    });
  }

  if (data.password) {
    data.password = hashPassword_(data.password, existingUser.username);
  }
  
  data.updatedAt = new Date().toISOString();
  
  fbPatch_('users/' + id, data);
  invalidateCache_('users');
  
  var updated = Object.assign({}, existingUser, data);
  delete updated.password;
  updated.id = id;
  
  return updated;
}

// =============================================
// INTEGRATION DENGAN SITPP (LIVE)
// =============================================

function exportForSitpp_() {
  Logger.log('[EXPORT] === exportForSitpp_ STARTED ===');
  
  var opdListByTahun = {};
  var orgMasterByTahun = {};
  
  // Daftar tahun untuk discan dan diekspor (yearly data)
  var years = ['2025', '2026', '2027', '2028', '2029', '2030'];
  var baseUrl = FIREBASE_URL + '/';
  var authQuery = '.json?auth=' + FIREBASE_SECRET;

  // PRF-05: Baca seluruh 18 path (6 tahun x 3 entitas) secara paralel dengan UrlFetchApp.fetchAll()
  var readRequests = [];
  years.forEach(function(yr) {
    ['unitKerja', 'jabatan', 'abk'].forEach(function(ent) {
      readRequests.push({
        url: baseUrl + yr + '/' + ent + authQuery,
        method: 'get',
        headers: { 'Accept-Encoding': 'gzip' },
        muteHttpExceptions: true
      });
    });
  });

  var readResponses = UrlFetchApp.fetchAll(readRequests);

  years.forEach(function(yr, yrIdx) {
    var baseIdx = yrIdx * 3;
    var resUnit = readResponses[baseIdx];
    var resJab = readResponses[baseIdx + 1];
    var resAbk = readResponses[baseIdx + 2];

    var yearlyUnit = (resUnit && resUnit.getResponseCode() === 200) ? (JSON.parse(resUnit.getContentText() || '{}') || {}) : {};
    var yearlyJab = (resJab && resJab.getResponseCode() === 200) ? (JSON.parse(resJab.getContentText() || '{}') || {}) : {};
    var yearlyABK = (resAbk && resAbk.getResponseCode() === 200) ? (JSON.parse(resAbk.getContentText() || '{}') || {}) : {};

    var unitKeys = Object.keys(yearlyUnit);
    var jabKeys = Object.keys(yearlyJab);

    if (unitKeys.length === 0 && jabKeys.length === 0) return;

    opdListByTahun[yr] = {};
    orgMasterByTahun[yr] = {};

    // Map unit.id ke opdKey (kode atau id) untuk tahun ini
    var opdIdMap = {};
    unitKeys.forEach(function(k) {
      var unit = yearlyUnit[k];
      if (unit) {
        var opdKey = (unit.kode && unit.kode.toString().trim() !== "") ? unit.kode.toString().trim() : k;
        opdIdMap[k] = opdKey;
      }
    });

    unitKeys.forEach(function(k) {
      var unit = yearlyUnit[k];
      if (unit) {
        var opdKey = opdIdMap[k];
        var parentKey = opdIdMap[unit.parentId] || unit.parentId || "";
        opdListByTahun[yr][opdKey] = {
          name: unit.nama || "",
          admin_parent_opd: parentKey,
          urutan: (typeof unit.urutan !== 'undefined' && !isNaN(Number(unit.urutan))) ? Number(unit.urutan) : (typeof unit.sortOrder !== 'undefined' && !isNaN(Number(unit.sortOrder))) ? Number(unit.sortOrder) : 0
        };
      }
    });

    jabKeys.forEach(function(k) {
      var j = yearlyJab[k];
      if (j) {
        var abkData = yearlyABK[k] || {};
        var opdKey = opdIdMap[j.unitKerjaId] || j.unitKerjaId || "";
        orgMasterByTahun[yr][k] = {
          opd_id: opdKey,
          nama_jabatan: j.namaJabatan || "",
          eselon: j.jenisJabatan || "",
          kelas: j.kelasJabatan || 1,
          parent_id: j.parentId || "",
          urutan: (typeof j.urutan !== 'undefined' && !isNaN(Number(j.urutan))) ? Number(j.urutan) : 0,
          kebutuhan_abk: abkData.totalKebutuhan || 0,
          formasi_abk: abkData.formasiPembulatan || 0
        };
      }
    });
  });

  // Log jumlah per tahun
  Object.keys(opdListByTahun).sort().forEach(function(t) {
    var opdCount = Object.keys(opdListByTahun[t]).length;
    var indukCount = 0;
    Object.keys(opdListByTahun[t]).forEach(function(k) {
      if (!opdListByTahun[t][k].admin_parent_opd) indukCount++;
    });
    var jabCount = orgMasterByTahun[t] ? Object.keys(orgMasterByTahun[t]).length : 0;
    Logger.log('[EXPORT] Tahun ' + t + ': ' + opdCount + ' OPD (' + indukCount + ' induk), ' + jabCount + ' jabatan');
  });

  var timestamp = new Date().toISOString();

  // PRF-13: Tulis paralel ke Sianjab Firebase & SiTPP Firebase menggunakan UrlFetchApp.fetchAll()
  var sianjabWriteReqs = [{
    url: baseUrl + 'sianjab_export' + authQuery + '&print=silent',
    method: 'patch',
    contentType: 'application/json',
    payload: JSON.stringify({ timestamp: timestamp }),
    muteHttpExceptions: true
  }];
  Object.keys(opdListByTahun).forEach(function(tahun) {
    sianjabWriteReqs.push({
      url: baseUrl + 'sianjab_export/opd_list/' + tahun + authQuery + '&print=silent',
      method: 'put',
      contentType: 'application/json',
      payload: JSON.stringify(opdListByTahun[tahun]),
      muteHttpExceptions: true
    });
    sianjabWriteReqs.push({
      url: baseUrl + 'sianjab_export/org_master/' + tahun + authQuery + '&print=silent',
      method: 'put',
      contentType: 'application/json',
      payload: JSON.stringify(orgMasterByTahun[tahun]),
      muteHttpExceptions: true
    });
  });
  var sianjabWriteRes = UrlFetchApp.fetchAll(sianjabWriteReqs);
  sianjabWriteRes.forEach(function(r, idx) {
    assertFirebaseOk_(r, 'EXPORT-SIANJAB #' + (idx + 1));
  });

  // Tulis ke path sianjab_export di Firebase SiTPP (LIVE) secara paralel
  var sitppUrl = SITPP_FIREBASE_URL || '';
  var sitppSecret = SITPP_SECRET || '';
  var isValidSitpp = sitppUrl && sitppUrl.indexOf('YOUR_') === -1 && sitppUrl.indexOf('http') === 0
                  && sitppSecret && sitppSecret.indexOf('YOUR_') === -1;
  if (isValidSitpp) {
    Logger.log('[SITPP] Publishing to SITPP Firebase per-year in parallel: ' + sitppUrl);
    var sitppAuthQuery = '.json?auth=' + sitppSecret + '&print=silent';
    var sitppWriteReqs = [];
    Object.keys(opdListByTahun).forEach(function(tahun) {
      sitppWriteReqs.push({
        url: sitppUrl + '/sianjab_export/opd_list/' + tahun + sitppAuthQuery,
        method: 'put',
        contentType: 'application/json',
        payload: JSON.stringify(opdListByTahun[tahun]),
        muteHttpExceptions: true
      });
      sitppWriteReqs.push({
        url: sitppUrl + '/sianjab_export/org_master/' + tahun + sitppAuthQuery,
        method: 'put',
        contentType: 'application/json',
        payload: JSON.stringify(orgMasterByTahun[tahun]),
        muteHttpExceptions: true
      });
    });
    sitppWriteReqs.push({
      url: sitppUrl + '/sianjab_export' + sitppAuthQuery,
      method: 'patch',
      contentType: 'application/json',
      payload: JSON.stringify({ timestamp: timestamp }),
      muteHttpExceptions: true
    });
    var sitppWriteRes = UrlFetchApp.fetchAll(sitppWriteReqs);
    sitppWriteRes.forEach(function(r, idx) {
      assertFirebaseOk_(r, 'EXPORT-SITPP #' + (idx + 1));
    });
    Logger.log('[SITPP] Publish result OK');
  } else {
    Logger.log('[SITPP] SKIPPED — SITPP_FIREBASE_URL or SITPP_SECRET not configured or still placeholder. URL="' + sitppUrl + '"');
  }

  // Cadangkan langsung ke SiTPP Homeserver Failover jika tersedia (Safe Mirror)
  var foUrl = PropertiesService.getScriptProperties().getProperty('SITPP_FAILOVER_URL') || 'https://falconxtra.tail56d53d.ts.net';
  var foSec = PropertiesService.getScriptProperties().getProperty('SITPP_FAILOVER_SECRET') || 'sitpp_failover_secret_2026';
  if (foUrl && foUrl.indexOf('http') === 0) {
    try {
      var foEndpoint = foUrl.replace(/\/+$/, '') + '/sianjab/sianjab_export.json?auth=' + encodeURIComponent(foSec);
      UrlFetchApp.fetch(foEndpoint, {
        method: 'put',
        contentType: 'application/json',
        payload: JSON.stringify({
          timestamp: timestamp,
          opd_list: opdListByTahun,
          org_master: orgMasterByTahun
        }),
        muteHttpExceptions: true
      });
      Logger.log('[SITPP Failover] Mirror export ke Homeserver berhasil: ' + foUrl);
    } catch (foErr) {
      Logger.log('[SITPP Failover] Homeserver unreachable (diabaikan agar publish Sianjab tetap lancar): ' + foErr);
    }
  }

  var exportData = {
    timestamp: timestamp,
    opd_list: opdListByTahun,
    org_master: orgMasterByTahun
  };

  Logger.log('[EXPORT] === exportForSitpp_ COMPLETED === timestamp=' + exportData.timestamp);
  return exportData;
}

function fbPutSitpp_(path, data) {
  var url = SITPP_FIREBASE_URL + '/' + path + '.json?auth=' + SITPP_SECRET;
  var payload = JSON.stringify(data);
  Logger.log('[SITPP] PUT ' + url.split('?')[0] + ' payload size: ' + payload.length + ' bytes');
  var res = UrlFetchApp.fetch(url, {
    method: 'put',
    contentType: 'application/json',
    payload: payload,
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  var body = res.getContentText();
  if (code < 200 || code >= 300) {
    Logger.log('[SITPP] ERROR HTTP ' + code + ': ' + body.substring(0, 500));
    throw new Error('SITPP publish gagal (HTTP ' + code + '): ' + body.substring(0, 200));
  }
  Logger.log('[SITPP] SUCCESS HTTP ' + code);
  return JSON.parse(body);
}

function fbPatchSitpp_(path, data) {
  var url = SITPP_FIREBASE_URL + '/' + path + '.json?auth=' + SITPP_SECRET;
  var payload = JSON.stringify(data);
  Logger.log('[SITPP] PATCH ' + url.split('?')[0] + ' payload size: ' + payload.length + ' bytes');
  var res = UrlFetchApp.fetch(url, {
    method: 'patch',
    contentType: 'application/json',
    payload: payload,
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  var body = res.getContentText();
  if (code < 200 || code >= 300) {
    Logger.log('[SITPP] ERROR HTTP ' + code + ': ' + body.substring(0, 500));
    throw new Error('SITPP patch gagal (HTTP ' + code + '): ' + body.substring(0, 200));
  }
  Logger.log('[SITPP] SUCCESS HTTP ' + code);
  return JSON.parse(body);
}

/**
 * DIAGNOSTIC: Jalankan manual dari GAS Editor untuk test publish ke SITPP.
 * Akan menjalankan exportForSitpp_() dan menampilkan log detail.
 */
function testPublishSitpp() {
  Logger.log('=== MANUAL PUBLISH TEST ===');
  var result = exportForSitpp_();
  Logger.log('Export timestamp: ' + result.timestamp);
  
  // Verify: baca balik dari Sianjab Firebase
  var verify = fbGet_('sianjab_export/timestamp');
  Logger.log('Verify Sianjab Firebase timestamp: ' + verify);
  
  // Verify: baca balik dari SITPP Firebase
  var sitppUrl = SITPP_FIREBASE_URL || '';
  var sitppSecret = SITPP_SECRET || '';
  if (sitppUrl && sitppUrl.indexOf('YOUR_') === -1) {
    var verifyUrl = sitppUrl + '/sianjab_export/timestamp.json?auth=' + sitppSecret;
    var res = UrlFetchApp.fetch(verifyUrl, { muteHttpExceptions: true });
    Logger.log('Verify SITPP Firebase timestamp: ' + res.getContentText());
    
    // Cek jumlah OPD di SITPP
    var opdUrl = sitppUrl + '/sianjab_export/opd_list/2026.json?auth=' + sitppSecret + '&shallow=true';
    var opdRes = UrlFetchApp.fetch(opdUrl, { muteHttpExceptions: true });
    var opdKeys = JSON.parse(opdRes.getContentText());
    if (opdKeys) {
      Logger.log('SITPP opd_list/2026 keys count: ' + Object.keys(opdKeys).length);
    }
  }
  Logger.log('=== MANUAL PUBLISH TEST SELESAI ===');
}

/**
 * DIAGNOSTIC: Jalankan manual dari GAS Editor untuk test koneksi ke SITPP.
 * Buka Execution Log setelah run untuk lihat hasilnya.
 */
function testSitppConnection() {
  var sitppUrl = SITPP_FIREBASE_URL || '';
  var sitppSecret = SITPP_SECRET || '';
  
  Logger.log('=== SITPP CONNECTION DIAGNOSTIC ===');
  Logger.log('SITPP_FIREBASE_URL = "' + sitppUrl + '"');
  Logger.log('SITPP_SECRET length = ' + sitppSecret.length + ' chars');
  Logger.log('SITPP_SECRET preview = "' + sitppSecret.substring(0, 5) + '..."');
  
  // Check placeholder
  if (sitppUrl.indexOf('YOUR_') !== -1 || sitppSecret.indexOf('YOUR_') !== -1) {
    Logger.log('❌ MASIH PLACEHOLDER! Belum diisi dengan URL/Secret yang benar.');
    return;
  }
  
  if (!sitppUrl || sitppUrl.indexOf('http') !== 0) {
    Logger.log('❌ URL tidak valid. Harus dimulai dengan https://');
    return;
  }
  
  // Test 1: Coba READ dari SITPP
  Logger.log('\n--- Test 1: READ sianjab_export dari SITPP ---');
  try {
    var readUrl = sitppUrl + '/sianjab_export.json?auth=' + sitppSecret + '&shallow=true';
    var readRes = UrlFetchApp.fetch(readUrl, { muteHttpExceptions: true });
    var readCode = readRes.getResponseCode();
    var readBody = readRes.getContentText();
    Logger.log('HTTP ' + readCode + ': ' + readBody.substring(0, 500));
    if (readCode === 200) {
      Logger.log('✅ READ berhasil');
    } else if (readCode === 401) {
      Logger.log('❌ AUTH GAGAL — SITPP_SECRET salah atau expired');
    } else if (readCode === 404) {
      Logger.log('⚠️ Path sianjab_export belum ada di SITPP (normal kalau pertama kali)');
    } else {
      Logger.log('❌ Error tidak terduga');
    }
  } catch (e) {
    Logger.log('❌ Exception: ' + e.message);
  }
  
  // Test 2: Coba WRITE kecil ke SITPP
  Logger.log('\n--- Test 2: WRITE test ke SITPP ---');
  try {
    var testData = { test: true, timestamp: new Date().toISOString(), from: 'sianjab_diagnostic' };
    var writeUrl = sitppUrl + '/sianjab_export/_diagnostic.json?auth=' + sitppSecret;
    var writeRes = UrlFetchApp.fetch(writeUrl, {
      method: 'put',
      contentType: 'application/json',
      payload: JSON.stringify(testData),
      muteHttpExceptions: true
    });
    var writeCode = writeRes.getResponseCode();
    var writeBody = writeRes.getContentText();
    Logger.log('HTTP ' + writeCode + ': ' + writeBody.substring(0, 500));
    if (writeCode === 200) {
      Logger.log('✅ WRITE berhasil — koneksi OK!');
    } else if (writeCode === 401) {
      Logger.log('❌ AUTH GAGAL — Secret tidak punya write access');
    } else if (writeCode === 403) {
      Logger.log('❌ FORBIDDEN — Security Rules SITPP menolak write dari Sianjab');
    } else {
      Logger.log('❌ Error: HTTP ' + writeCode);
    }
  } catch (e) {
    Logger.log('❌ Exception: ' + e.message);
  }
  
  // Test 3: Cek total OPD di Sianjab per tahun
  Logger.log('\n--- Test 3: Jumlah OPD di Sianjab per Tahun ---');
  var allUnit = fbGet_('unitKerja') || {};
  var unitKeys = Object.keys(allUnit);
  Logger.log('Total unit kerja (semua tahun): ' + unitKeys.length);
  
  var perTahun = {};
  unitKeys.forEach(function(key) {
    var t = allUnit[key].tahun || '(kosong)';
    if (!perTahun[t]) perTahun[t] = 0;
    perTahun[t]++;
  });
  Object.keys(perTahun).sort().forEach(function(t) {
    Logger.log('  Tahun ' + t + ': ' + perTahun[t] + ' unit');
  });
  
  // Test 4: Cek data yang sudah ada di sianjab_export
  Logger.log('\n--- Test 4: Data di sianjab_export (Sianjab Firebase) ---');
  var exportedData = fbGet_('sianjab_export') || {};
  Logger.log('timestamp: ' + (exportedData.timestamp || '(belum ada)'));
  var opdList = exportedData.opd_list || {};
  Object.keys(opdList).sort().forEach(function(t) {
    var count = Object.keys(opdList[t] || {}).length;
    Logger.log('  opd_list/' + t + ': ' + count + ' OPD');
  });
  var orgMaster = exportedData.org_master || {};
  Object.keys(orgMaster).sort().forEach(function(t) {
    var count = Object.keys(orgMaster[t] || {}).length;
    Logger.log('  org_master/' + t + ': ' + count + ' jabatan');
  });
  
  // Test 5: Cek data di SITPP Firebase
  Logger.log('\n--- Test 5: Data di sianjab_export (SITPP Firebase) ---');
  try {
    var sitppExportUrl = sitppUrl + '/sianjab_export.json?auth=' + sitppSecret;
    var sitppRes = UrlFetchApp.fetch(sitppExportUrl, { muteHttpExceptions: true });
    if (sitppRes.getResponseCode() === 200) {
      var sitppData = JSON.parse(sitppRes.getContentText()) || {};
      Logger.log('timestamp: ' + (sitppData.timestamp || '(belum ada)'));
      var sitppOpdList = sitppData.opd_list || {};
      Object.keys(sitppOpdList).sort().forEach(function(t) {
        var c = Object.keys(sitppOpdList[t] || {}).length;
        Logger.log('  opd_list/' + t + ': ' + c + ' OPD');
      });
      var sitppOrgMaster = sitppData.org_master || {};
      Object.keys(sitppOrgMaster).sort().forEach(function(t) {
        var c = Object.keys(sitppOrgMaster[t] || {}).length;
        Logger.log('  org_master/' + t + ': ' + c + ' jabatan');
      });
    } else {
      Logger.log('HTTP ' + sitppRes.getResponseCode());
    }
  } catch (e) {
    Logger.log('Error: ' + e.message);
  }
  
  Logger.log('\n=== DIAGNOSTIC SELESAI ===');
}

/**
 * DIAGNOSTIC: List semua OPD induk (tanpa parentId) dari Firebase.
 */
function listOpdInduk() {
  var rootUnit = fbGet_('unitKerja') || {};
  var yearlyUnit = fbGet_('2026/unitKerja') || {};
  
  Logger.log('Root unitKerja count: ' + Object.keys(rootUnit).length);
  Logger.log('2026/unitKerja count: ' + Object.keys(yearlyUnit).length);
  
  var rootJbt = fbGet_('jabatan') || {};
  var yearlyJbt = fbGet_('2026/jabatan') || {};
  
  Logger.log('Root jabatan count: ' + Object.keys(rootJbt).length);
  Logger.log('2026/jabatan count: ' + Object.keys(yearlyJbt).length);
  
  var keys = Object.keys(yearlyUnit);
  var induk = [];
  var sub = [];
  keys.forEach(function(key) {
    var u = yearlyUnit[key];
    var info = { id: key, nama: u.nama || '(tanpa nama)', kode: u.kode || '', parentId: u.parentId || '' };
    if (!u.parentId) {
      induk.push(info);
    } else {
      sub.push(info);
    }
  });
  
  Logger.log('\n=== 2026 OPD INDUK (' + induk.length + ') ===');
  induk.sort(function(a, b) { return a.nama.localeCompare(b.nama); });
  induk.forEach(function(u, i) {
    Logger.log((i+1) + '. ' + u.nama + ' [kode=' + u.kode + ', id=' + u.id + ']');
  });
  
  Logger.log('\n=== 2026 SUB UNIT (' + sub.length + ') ===');
  sub.sort(function(a, b) { return a.nama.localeCompare(b.nama); });
  sub.forEach(function(u, i) {
    Logger.log((i+1) + '. ' + u.nama + ' [kode=' + u.kode + ', parentId=' + u.parentId + ']');
  });
  
  // Cek apakah ada "percobaan" atau "coba" di 2026/unitKerja
  Logger.log('\n=== SEARCH: unit mengandung "coba" atau "percobaan" di 2026/unitKerja ===');
  keys.forEach(function(key) {
    var nama = (yearlyUnit[key].nama || '').toLowerCase();
    if (nama.indexOf('coba') > -1 || nama.indexOf('percobaan') > -1 || nama.indexOf('test') > -1) {
      Logger.log('FOUND: ' + yearlyUnit[key].nama + ' [id=' + key + ', parentId=' + (yearlyUnit[key].parentId || 'NONE') + ']');
    }
  });
}

// =============================================
// ANALISIS BEBAN KERJA (ABK)
// =============================================

function saveABK_(jabatanId, data) {
  if (!jabatanId) throw new Error("jabatanId wajib diisi");
  if (!data || typeof data !== 'object') throw new Error("Data ABK wajib diisi");
  data.jabatanId = jabatanId;
  data.updatedAt = new Date().toISOString();

  // B3 (audit 2026-10-07): server menghitung ulang angka final dari baris tugas
  // (sumber kebenaran) — angka kirim-an klien ditimpa. Kebutuhan = rasio waktu
  // efektif / WKE sehingga konsisten di satuan 'jam' maupun 'menit'; formasi
  // memakai batas yang sama dengan draf AI (SSOT kebijakan formasi di server).
  // Konsep TUNGGAL (keputusan pengguna): satuan waktu ABK selalu JAM dan
  // WKE fix 1250 jam/tahun. Rumus: kebutuhan per baris = waktu × volume ÷ 1250;
  // total = penjumlahan seluruh baris; formasi = pembulatan total.
  // BE-T1: TIDAK ada konversi menit otomatis — nilai > 8 jam ditolak.
  var WKE_FIX_JAM_ = 1250;
  var rows = Array.isArray(data.rows) ? data.rows : [];
  var totalWaktuEfektif = 0;
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i] || {};
    var waktuR = Number(r.waktu) || 0;
    if (waktuR > 8) {
      throw new Error('Waktu per hasil kerja maksimal 8 jam (1 hari kerja). Baris ke-' + (i + 1) + ' bernilai ' + waktuR + ' jam.');
    }
    totalWaktuEfektif += waktuR * (Number(r.volume) || 0);
  }
  data.waktuSatuan = 'jam'; // satuan tunggal
  var wke = WKE_FIX_JAM_;
  var kebutuhan = totalWaktuEfektif / wke;

  var jenis = '';
  try {
    var jbt = readRecord_('jabatan', jabatanId);
    if (jbt && jbt.jenisJabatan) jenis = jbt.jenisJabatan;
  } catch (eJ) { /* jenis tidak tersedia -> tanpa batas khusus */ }

  data.totalWaktuEfektif = totalWaktuEfektif;
  data.totalKebutuhan = kebutuhan;
  data.formasiPembulatan = applyFormasiBatasServer_(calculateFormasiPembulatanServer_(kebutuhan), jenis);

  fbPut_(getFirebasePath_('abk', jabatanId), data);
  invalidateCache_('abk');
  invalidateJabatanCache_(jabatanId);
  return { jabatanId: jabatanId, saved: true };
}

function getABK_(jabatanId) {
  if (!jabatanId) throw new Error("jabatanId wajib diisi");
  var data = fbGet_(getFirebasePath_('abk', jabatanId));
  if (!data) return null;
  data.jabatanId = jabatanId;
  return data;
}

// =============================================
// VERIFIKASI DOKUMEN (SERVER-SIDE)
// =============================================

function registerVerificationCode_(record) {
  if (!record || !record.code) throw new Error("Verification record invalid");
  var safeKey = record.code.replace(/[^a-zA-Z0-9_-]/g, '_');
  fbPut_('verification_logs/' + safeKey, record);
  return { success: true, code: record.code };
}

function checkVerificationCode_(code) {
  if (!code) return null;
  var safeKey = code.replace(/[^a-zA-Z0-9_-]/g, '_');
  var record = fbGet_('verification_logs/' + safeKey);
  // Catatan A3 (audit 2026-10-07): endpoint ini sengaja tetap publik (tanpa
  // token) karena dipakai layanan cek keabsahan dokumen oleh pihak eksternal
  // (halaman /verify). Data per kode diamkan terbatas (jenis dokumen, OPD,
  // judul, pencetak), bukan daftar isi node berisi PII; enumerasi kode dipagasi
  // oleh keacakan akhiran (BAGORMJ-YYYYMMDD-XXXXXX).
  return record || null;
}



function restoreBatchJabatans_(items) {
  if (!items || !Array.isArray(items)) {
    return { success: false, error: 'Invalid items array' };
  }
  var batchUpdates = {};
  items.forEach(function(item) {
    if (item && item.id) {
      var id = item.id;
      var patchItem = {};
      Object.keys(item).forEach(function(k) {
        if (k !== 'id') patchItem[k] = item[k];
      });
      patchItem.updatedAt = new Date().toISOString();
      batchUpdates[getFirebasePath_('jabatan', id)] = patchItem;
    }
  });
  if (Object.keys(batchUpdates).length > 0) {
    fbPatch_('', batchUpdates);
    invalidateCache_('jabatan');
  }
  return { success: true, count: Object.keys(batchUpdates).length };
}

function restoreBatchEntities_(entity, items) {
  if (!items || !Array.isArray(items) || !entity) {
    return { success: false, error: 'Invalid parameters' };
  }
  var allowedEntities = [
    'unitKerja', 'jabatan', 'referensiJabatan', 'abk',
    'kualifikasi', 'syaratJabatan', 'hasilKerja', 'prestasiKerja',
    'tugasPokok', 'bahanKerja', 'perangkatKerja', 'tanggungJawab',
    'wewenang', 'korelasiJabatan', 'kondisiLingkungan', 'risikoBahaya'
  ];
  if (allowedEntities.indexOf(entity) === -1) {
    throw new Error('Akses ditolak: Pemulihan batch tidak diizinkan untuk entitas ' + entity);
  }
  var batchUpdates = {};
  items.forEach(function(item) {
    if (item && item.id) {
      var id = item.id;
      var patchItem = {};
      Object.keys(item).forEach(function(k) {
        if (k !== 'id') patchItem[k] = item[k];
      });
      patchItem.updatedAt = new Date().toISOString();
      batchUpdates[getFirebasePath_(entity, id)] = patchItem;
    }
  });
  if (Object.keys(batchUpdates).length > 0) {
    fbPatch_('', batchUpdates);
    invalidateCache_(entity);
  }
  return { success: true, count: Object.keys(batchUpdates).length };
}


function autoRegisterOperator_(data) {
  // Security Token Check (Fail-closed)
  var EXPECTED_TOKEN = PropertiesService.getScriptProperties().getProperty('INTEGRATION_TOKEN') || "";
  if (!EXPECTED_TOKEN || EXPECTED_TOKEN === "YOUR_INTEGRATION_TOKEN") {
    throw new Error("INTEGRATION_TOKEN belum dikonfigurasi di server.");
  }
  if (!data || data.token !== EXPECTED_TOKEN) {
    throw new Error("Token keamanan tidak valid");
  }

  if (!data.nip || !data.nama) {
    throw new Error("NIP dan nama wajib diisi");
  }

  var username = String(data.nip).trim();
  
  // 1. Resolve unitKerjaId by opdName
  // A7 (audit 2026-10-07): pencocokan diperketat agar akun operator tidak
  // terikat ke OPD yang salah — urutan prioritas:
  //   (a) persis setelah normalisasi (harus unik),
  //   (b) kode OPD bila integrasi mengirim data.opdKode,
  //   (c) fallback substring HANYA bila tepat 1 kandidat.
  // Bila 0 kandidat atau ambigu -> akun dibuat TANPA unit kerja
  // (dapat diikat manual oleh admin) + catatan di pesan respons.
  var unitKerjaId = "";
  var opdMatchNote = "";
  if (data.opdName) {
    var allUnit = fbGet_('unitKerja') || {};
    var targetNorm = normalizeOpdName_(data.opdName);

    if (targetNorm) {
      // (a) Kecocokan persis setelah normalisasi
      var exactKeys = [];
      for (var key in allUnit) {
        if (normalizeOpdName_(allUnit[key].nama) === targetNorm) exactKeys.push(key);
      }
      if (exactKeys.length === 1) {
        unitKerjaId = exactKeys[0];
      } else if (exactKeys.length > 1) {
        opdMatchNote = "OPD '" + data.opdName + "' cocok dengan " + exactKeys.length + " unit kerja berbeda";
      }

      // (b) Kecocokan berdasarkan kode OPD
      if (!unitKerjaId && !opdMatchNote && data.opdKode) {
        var targetKode = String(data.opdKode).trim();
        for (var keyK in allUnit) {
          if (allUnit[keyK].kode && String(allUnit[keyK].kode).trim() === targetKode) {
            unitKerjaId = keyK;
            break;
          }
        }
      }

      // (c) Fallback substring — hanya bila tepat 1 kandidat
      if (!unitKerjaId && !opdMatchNote) {
        var fuzzyKeys = [];
        for (var keyF in allUnit) {
          var unitNormF = normalizeOpdName_(allUnit[keyF].nama);
          if (unitNormF && (unitNormF.indexOf(targetNorm) !== -1 || targetNorm.indexOf(unitNormF) !== -1)) {
            fuzzyKeys.push(keyF);
          }
        }
        if (fuzzyKeys.length === 1) {
          unitKerjaId = fuzzyKeys[0];
        } else if (fuzzyKeys.length > 1) {
          opdMatchNote = "OPD '" + data.opdName + "' cocok dengan " + fuzzyKeys.length + " unit kerja berbeda";
        }
      }
    }

    if (!unitKerjaId && !opdMatchNote) {
      opdMatchNote = "OPD '" + data.opdName + "' tidak ditemukan";
    }
  }
  if (opdMatchNote) {
    opdMatchNote = opdMatchNote + "; akun tidak diikat ke OPD mana pun (silakan diikat manual oleh admin).";
  }

  // 2. Check if user already exists
  var users = fbGet_('users') || {};
  var foundUserId = null;
  for (var key in users) {
    if (users[key].username === username) {
      foundUserId = key;
      break;
    }
  }

  if (foundUserId) {
    // User already exists! We can update their email/namaLengkap/unitKerjaId
    var updatePayload = {
      namaLengkap: data.nama,
      email: data.email || users[foundUserId].email || "",
      isActive: true
    };
    if (unitKerjaId) {
      updatePayload.unitKerjaId = unitKerjaId;
    }
    if (data.password) {
      updatePayload.password = hashPassword_(data.password, username);
    }
    fbPatch_('users/' + foundUserId, updatePayload);
    invalidateCache_('users');
    return { status: "updated", id: foundUserId, message: "User sudah ada, data diperbarui." + (opdMatchNote ? " Catatan: " + opdMatchNote : "") };
  }

  if (!data.password || data.password.toString().trim() === "") {
    throw new Error("Password wajib diisi untuk pendaftaran user baru.");
  }

  // 3. Create new user
  var newUser = {
    username: username,
    password: hashPassword_(data.password, username),
    namaLengkap: data.nama,
    email: data.email || "",
    role: "operator",
    unitKerjaId: unitKerjaId,
    isActive: true,
    createdAt: new Date().toISOString()
  };

  var result = fbPost_('users', newUser);
  invalidateCache_('users');
  return { status: "created", id: result.name, message: "User berhasil didaftarkan otomatis." + (opdMatchNote ? " Catatan: " + opdMatchNote : "") };
}

function normalizeOpdName_(str) {
  if (!str) return "";
  return String(str)
    .toLowerCase()
    .replace(/[\s\r\n\t]+/g, "")
    .replace(/[^a-z0-9]/g, "")
    .replace(/rumahsakitumumdaerah/g, "rs")
    .replace(/rumahsakit/g, "rs")
    .replace(/rsud/g, "rs")
    .replace(/dan/g, "");
}

// A10 (audit 2026-10-07): lock agar dua admin yang menekan kloning bersamaan
// tidak menghasilkan data ganda; waitLock 15s, release pasti di finally.
function cloneYearData_(fromYear, toYear) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
  } catch (e) {
    throw new Error("Server sibuk: Operasi kloning tahun bersamaan terdeteksi. Silakan coba beberapa saat lagi.");
  }
  try {
    return cloneYearDataInternal_(fromYear, toYear);
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}

function cloneYearDataInternal_(fromYear, toYear) {
  if (!fromYear || !toYear) {
    throw new Error("Tahun sumber (fromYear) dan tahun sasaran (toYear) wajib diisi.");
  }
  if (fromYear === toYear) {
    throw new Error("Tahun sumber dan tahun sasaran tidak boleh sama.");
  }

  var sourceData = fbGet_(fromYear);
  if (!sourceData) {
    throw new Error("Data tahun sumber (" + fromYear + ") tidak ditemukan atau kosong.");
  }

  // Perbarui field 'tahun' dan reset status validasi di dalam unit kerja jika ada
  if (sourceData.unitKerja) {
    Object.keys(sourceData.unitKerja).forEach(function(key) {
      if (sourceData.unitKerja[key]) {
        sourceData.unitKerja[key].tahun = toYear;
        sourceData.unitKerja[key].statusValidasi = 'Draft';
        delete sourceData.unitKerja[key].catatanRevisi;
        delete sourceData.unitKerja[key].historyValidasi;
        sourceData.unitKerja[key].updatedAt = new Date().toISOString();
      }
    });
  }

  // Perbarui field 'tahun' di dalam jabatan jika ada
  if (sourceData.jabatan) {
    Object.keys(sourceData.jabatan).forEach(function(key) {
      if (sourceData.jabatan[key]) {
        sourceData.jabatan[key].tahun = toYear;
        sourceData.jabatan[key].updatedAt = new Date().toISOString();
      }
    });
  }

  // Tulis data yang telah dimodifikasi ke folder tahun target
  fbPut_(toYear, sourceData);
  invalidateAllCaches_();

  return {
    success: true,
    message: "Kloning data dari tahun " + fromYear + " ke tahun " + toYear + " berhasil dilakukan."
  };
}

function deleteYearData_(tahun) {
  if (!tahun) {
    throw new Error("Tahun yang akan dihapus wajib ditentukan.");
  }
  var currentYear = String(new Date().getFullYear());
  if (tahun === BASE_YEAR || tahun === currentYear) {
    throw new Error("Tahun baseline ('" + BASE_YEAR + "') dan tahun berjalan ('" + currentYear + "') dilindungi dan tidak boleh dihapus demi keamanan data.");
  }
  if (tahun === 'users' || tahun === 'settings' || tahun === 'sianjab_export') {
    throw new Error("Jalur data sistem global tidak boleh dihapus.");
  }

  fbDelete_(tahun);
  invalidateAllCaches_();

  return {
    success: true,
    message: "Seluruh data tahun " + tahun + " berhasil dihapus bersih dari database."
  };
}

function migrateRootTo2026_() {
  var yearlyEntities = [
    'unitKerja', 'jabatan', 'tugasPokok', 'bahanKerja', 'perangkatKerja',
    'tanggungJawab', 'wewenang', 'korelasiJabatan', 'kondisiLingkungan',
    'risikoBahaya', 'syaratJabatan', 'kualifikasi', 'hasilKerja', 'prestasiKerja', 'abk'
  ];
  
  var migrated = [];
  yearlyEntities.forEach(function(ent) {
    var data = fbGet_(ent); // Read from root
    if (data) {
      // If unitKerja or jabatan, add 'tahun': '2026'
      if (ent === 'unitKerja' || ent === 'jabatan') {
        Object.keys(data).forEach(function(key) {
          if (data[key]) {
            data[key].tahun = '2026';
          }
        });
      }
      fbPut_('2026/' + ent, data); // Write to /2026/{entity}
      migrated.push(ent);
    }
  });
  
  invalidateAllCaches_();
  
  return {
    success: true,
    message: "Migrasi data root ke tahun 2026 berhasil.",
    migratedEntities: migrated
  };
}

// A10 (audit 2026-10-07): lock agar dua admin yang menduplikasi unit bersamaan
// tidak menghasilkan kode unit/kodeCustom ganda; waitLock 15s, release di finally.
function duplicateUnitKerja_(params) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
  } catch (e) {
    throw new Error("Server sibuk: Operasi duplikasi unit kerja bersamaan terdeteksi. Silakan coba beberapa saat lagi.");
  }
  try {
    return duplicateUnitKerjaInternal_(params);
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}

function duplicateUnitKerjaInternal_(params) {
  if (!params) throw new Error("Parameter duplikasi tidak boleh kosong.");
  var sourceUnitId = params.sourceUnitId;
  var mode = params.mode || 'createNew';
  var targetData = params.targetData || {};

  if (!sourceUnitId) throw new Error("Unit sumber wajib dipilih.");

  // 1. Ambil data Unit Kerja & Jabatan aktif
  var allUnits = fbGet_(getFirebasePath_('unitKerja')) || {};
  var allJbt = fbGet_(getFirebasePath_('jabatan')) || {};

  var sourceUnit = allUnits[sourceUnitId];
  if (!sourceUnit) throw new Error("Unit kerja sumber tidak ditemukan di database.");

  // 2. Filter seluruh jabatan yang terikat ke unit sumber
  var sourceJabatans = [];
  Object.keys(allJbt).forEach(function(k) {
    var j = allJbt[k];
    if (j && j.unitKerjaId === sourceUnitId) {
      j.id = k;
      sourceJabatans.push(j);
    }
  });

  if (sourceJabatans.length === 0) {
    throw new Error("Unit kerja sumber (" + (sourceUnit.nama || sourceUnitId) + ") tidak memiliki data jabatan untuk diduplikasi.");
  }

  // 3. Tentukan Target Unit ID & Buat Unit Baru jika mode createNew
  var targetUnitId = '';
  var patchPayloadUnitKerja = {};

  if (mode === 'createNew') {
    if (!targetData.nama || !targetData.nama.trim()) {
      throw new Error("Nama unit kerja baru wajib diisi.");
    }
    var kodeRaw = targetData.kode ? targetData.kode.toString().trim() : '';
    var kodeClean = kodeRaw ? kodeRaw.replace(/[^a-zA-Z0-9_-]/g, '_') : '';
    if (!kodeClean) {
      kodeClean = 'UNIT_' + Utilities.getUuid().substring(0, 8);
    }

    // Periksa keunikan ID/kode di unitKerja
    if (allUnits[kodeClean]) {
      throw new Error("Kode unit kerja '" + (targetData.kode || kodeClean) + "' sudah digunakan. Harap gunakan kode lain.");
    }

    targetUnitId = kodeClean;
    var newUnitObj = {
      nama: targetData.nama.trim(),
      kode: targetData.kode ? targetData.kode.trim() : kodeClean,
      parentId: targetData.parentId || '',
      urutan: targetData.urutan || 0,
      tahun: CURRENT_TAHUN || BASE_YEAR,
      statusValidasi: 'Draft',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    patchPayloadUnitKerja[targetUnitId] = newUnitObj;
  } else {
    targetUnitId = targetData.targetUnitId;
    if (!targetUnitId || !allUnits[targetUnitId]) {
      throw new Error("Unit kerja target sasaran tidak valid atau tidak ditemukan.");
    }
  }

  // 4. Bangun ID Translation Map (oldJabatanId -> newJabatanId)
  var idMap = {};
  var newJabatansList = [];

  sourceJabatans.forEach(function(oldJbt) {
    var newId = Utilities.getUuid();
    idMap[oldJbt.id] = newId;
    newJabatansList.push({
      oldJbt: oldJbt,
      newId: newId
    });
  });

  // 5. Susun payload Jabatan Baru dengan parentId yang telah dipetakan
  var patchPayloadJabatan = {};
  newJabatansList.forEach(function(item) {
    var oldJbt = item.oldJbt;
    var newId = item.newId;

    var newParentId = '';
    if (oldJbt.parentId) {
      if (idMap[oldJbt.parentId]) {
        // Parent internal unit: arahkan ke ID jabatan baru yang sepadan
        newParentId = idMap[oldJbt.parentId];
      } else {
        // Parent eksternal (misal atasan di OPD induk): pertahankan
        newParentId = oldJbt.parentId;
      }
    }

    var newJbtObj = {
      namaJabatan: oldJbt.namaJabatan || '',
      kodeJabatan: oldJbt.kodeJabatan || '',
      jenisJabatan: oldJbt.jenisJabatan || 'Fungsional',
      kelasJabatan: oldJbt.kelasJabatan || 1,
      level: oldJbt.level || 4,
      ikhtisarJabatan: oldJbt.ikhtisarJabatan || '',
      urutan: oldJbt.urutan || 0,
      tahun: CURRENT_TAHUN || BASE_YEAR,
      unitKerjaId: targetUnitId,
      parentId: newParentId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    ['jptUtama', 'jptMadya', 'jptPratama', 'administrator', 'pengawas', 'pelaksana', 'jabatanFungsional'].forEach(function(f) {
      if (oldJbt[f]) newJbtObj[f] = oldJbt[f];
    });

    patchPayloadJabatan[newId] = newJbtObj;
  });

  // 6. Salin Uraian Anjab Anak (13 Tabel) & Reset ABK Pegawai Riil
  var childEntities = [
    'kualifikasi', 'syaratJabatan', 'hasilKerja', 'prestasiKerja',
    'tugasPokok', 'bahanKerja', 'perangkatKerja', 'tanggungJawab',
    'wewenang', 'korelasiJabatan', 'kondisiLingkungan', 'risikoBahaya', 'abk'
  ];

  var childPatches = {};
  childEntities.forEach(function(ent) {
    childPatches[ent] = {};
    var tableData = fbGet_(getFirebasePath_(ent)) || {};

    Object.keys(tableData).forEach(function(k) {
      var row = tableData[k];
      if (!row) return;

      var targetOldJabId = row.jabatanId || row.parentId;
      if (targetOldJabId && idMap[targetOldJabId]) {
        var newJabId = idMap[targetOldJabId];
        var newChildId = Utilities.getUuid();
        var clonedRow = JSON.parse(JSON.stringify(row));
        delete clonedRow.id;

        if (clonedRow.jabatanId) clonedRow.jabatanId = newJabId;
        if (clonedRow.parentId) clonedRow.parentId = newJabId;
        clonedRow.createdAt = new Date().toISOString();
        clonedRow.updatedAt = new Date().toISOString();

        // Reset nilai pegawai riil jika tabel abk
        if (ent === 'abk') {
          if ('jumlahPegawai' in clonedRow) clonedRow.jumlahPegawai = 0;
          if ('pegawaiSaatIni' in clonedRow) clonedRow.pegawaiSaatIni = 0;
          if ('bebanKerja' in clonedRow) clonedRow.bebanKerja = 0;
        }

        childPatches[ent][newChildId] = clonedRow;
      }
    });
  });

  // 7. Eksekusi Batch Writes ke Firebase
  if (mode === 'createNew' && Object.keys(patchPayloadUnitKerja).length > 0) {
    fbPatch_(getFirebasePath_('unitKerja'), patchPayloadUnitKerja);
  }
  if (Object.keys(patchPayloadJabatan).length > 0) {
    fbPatch_(getFirebasePath_('jabatan'), patchPayloadJabatan);
  }

  childEntities.forEach(function(ent) {
    if (Object.keys(childPatches[ent]).length > 0) {
      fbPatch_(getFirebasePath_(ent), childPatches[ent]);
    }
  });

  // 8. Invalidasi Seluruh Cache
  invalidateAllCaches_();

  return {
    success: true,
    message: "Berhasil menduplikasi " + sourceJabatans.length + " jabatan beserta uraian tugas Anjab.",
    targetUnitId: targetUnitId,
    totalJabatans: sourceJabatans.length
  };
}

function generateAnjabWithAI_(namaJabatan, unitKerja, namaOPD, jabatanId, unitKerjaId) {
  // Read custom AI configuration from Firebase /settings/aiConfig if available
  var aiConfig = fbGet_('settings/aiConfig') || {};
  var activeProvider = aiConfig.activeProvider || 'gemini';

  // === DRAF AI PINTAR: kumpulkan konteks organisasi & beban kerja OPD (grounding) ===
  var ctx = buildAiContext_(unitKerjaId || '', jabatanId || '', namaOPD || '', unitKerja || '');

  // === DRAF AI PINTAR: tentukan jenis jabatan (record DB > tebakan dari nama)
  // untuk batas formasi per level: struktural = 1, pelaksana/fungsional min 2.
  var jenisJbt = '';
  try {
    if (jabatanId) {
      var jbtRec = fbGet_(getFirebasePath_('jabatan', jabatanId));
      if (jbtRec && jbtRec.jenisJabatan) jenisJbt = String(jbtRec.jenisJabatan);
    }
  } catch (eJ) {}
  if (!jenisJbt) {
    var nn = String(namaJabatan || '').toLowerCase();
    if (nn.indexOf('sekretaris') !== -1 || nn.indexOf('kepala') !== -1 || nn.indexOf('kabag') !== -1 || nn.indexOf('kasubbag') !== -1 || nn.indexOf('kepala bagian') !== -1 || nn.indexOf('eselon') !== -1) {
      jenisJbt = 'Jabatan Pimpinan Tinggi';
    } else if (/ahli|penyuluh|pemeriksa|analis|pranata|arsiparis/.test(nn)) {
      jenisJbt = 'Jabatan Fungsional';
    } else {
      jenisJbt = 'Jabatan Pelaksana';
    }
  }
  ctx.jenisJabatan = jenisJbt;

  var prompt = "Buat dokumen Analisis Jabatan (Anjab) Permenpan RB No 1 Tahun 2020 lengkap untuk Jabatan: " + namaJabatan + 
               " yang berada di Unit Kerja: " + unitKerja + 
               " di bawah OPD: " + namaOPD + ".\n\n" +
               "Anda WAJIB memberikan respons dalam format JSON murni tanpa markdown, tanpa ```json, tanpa teks pembuka atau penutup. " +
               "Struktur JSON harus persis seperti berikut (perhatikan tipe data array dan object):\n" +
               "{\n" +
               "  \"ikhtisarJabatan\": \"Melakukan kegiatan penelaahan, analisis, dan penyusunan draf rekomendasi kebijakan teknis...\",\n" +
               "  \"kualifikasi\": {\n" +
               "    \"pendidikanFormal\": [\"S-1 Administrasi Publik\", \"S-1 Kebijakan Publik\"],\n" +
               "    \"pendidikanPelatihan\": [\"Diklat Teknis Analisis Kebijakan\", \"Bimtek Nomenklatur Jabatan\"],\n" +
               "    \"pengalamanKerja\": [\"Minimal 2 tahun di bidang administrasi perkantoran\"]\n" +
               "  },\n" +
               "  \"tugasPokok\": [\n" +
               "    {\n" +
               "      \"nomorUrut\": 1,\n" +
               "      \"uraianTugas\": \"Mengumpulkan bahan, regulasi, dan data terkait pelaksanaan tugas...\",\n" +
               "      \"hasilKerja\": \"Berkas\",\n" +
               "      \"waktuPenyelesaian\": 4,\n" +
               "      \"jumlahHasil\": 1\n" +
               "    }\n" +
               "  ],\n" +
               "  \"hasilKerja\": [\"Dokumen kumpulan bahan dan regulasi kebijakan teknis\"],\n" +
               "  \"bahanKerja\": [\n" +
               "    {\n" +
               "      \"nomorUrut\": 1,\n" +
               "      \"namaBahan\": \"Surat Masuk / Memo Dinas\",\n" +
               "      \"penggunaanDalamTugas\": \"Petunjuk pelaksanaan tugas\"\n" +
               "    }\n" +
               "  ],\n" +
               "  \"perangkatKerja\": [\n" +
               "    {\n" +
               "      \"nomorUrut\": 1,\n" +
               "      \"namaPerangkat\": \"Komputer / Laptop\",\n" +
               "      \"penggunaanUntukTugas\": \"Menyusun naskah dan dokumen\"\n" +
               "    }\n" +
               "  ],\n" +
               "  \"tanggungJawab\": [\n" +
               "    {\n" +
               "      \"nomorUrut\": 1,\n" +
               "      \"uraian\": \"Kebenaran data hasil analisis\"\n" +
               "    }\n" +
               "  ],\n" +
               "  \"wewenang\": [\n" +
               "    {\n" +
               "      \"nomorUrut\": 1,\n" +
               "      \"uraian\": \"Meminta data pendukung\"\n" +
               "    }\n" +
               "  ],\n" +
               "  \"korelasiJabatan\": [\n" +
               "    {\n" +
               "      \"nomorUrut\": 1,\n" +
               "      \"namaJabatanTerkait\": \"Kepala Bagian\",\n" +
               "      \"unitKerjaInstansi\": \"Bagian Umum\",\n" +
               "      \"dalamHal\": \"Menerima petunjuk dan arahan\"\n" +
               "    }\n" +
               "  ],\n" +
               "  \"kondisiLingkungan\": [\n" +
               "    {\n" +
               "      \"nomorUrut\": 1,\n" +
               "      \"aspek\": \"Tempat Kerja\",\n" +
               "      \"faktor\": \"Di dalam ruangan\"\n" +
               "    },\n" +
               "    {\n" +
               "      \"nomorUrut\": 2,\n" +
               "      \"aspek\": \"Suhu\",\n" +
               "      \"faktor\": \"Dingin/Sejuk\"\n" +
               "    },\n" +
               "    {\n" +
               "      \"nomorUrut\": 3,\n" +
               "      \"aspek\": \"Udara\",\n" +
               "      \"faktor\": \"Segar/Bersih\"\n" +
               "    },\n" +
               "    {\n" +
               "      \"nomorUrut\": 4,\n" +
               "      \"aspek\": \"Keadaan Ruangan\",\n" +
               "      \"faktor\": \"Nyaman/Cukup\"\n" +
               "    },\n" +
               "    {\n" +
               "      \"nomorUrut\": 5,\n" +
               "      \"aspek\": \"Letak\",\n" +
               "      \"faktor\": \"Datar/Strategis\"\n" +
               "    },\n" +
               "    {\n" +
               "      \"nomorUrut\": 6,\n" +
               "      \"aspek\": \"Penerangan\",\n" +
               "      \"faktor\": \"Terang/Cukup\"\n" +
               "    },\n" +
               "    {\n" +
               "      \"nomorUrut\": 7,\n" +
               "      \"aspek\": \"Suara\",\n" +
               "      \"faktor\": \"Tenang/Sunyi\"\n" +
               "    },\n" +
               "    {\n" +
               "      \"nomorUrut\": 8,\n" +
               "      \"aspek\": \"Keadaan Tempat Kerja\",\n" +
               "      \"faktor\": \"Bersih/Rapi\"\n" +
               "    },\n" +
               "    {\n" +
               "      \"nomorUrut\": 9,\n" +
               "      \"aspek\": \"Getaran\",\n" +
               "      \"faktor\": \"Tidak ada\"\n" +
               "    }\n" +
               "  ],\n" +
               "  \"risikoBahaya\": [\n" +
               "    {\n" +
               "      \"nomorUrut\": 1,\n" +
               "      \"namaRisiko\": \"Kelelahan mata\",\n" +
               "      \"penyebab\": \"Terlalu lama menatap layar komputer\"\n" +
               "    }\n" +
               "  ],\n" +
               "  \"syaratJabatan\": {\n" +
               "    \"keterampilanKerja\": [\"Mengoperasikan komputer\"],\n" +
               "    \"bakatKerja\": [\"G\", \"V\", \"Q\"],\n" +
               "    \"temperamenKerja\": [\"D\", \"F\", \"I\"],\n" +
               "    \"minatKerja\": [\"1b\", \"2b\"],\n" +
               "    \"upayaFisik\": [\"Duduk\", \"Melihat\"],\n" +
               "    \"kondisiFisik\": {\n" +
               "      \"jenisKelamin\": \"Laki-laki / Perempuan\",\n" +
               "      \"umur\": \"Minimal 23 tahun\",\n" +
               "      \"tinggiBadan\": \"155 cm\",\n" +
               "      \"beratBadan\": \"Proporsional\",\n" +
               "      \"posturBadan\": \"Tegak/Biasa\",\n" +
               "      \"penampilan\": \"Rapi dan bersih\"\n" +
               "    },\n" +
               "    \"fungsiPekerjaan\": [\"D2\", \"O6\", \"B7\"]\n" +
               "  },\n" +
               "  \"prestasiKerja\": {\n" +
               "    \"uraian\": \"Dapat memberikan kinerja yang baik untuk mendukung kelancaran pelaksanaan tugas pokok dan fungsi jabatan.\"\n" +
               "  },\n" +
               "  \"analisisBebanKerja\": {\n" +
               "    \"totalWaktuEfektifJam\": 1350,\n" +
               "    \"kebutuhanPegawaiIdeal\": 1.08,\n" +
               "    \"formasiIdeal\": 1,\n" +
               "    \"catatan\": \"Ringkasan singkat dasar perhitungan beban kerja...\"\n" +
               "  }\n" +
               "}\n\n" +
               "Catatan PENTING:\n" +
               "- WAJIB menghasilkan MINIMAL 7 entri uraian tugas pokok (tugasPokok) DAN MINIMAL 7 item hasilKerja (di root JSON) — jumlah keduanya WAJIB sama persis. Untuk bahanKerja, perangkatKerja, tanggungJawab, dan wewenang minimal 5 entri/item.\n" +
               "- Dalam tugasPokok, kolom hasilKerja harus diisi dengan nama SATUAN singkat saja (misalnya 'Dokumen', 'Berkas', 'Laporan', 'Kegiatan', 'Data', dll).\n" +
               "- Nilai hasilKerja (array di root JSON yang merepresentasikan 7. Hasil Kerja) harus berupa list dari NARASI DESKRIPTIF singkat hasil kerja (bukan satuan/kata tunggal) yang jumlahnya SAMA PERSIS dengan jumlah tugasPokok (berurutan 1-ke-1, minimal 7 item).\n" +
               "- Setiap 'uraianTugas' dalam 'tugasPokok' WAJIB mengandung unsur Bagaimana cara mengerjakan (How) (contoh: 'Sesuai dengan peraturan perundangan yang berlaku', 'Sesuai dengan tugas dan fungsi jabatan', 'Berdasarkan rencana kerja yang ditetapkan') DAN unsur Dalam rangka apa/tujuan (Why) (contoh: 'agar diperoleh kinerja yang diharapkan', 'untuk ketepatan dan kelancaran pelaksanaan tugas', 'demi kelancaran tugas jabatan') yang disesuaikan secara logis dengan level jabatannya.\n" +
               "- Uraian tugas WAJIB disesuaikan dengan Level Jabatan yang dideteksi dari nama jabatan:\n" +
               "  1. Jabatan Pimpinan Tinggi (Eselon I/II) (Fokus: Strategi, kepemimpinan, kebijakan, pengambilan keputusan). Kata kerja utama: Merumuskan, Mengambil (keputusan strategis), Memimpin, Mengkoordinasikan, Mengevaluasi (dan mengendalikan). Contoh: 'Merumuskan kebijakan strategis bidang...'\n" +
               "  2. Jabatan Administrator (Eselon III) (Fokus: Manajemen operasional, perencanaan, pengawasan menengah). Kata kerja utama: Merencanakan, Mengatur, Mengawasi, Mengkoordinasikan, Melaporkan.\n" +
               "  3. Jabatan Pengawas (Eselon IV) (Fokus: Pengawasan langsung, pembinaan, penjaminan kualitas). Kata kerja utama: Mengawasi, Membina, Memantau, Menilai, Mengendalikan.\n" +
               "  4. Jabatan Pelaksana (Fokus: Pelaksanaan teknis, operasional sehari-hari, tugas konkret). Kata kerja utama: Melaksanakan, Menyusun, Mengolah, Menyelesaikan, Mendokumentasikan. Contoh: 'Melaksanakan verifikasi data sesuai prosedur...'\n" +
               "  5. Jabatan Fungsional (Fokus: Keahlian teknis/profesional, analisis mendalam, kompetensi khusus). Kata kerja utama: Menganalisis, Menyusun (laporan/rekomendasi), Melakukan (penelitian/pemeriksaan/pengembangan), Memberikan (rekomendasi/konsultasi), Mengembangkan (metode/sistem/standar).\n" +
               "- bakatKerja hanya boleh berisi kode dari: G, V, N, S, P, Q, K, F, E, C, M.\n" +
               "- temperamenKerja hanya boleh berisi kode dari: D, F, I, J, M, P, R, S, T, V.\n" +
               "- minatKerja hanya boleh berisi kode dari: 1a, 1b, 2a, 2b, 3a, 3b, 4a, 4b, 5a, 5b.\n" +
               "- upayaFisik hanya boleh berisi nilai dari: Berdiri, Berjalan, Duduk, Mengangkat, Membawa, Mendorong, Menarik, Memanjat, Menyimpan imbangan, Menunduk, Berlutut, Membungkuk, Merangkak, Menjangkau, Memegang, Bekerja dengan jari, Meraba, Berbicara, Mendengar, Melihat.";

  if (aiConfig.customPromptTemplate && aiConfig.customPromptTemplate.toString().trim() !== "") {
    prompt = aiConfig.customPromptTemplate
      .replace(/{namaJabatan}/g, namaJabatan)
      .replace(/{unitKerja}/g, unitKerja)
      .replace(/{namaOPD}/g, namaOPD);
  }

  // === DRAF AI PINTAR: injeksi blok konteks OPD (setelah prompt dasar/template) ===
  prompt += "\n\n" + ctx.promptBlock;

  if (activeProvider === 'gemini') {
    var apiKey = aiConfig.geminiApiKey || PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY') || '';
    var modelName = aiConfig.geminiModel || 'gemini-2.5-flash';

    if (!apiKey || apiKey.toString().trim() === "" || apiKey === "YOUR_GEMINI_API_KEY") {
      throw new Error("Kunci API Gemini belum dikonfigurasi. Silakan masuk ke menu Pengaturan untuk memasukkan API Key.");
    }

    var url = "https://generativelanguage.googleapis.com/v1beta/models/" + modelName + ":generateContent?key=" + apiKey;
    var payload = {
      contents: [{
        parts: [{
          text: prompt
        }]
      }],
      generationConfig: {
        responseMimeType: "application/json"
      }
    };

    var options = {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    };

    try {
      var response = UrlFetchApp.fetch(url, options);
      var responseText = response.getContentText();
      var responseJson = JSON.parse(responseText);

      if (responseJson.error) {
        var err = responseJson.error;
        var errMsg = err.message || "";
        var status = err.status || "";
        var code = err.code || 500;

        if (status === "RESOURCE_EXHAUSTED" || code === 429) {
          throw new Error("Kuota API Gemini habis (RESOURCE_EXHAUSTED).");
        } else if (code === 400 && errMsg.indexOf("API key not valid") > -1) {
          throw new Error("Kunci API Gemini tidak valid.");
        } else {
          throw new Error("Eror dari Gemini API (" + code + "): " + errMsg);
        }
      }

      if (responseJson.candidates && responseJson.candidates[0].content.parts[0].text) {
        var textResult = responseJson.candidates[0].content.parts[0].text.trim();
        if (textResult.indexOf("```json") === 0) {
          textResult = textResult.substring(7);
        }
        if (textResult.lastIndexOf("```") === textResult.length - 3) {
          textResult = textResult.substring(0, textResult.length - 3);
        }
        var parsedData = JSON.parse(textResult.trim());
        return verifyFormasiIdeal_(normalizeAiAnjabDraft_(parsedData), ctx);
      } else {
        throw new Error("Respons dari Google Gemini tidak berisi draf teks.");
      }
    } catch (e) {
      if (e.message.indexOf("Kunci API Gemini") > -1 || 
          e.message.indexOf("Kuota API Gemini") > -1 || 
          e.message.indexOf("Eror dari Gemini API") > -1 ||
          e.message.indexOf("Respons dari Google Gemini") > -1) {
        throw e;
      }
      throw new Error("Gagal memanggil Gemini API: " + e.message);
    }
  } else {
    var apiKey = "";
    var modelName = "";
    var endpoint = "";

    if (activeProvider === 'openai') {
      apiKey = aiConfig.openaiApiKey || PropertiesService.getScriptProperties().getProperty('OPENAI_API_KEY') || '';
      modelName = aiConfig.openaiModel || 'gpt-4o-mini';
      endpoint = "https://api.openai.com/v1/chat/completions";
    } else if (activeProvider === 'deepseek') {
      apiKey = aiConfig.deepseekApiKey || PropertiesService.getScriptProperties().getProperty('DEEPSEEK_API_KEY') || '';
      modelName = aiConfig.deepseekModel || 'deepseek-chat';
      endpoint = "https://api.deepseek.com/v1/chat/completions";
    } else if (activeProvider === 'groq') {
      apiKey = aiConfig.groqApiKey || PropertiesService.getScriptProperties().getProperty('GROQ_API_KEY') || '';
      modelName = aiConfig.groqModel || 'llama-3.3-70b-versatile';
      endpoint = "https://api.groq.com/openai/v1/chat/completions";
    } else if (activeProvider === 'openrouter') {
      apiKey = aiConfig.openrouterApiKey || PropertiesService.getScriptProperties().getProperty('OPENROUTER_API_KEY') || '';
      modelName = aiConfig.openrouterModel || 'google/gemini-2.5-flash';
      endpoint = "https://openrouter.ai/api/v1/chat/completions";
    } else if (activeProvider === 'openai-compatible') {
      apiKey = aiConfig.openaiCompatibleApiKey || '';
      modelName = aiConfig.openaiCompatibleModel || 'gpt-4o-mini';
      var baseUrl = aiConfig.openaiCompatibleBaseUrl || 'https://api.openai.com/v1';
      baseUrl = baseUrl.replace(/\/$/, "");
      endpoint = baseUrl + "/chat/completions";
    }

    if (!apiKey && activeProvider !== 'openai-compatible') {
      throw new Error("Kunci API untuk provider " + activeProvider + " belum dikonfigurasi.");
    }

    return callOpenAiCompatibleAPI_(endpoint, apiKey, modelName, prompt, ctx);
  }
}

function testAiConnection_(data) {
  var activeProvider = data.activeProvider || 'gemini';
  var apiKey = '';
  var url = '';
  var headers = {};

  if (activeProvider === 'gemini') {
    apiKey = data.geminiApiKey;
    if (!apiKey || apiKey.toString().trim() === "" || apiKey === "YOUR_GEMINI_API_KEY") {
      return { success: false, error: "Kunci API Gemini belum diisi." };
    }
    url = "https://generativelanguage.googleapis.com/v1beta/models?key=" + apiKey;
  } else if (activeProvider === 'openai') {
    apiKey = data.openaiApiKey;
    if (!apiKey) return { success: false, error: "Kunci API OpenAI belum diisi." };
    url = "https://api.openai.com/v1/models";
    headers["Authorization"] = "Bearer " + apiKey;
  } else if (activeProvider === 'deepseek') {
    apiKey = data.deepseekApiKey;
    if (!apiKey) return { success: false, error: "Kunci API DeepSeek belum diisi." };
    url = "https://api.deepseek.com/v1/models";
    headers["Authorization"] = "Bearer " + apiKey;
  } else if (activeProvider === 'groq') {
    apiKey = data.groqApiKey;
    if (!apiKey) return { success: false, error: "Kunci API Groq belum diisi." };
    url = "https://api.groq.com/openai/v1/models";
    headers["Authorization"] = "Bearer " + apiKey;
  } else if (activeProvider === 'openrouter') {
    apiKey = data.openrouterApiKey;
    if (!apiKey) return { success: false, error: "Kunci API OpenRouter belum diisi." };
    url = "https://openrouter.ai/api/v1/models";
    headers["Authorization"] = "Bearer " + apiKey;
  } else if (activeProvider === 'openai-compatible') {
    apiKey = data.openaiCompatibleApiKey;
    var baseUrl = data.openaiCompatibleBaseUrl || '';
    if (!baseUrl) return { success: false, error: "Base URL API belum diisi." };
    baseUrl = baseUrl.replace(/\/$/, "");
    url = baseUrl + "/models";
    if (apiKey) {
      headers["Authorization"] = "Bearer " + apiKey;
    }
  }

  var options = {
    method: "get",
    headers: headers,
    muteHttpExceptions: true
  };

  try {
    var response = UrlFetchApp.fetch(url, options);
    var responseText = response.getContentText();
    var responseJson = JSON.parse(responseText);

    if (responseJson.error) {
      var err = responseJson.error;
      var status = err.status || "";
      var code = err.code || 500;
      var errMsg = err.message || "";
      return { success: false, error: "Eror API (" + code + "): " + errMsg };
    }

    var availableModels = [];
    if (activeProvider === 'gemini') {
      if (responseJson.models) {
        for (var i = 0; i < responseJson.models.length; i++) {
          var model = responseJson.models[i];
          if (model.supportedGenerationMethods && model.supportedGenerationMethods.indexOf("generateContent") > -1) {
            var cleanName = model.name.replace(/^models\//, "");
            availableModels.push({ name: cleanName, displayName: model.displayName || cleanName });
          }
        }
      }
    } else {
      if (responseJson.data) {
        for (var i = 0; i < responseJson.data.length; i++) {
          var m = responseJson.data[i];
          availableModels.push({ name: m.id, displayName: m.id });
        }
      }
    }

    return {
      success: true,
      message: "Koneksi berhasil! Kunci API aktif dan siap digunakan.",
      models: availableModels
    };
  } catch (e) {
    return { success: false, error: "Gagal terhubung ke API: " + e.message };
  }
}

function callOpenAiCompatibleAPI_(endpoint, apiKey, modelName, prompt, ctx) {
  var payload = {
    model: modelName,
    messages: [
      {
        role: "user",
        content: prompt
      }
    ],
    response_format: { type: "json_object" }
  };

  var headers = {
    "Content-Type": "application/json"
  };
  if (apiKey) {
    headers["Authorization"] = "Bearer " + apiKey;
  }

  var options = {
    method: "post",
    headers: headers,
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };

  try {
    var response = UrlFetchApp.fetch(endpoint, options);
    var responseText = response.getContentText();
    var responseJson = JSON.parse(responseText);

    if (responseJson.error) {
      var errMsg = typeof responseJson.error === 'object' ? (responseJson.error.message || JSON.stringify(responseJson.error)) : responseJson.error;
      throw new Error("Eror dari API (" + modelName + "): " + errMsg);
    }

    if (responseJson.choices && responseJson.choices[0] && responseJson.choices[0].message) {
      var textResult = responseJson.choices[0].message.content.trim();
      var parsedData = JSON.parse(textResult);
      return verifyFormasiIdeal_(normalizeAiAnjabDraft_(parsedData), ctx);
    } else {
      throw new Error("Respons dari API tidak berisi draf teks.");
    }
  } catch (e) {
    throw new Error("Gagal memanggil API (" + modelName + "): " + e.message);
  }
}

// =============================================
// DRAF AI PINTAR: KONTEKS OPD & VERIFIKASI FORMASI
// =============================================

// Regulasi TPP: satu jabatan layak TPP bila kumulatif waktu efektif seluruh
// uraian tugas minimal 1.350 jam/tahun (beban kerja penuh); lebih dari itu tetap layak.
// Konsep TUNGGAL SEJAK 2026-10-12: seluruh aplikasi (ABK & draf AI) memakai JAM;
// WKE fix 1250 jam/tahun, ambang TPP 81000 menit = 1350 jam.
var AMBANG_TPP_JAM_TAHUN = 1350;
var AMBANG_TPP_MENIT_TAHUN = AMBANG_TPP_JAM_TAHUN * 60; // dipelihara untuk kompatibilitas catatan lama
var WKE_FIX_JAM = 1250; // pembagi tunggal seluruh sistem

/**
 * Mengumpulkan konteks organisasi & beban kerja OPD untuk grounding prompt AI:
 * - Rantai unit kerja (bidang -> OPD induk) dan daftar bidang dalam OPD
 * - ABK jabatan sejawat satu OPD (prioritas tervalidasi Disetujui)
 * - Tugas pokok eksisting jabatan target (jika ada)
 * - Master nomenklatur referensiJabatan
 * Semua dibatasi agar prompt tidak membengkak. Gagal kumpul = prompt tetap jalan tanpa konteks.
 */
function buildAiContext_(unitKerjaId, jabatanId, namaOPD, unitKerjaLabel) {
  var ctx = { promptBlock: '', sumber: { jabatanSejawat: 0, referensi: 0, abkTervalidasi: 0, wkeReferensi: 0 } };

  try {
    // PRF-12: Ambil seluruh entitas konteks dari cache / paralel readMultipleEntities_
    var units = cachedFbGet_(getFirebasePath_('unitKerja'), 600) || {};
    var unitTarget = unitKerjaId ? units[unitKerjaId] : null;
    var unitNama = (unitTarget && unitTarget.nama) || unitKerjaLabel || 'Unit Kerja';

    // Naik ke root OPD (maks 4 level) — key node Firebase adalah id yang sahih
    var opdNama = namaOPD || '';
    var opdRootId = unitKerjaId || '';
    var hopId = unitKerjaId || '';
    var depth = 0;
    while (hopId && units[hopId] && units[hopId].parentId && units[units[hopId].parentId] && depth < 4) {
      hopId = units[hopId].parentId;
      depth++;
    }
    var hop = hopId ? units[hopId] : null;
    if (hop && hop.nama) opdNama = hop.nama;
    if (hopId) opdRootId = hopId;

    // Seluruh unit (root + turunan) dalam OPD yang sama
    var unitIdsInOpd = {};
    if (opdRootId) unitIdsInOpd[opdRootId] = true;
    var changed = true;
    while (changed) {
      changed = false;
      for (var uid in units) {
        if (!unitIdsInOpd[uid] && units[uid].parentId && unitIdsInOpd[units[uid].parentId]) {
          unitIdsInOpd[uid] = true;
          changed = true;
        }
      }
    }

    var jabatans = cachedFbGet_(getFirebasePath_('jabatan'), 300) || {};
    var abkMap = cachedFbGet_(getFirebasePath_('abk'), 300) || {};
    var tugasMap = cachedFbGet_(getFirebasePath_('tugasPokok'), 300) || {};

    var sejawat = [];
    var bidangNames = {};
    for (var jid in jabatans) {
      var j = jabatans[jid];
      if (!j || !j.unitKerjaId || !unitIdsInOpd[j.unitKerjaId]) continue;
      if (units[j.unitKerjaId] && units[j.unitKerjaId].nama) bidangNames[units[j.unitKerjaId].nama] = true;
      if (jid === jabatanId) continue;
      var abk = abkMap[jid] || null;
      sejawat.push({
        nama: j.namaJabatan,
        unit: (units[j.unitKerjaId] || {}).nama || '',
        status: abk ? (abk.statusValidasi || '') : '',
        formasi: abk ? (Number(abk.formasiPembulatan) || 0) : 0,
        waktu: abk ? (Number(abk.totalWaktuEfektif) || 0) : 0,
        wke: abk ? (Number(abk.wke) || 0) : 0
      });
    }
    // Prioritas: Disetujui dulu, lalu yang punya ABK, lalu sisanya
    sejawat.sort(function(a, b) {
      var rank = function(x) { return x.status === 'Disetujui' ? 0 : (x.formasi > 0 ? 1 : 2); };
      return rank(a) - rank(b);
    });

    var sejawatLines = [];
    for (var sIdx = 0; sIdx < sejawat.length && sejawatLines.length < 10; sIdx++) {
      var s = sejawat[sIdx];
      if (s.formasi <= 0 && s.waktu <= 0) break; // sisanya tanpa data ABK
      sejawatLines.push('- ' + s.nama + ' [' + s.unit + ']: waktu efektif ' + s.waktu + ' jam/tahun, pembagi tahunan 1250 jam, formasi tersimulasikan ' + s.formasi + ' orang');
      if (s.status === 'Disetujui') {
        ctx.sumber.abkTervalidasi++;
        // Konsep tunggal jam: wkeReferensi dilepas — pembagi selalu WKE_FIX_JAM (1250 jam)
      }
    }
    ctx.sumber.jabatanSejawat = sejawatLines.length;

    // Tugas pokok eksisting jabatan target (dipotong 120 karakter/ baris)
    var eksistingLines = [];
    if (jabatanId) {
      var eks = [];
      for (var tid in tugasMap) {
        var t = tugasMap[tid];
        if (t && (t.jabatanId === jabatanId || t.parentId === jabatanId)) eks.push(t);
      }
      eks.sort(function(a, b) { return (Number(a.nomorUrut) || 0) - (Number(b.nomorUrut) || 0); });
      for (var eIdx = 0; eIdx < eks.length && eksistingLines.length < 8; eIdx++) {
        var e = eks[eIdx];
        var ur = String(e.uraianTugas || '');
        if (ur.length > 120) ur = ur.substring(0, 117) + '...';
        eksistingLines.push((eIdx + 1) + '. ' + ur + ' (waktu ' + (Number(e.waktuPenyelesaian) || 0) + ' jam untuk satu hasil kerja)');
      }
    }

    // Master nomenklatur referensi (maks 15)
    var refLines = [];
    try {
      var refs = cachedFbGet_('referensiJabatan', 1800) || {};
      var refKeys = Object.keys(refs).slice(0, 15);
      for (var rIdx = 0; rIdx < refKeys.length; rIdx++) {
        var r = refs[refKeys[rIdx]];
        if (r && r.namaBase) refLines.push('- ' + r.namaBase + ' (' + (r.jenisJabatan || '?') + ')');
      }
    } catch (eRef) {}
    ctx.sumber.referensi = refLines.length;

    var lines = [];
    lines.push('=== DATA FAKTU ORGANISASI & BEBAN KERJA (dari database resmi SI-PRABU, WAJIB dijadikan dasar analisis) ===');
    lines.push('Perangkat Daerah (OPD): ' + opdNama);
    lines.push('Unit Kerja/Bidang jabatan ini: ' + unitNama);
    var bidangList = Object.keys(bidangNames).slice(0, 12);
    if (bidangList.length) lines.push('Bidang/unit fungsional dalam OPD ini: ' + bidangList.join('; '));
    if (sejawatLines.length) {
      lines.push('Beban kerja jabatan lain dalam OPD yang sama (norma waktu riil, acuan skala waktuPenyelesaian & formasi):');
      lines = lines.concat(sejawatLines);
    } else {
      lines.push('Belum ada data ABK jabatan lain di OPD ini; gunakan norma waktu umum Permenpan RB 1/2020.');
    }
    if (eksistingLines.length) {
      lines.push('Uraian tugas eksisting jabatan ini (pertahankan yang relevan, perbaiki redaksi sesuai kata kerja level jabatan):');
      lines = lines.concat(eksistingLines);
    }
    if (refLines.length) {
      lines.push('Nomenklatur jabatan yang diakui (referensi):');
      lines = lines.concat(refLines);
    }
    lines.push('ATURAN ANGKA WAJIB: waktuPenyelesaian selalu dalam JAM per satu hasil kerja dan MAKSIMAL 8 jam kerja (1 hari kerja) per hasil — bila kegiatan satu hari lebih, bagilah menjadi beberapa tahap/hasil kerja; jumlahHasil adalah volume hasil per tahun; kebutuhanPegawaiIdeal = total(waktuPenyelesaian x jumlahHasil) dibagi 1250 jam/tahun (jam kerja efektif setahun); AMBANG TPP WAJIB: kumulatif total waktu efektif seluruh tugasPokok (jumlahkan waktuPenyelesaian x jumlahHasil dari semua baris) HARUS minimal ' + AMBANG_TPP_JAM_TAHUN + ' jam/tahun agar jabatan layak TPP — naikkan nilai jumlahHasil (volume) hingga kumulatifnya sedikit di atas ' + AMBANG_TPP_JAM_TAHUN + ' jam; kumulatif yang lebih besar dari ambang tetap sah; formasiIdeal: jabatan STRUKTURAL (Pimpinan Tinggi/Administrator/Pengawas) WAJIB 1 orang saja, jabatan PELAKSANA/FUNSIONAL minimal 2 orang (atau lebih sesuai beban riil); pembulatan kebutuhan >= 1.5 dibulatkan ke atas.');
    ctx.promptBlock = lines.join('\n');
  } catch (eCtx) {
    ctx.promptBlock = '=== KONTEKS: Data organisasi tidak tersedia. Gunakan norma umum Permenpan RB 1/2020. ===';
  }
  return ctx;
}

// B3 (audit 2026-10-07): SSOT kebijakan pembulatan & batas formasi di server —
// dipakai bersama oleh verifyFormasiIdeal_ (draf AI) dan saveABK_ (ABK tersimpan),
// paritas dengan calculateFormasiPembulatan/applyFormasiBatas di src/lib/utils.ts.
function calculateFormasiPembulatanServer_(totalKebutuhan) {
  var val = Number(totalKebutuhan) || 0;
  if (val <= 0) return 0;
  if (val < 1.5) return 1;
  return Math.round(val);
}

function applyFormasiBatasServer_(pembulatan, jenisJabatan) {
  var val = Number(pembulatan) || 0;
  var jenis = String(jenisJabatan || '').toLowerCase();
  var isStruktural = jenis.indexOf('pimpinan tinggi') !== -1 || jenis.indexOf('administrator') !== -1 ||
    jenis.indexOf('pengawas') !== -1 || jenis.indexOf('struktural') !== -1;
  var isPelaksana = jenis.indexOf('pelaksana') !== -1;
  var isFungsional = jenis.indexOf('fungsional') !== -1;
  if (isStruktural) return val > 0 ? 1 : 0;
  if ((isPelaksana || isFungsional) && val > 0 && val < 2) return 2;
  return val;
}

/**
 * Verifikasi rumus formasi ideal (SSOT di server) — KONSEP TUNGGAL JAM:
 * - AI diinstruksikan mengisi jam; bila masih ada yang manit (rata-rata > 8 jam/hari) dikonversi /60
 * - Hitung ulang total waktu efektif & kebutuhan pegawai dari tugasPokok dalam JAM
 * - Timpa analisisBebanKerja dengan hasil hitung deterministik (angka AI tidak dipercaya mentah)
 */
function verifyFormasiIdeal_(data, ctx) {
  try {
    if (!data || !Array.isArray(data.tugasPokok)) return data;

    // Normalisasi angka: waktu >= 0, jumlahHasil bulat >= 1 (guard nilai karangan/negatif AI)
    for (var i = 0; i < data.tugasPokok.length; i++) {
      var t = data.tugasPokok[i] || {};
      var w = Number(t.waktuPenyelesaian);
      t.waktuPenyelesaian = (!w || w < 0) ? 0 : w;
      var jh = Math.round(Number(t.jumlahHasil) || 0);
      t.jumlahHasil = jh < 1 ? 1 : jh;
      data.tugasPokok[i] = t;
    }

    var total = 0, n = 0;
    for (var i2 = 0; i2 < data.tugasPokok.length; i2++) {
      var w2 = Number(data.tugasPokok[i2].waktuPenyelesaian) || 0;
      if (w2 > 0) { total += w2; n++; }
    }
    // BE-T1: satuan tunggal JAM — tidak ada konversi menit otomatis.
    // Nilai > 8 jam di-clamp (output AI, bukan input pengguna).

    // Clamp waktu per hasil kerja: satu tugas tidak mungkin > 1 hari kerja (8 jam)
    // -> mencegah volume/waktu karangan AI yang membuat formasi meledak (kasus 2592 orang)
    var totalWaktuEfektif = 0;
    var adaClampWaktu = false;
    for (var m = 0; m < data.tugasPokok.length; m++) {
      var row = data.tugasPokok[m] || {};
      if (row.waktuPenyelesaian > 8) {
        row.waktuPenyelesaian = 8;
        adaClampWaktu = true;
      }
      totalWaktuEfektif += (Number(row.waktuPenyelesaian) || 0) * (Number(row.jumlahHasil) || 1);
    }

    // === AMBANG TPP (regulasi): kumulatif waktu efektif seluruh uraian tugas
    // minimal 1.350 jam/tahun (81000 menit/tahun) agar jabatan layak TPP.
    // Bila draf AI di bawah ambang, volume (jumlahHasil) dinaikkan proporsional
    // lalu didorong minimal per baris (waktu terbesar dulu) hingga mencapai ambang.
    var catatanTpp = '';
    if (totalWaktuEfektif > 0 && totalWaktuEfektif < AMBANG_TPP_JAM_TAHUN) {
      var faktorTpp = AMBANG_TPP_JAM_TAHUN / totalWaktuEfektif;
      for (var p = 0; p < data.tugasPokok.length; p++) {
        var rTpp = data.tugasPokok[p] || {};
        var jhTpp = Math.round((Number(rTpp.jumlahHasil) || 1) * faktorTpp);
        rTpp.jumlahHasil = jhTpp < 1 ? 1 : jhTpp;
        data.tugasPokok[p] = rTpp;
      }
      var totalTpp = 0, maxWaktuTpp = 0, idxMaxTpp = -1;
      for (var q = 0; q < data.tugasPokok.length; q++) {
        var rQ = data.tugasPokok[q] || {};
        var wQ = Number(rQ.waktuPenyelesaian) || 0;
        totalTpp += wQ * (Number(rQ.jumlahHasil) || 1);
        if (wQ > maxWaktuTpp) { maxWaktuTpp = wQ; idxMaxTpp = q; }
      }
      var iterTpp = 0;
      while (totalTpp < AMBANG_TPP_JAM_TAHUN && idxMaxTpp >= 0 && maxWaktuTpp > 0 && iterTpp++ < 10000) {
        data.tugasPokok[idxMaxTpp].jumlahHasil = (Number(data.tugasPokok[idxMaxTpp].jumlahHasil) || 1) + 1;
        totalTpp += maxWaktuTpp;
      }
      totalWaktuEfektif = totalTpp;
      catatanTpp = 'Kumulatif waktu efektif draf AI di bawah ambang TPP; volume hasil (jumlahHasil) dinaikkan proporsional hingga kumulatif minimal ' + AMBANG_TPP_JAM_TAHUN + ' jam/tahun agar layak TPP.';
    }

    // Konsep tunggal jam: pembagi selalu WKE_FIX_JAM = 1250 jam/tahun
    var wke = WKE_FIX_JAM;
    var kebutuhan = totalWaktuEfektif / wke;
    // B3: pembulatan lewat helper bersama (paritas dengan klien)
    var formasi = calculateFormasiPembulatanServer_(kebutuhan);

    // === BATAS FORMASI PER JENIS JABATAN (keputusan pengguna) ===
    // Struktural (Pimpinan Tinggi & Administrator/Pengawas) selalu 1 orang: satu posisi satu pemangku.
    // Pelaksana & Fungsional: minimal 2 orang (bantuannya dari jabatan di atasnya di hierarki),
    // ke atas mengikuti hasil hitung kondisi riil (tanpa cap).
    var jenis = String((data && data.jenisJabatan) || (ctx && ctx.jenisJabatan) || '').toLowerCase();
    var isStruktural = jenis.indexOf('pimpinan tinggi') !== -1 || jenis.indexOf('administrator') !== -1 ||
      jenis.indexOf('pengawas') !== -1 || jenis.indexOf('struktural') !== -1;
    var isPelaksana = jenis.indexOf('pelaksana') !== -1;
    var isFungsional = jenis.indexOf('fungsional') !== -1;

    var catatanBatas = '';
    if (isStruktural) {
      if (formasi !== 1) catatanBatas = 'Jabatan struktural dibatasi 1 orang (satu posisi satu pemangku).';
      formasi = formasi > 0 ? 1 : 0;
    } else if (isPelaksana || isFungsional) {
      if (formasi > 0 && formasi < 2) {
        catatanBatas = 'Pelaksana/Fungsional minimal 2 orang agar ada yang membantu hierarki jabatan di atasnya.';
        formasi = 2;
      }
    }

    if (adaClampWaktu) {
      var clampNote = 'Waktu penyelesaian > 8 jam dibatasi 8 jam (maks 1 hari kerja per hasil kerja).';
      catatanBatas = catatanBatas ? clampNote + ' ' + catatanBatas : clampNote;
    }
    if (catatanTpp) {
      catatanBatas = catatanBatas ? catatanBatas + ' ' + catatanTpp : catatanTpp;
    }

    var aiCatatan = (data.analisisBebanKerja && data.analisisBebanKerja.catatan) || '';
    var catatanFinal;
    if (catatanBatas) {
      catatanFinal = (aiCatatan && aiCatatan !== 'Dihitung ulang server dari tugas pokok draf AI.')
        ? aiCatatan + ' ' + catatanBatas
        : catatanBatas;
    } else {
      catatanFinal = aiCatatan || 'Dihitung ulang server dari tugas pokok draf AI.';
    }

    data.analisisBebanKerja = {
      wkeTersimpan: wke,
      totalWaktuEfektifJam: Math.round(totalWaktuEfektif),
      totalWaktuEfektifMenit: Math.round(totalWaktuEfektif), // DEPRECATED: alias kompatibilitas teks/UI lama, nilainya JAM
      kebutuhanPegawaiIdeal: Math.round(kebutuhan * 10000) / 10000,
      formasiIdeal: formasi,
      catatan: catatanFinal
    };
  } catch (e) {
    // Jangan gagalkan seluruh draf karena kegagalan hitung
  }
  return data;
}

function normalizeAiAnjabDraft_(data) {
  if (!data) return null;

  var toArray = function(val) {
    if (!val) return [];
    if (Array.isArray(val)) return val;
    if (typeof val === 'string') {
      return val.split(',').map(function(s) { return s.trim(); }).filter(Boolean);
    }
    return [];
  };

  // Normalize Kualifikasi
  if (data.kualifikasi) {
    data.kualifikasi.pendidikanFormal = toArray(data.kualifikasi.pendidikanFormal);
    data.kualifikasi.pendidikanPelatihan = toArray(data.kualifikasi.pendidikanPelatihan);
    data.kualifikasi.pengalamanKerja = toArray(data.kualifikasi.pengalamanKerja);
  } else {
    data.kualifikasi = { pendidikanFormal: [], pendidikanPelatihan: [], pengalamanKerja: [] };
  }

  // Normalize Syarat Jabatan
  if (data.syaratJabatan) {
    data.syaratJabatan.keterampilanKerja = toArray(data.syaratJabatan.keterampilanKerja);
    data.syaratJabatan.bakatKerja = toArray(data.syaratJabatan.bakatKerja);
    data.syaratJabatan.temperamenKerja = toArray(data.syaratJabatan.temperamenKerja);
    data.syaratJabatan.minatKerja = toArray(data.syaratJabatan.minatKerja);
    data.syaratJabatan.upayaFisik = toArray(data.syaratJabatan.upayaFisik);
    data.syaratJabatan.fungsiPekerjaan = toArray(data.syaratJabatan.fungsiPekerjaan);

    if (!data.syaratJabatan.kondisiFisik || typeof data.syaratJabatan.kondisiFisik !== 'object') {
      data.syaratJabatan.kondisiFisik = {
        jenisKelamin: "Laki-laki / Perempuan",
        umur: "Bebas",
        tinggiBadan: "Bebas",
        beratBadan: "Bebas",
        posturBadan: "Tegak",
        penampilan: "Rapi"
      };
    }
  } else {
    data.syaratJabatan = {
      keterampilanKerja: [],
      bakatKerja: [],
      temperamenKerja: [],
      minatKerja: [],
      upayaFisik: [],
      kondisiFisik: { jenisKelamin: "Bebas", umur: "Bebas", tinggiBadan: "Bebas", beratBadan: "Bebas", posturBadan: "Bebas", penampilan: "Bebas" },
      fungsiPekerjaan: []
    };
  }

  // Normalize Hasil Kerja (Single Entity)
  if (!data.hasilKerja) {
    data.hasilKerja = { uraian: JSON.stringify([]) };
  } else if (Array.isArray(data.hasilKerja)) {
    data.hasilKerja = { uraian: JSON.stringify(data.hasilKerja) };
  } else if (typeof data.hasilKerja === 'string') {
    try {
      JSON.parse(data.hasilKerja);
      data.hasilKerja = { uraian: data.hasilKerja };
    } catch(e) {
      data.hasilKerja = { uraian: JSON.stringify([data.hasilKerja]) };
    }
  } else if (data.hasilKerja.uraian) {
    try {
      JSON.parse(data.hasilKerja.uraian);
    } catch(e) {
      data.hasilKerja.uraian = JSON.stringify([data.hasilKerja.uraian]);
    }
  } else {
    data.hasilKerja = { uraian: JSON.stringify([]) };
  }

  // Normalize Prestasi Kerja (Single Entity)
  if (!data.prestasiKerja) {
    data.prestasiKerja = { uraian: "Dapat memberikan kinerja yang baik untuk mendukung kelancaran pelaksanaan tugas pokok dan fungsi jabatan." };
  } else if (typeof data.prestasiKerja === 'string') {
    data.prestasiKerja = { uraian: data.prestasiKerja };
  } else if (typeof data.prestasiKerja === 'object' && !data.prestasiKerja.uraian) {
    data.prestasiKerja = { uraian: "Dapat memberikan kinerja yang baik untuk mendukung kelancaran pelaksanaan tugas pokok dan fungsi jabatan." };
  }

  // Normalize Multi-Row Entities
  var toArrayOfObjects = function(val) {
    return Array.isArray(val) ? val : [];
  };
  data.tugasPokok = toArrayOfObjects(data.tugasPokok);
  data.bahanKerja = toArrayOfObjects(data.bahanKerja);
  data.perangkatKerja = toArrayOfObjects(data.perangkatKerja);
  data.tanggungJawab = toArrayOfObjects(data.tanggungJawab);
  data.wewenang = toArrayOfObjects(data.wewenang);
  data.korelasiJabatan = toArrayOfObjects(data.korelasiJabatan);
  data.kondisiLingkungan = toArrayOfObjects(data.kondisiLingkungan);
  data.risikoBahaya = toArrayOfObjects(data.risikoBahaya);

  // Guard jumlahHasil (bulat >= 1) + waktu numerik >= 0
  for (var i = 0; i < data.tugasPokok.length; i++) {
    var tp = data.tugasPokok[i] || {};
    var jh = Math.round(Number(tp.jumlahHasil) || 0);
    tp.jumlahHasil = jh < 1 ? 1 : jh;
    var wp = Number(tp.waktuPenyelesaian);
    tp.waktuPenyelesaian = (!wp || wp < 0) ? 0 : wp;
    data.tugasPokok[i] = tp;
  }

  // Guard analisisBebanKerja (Draf AI Pintar) — jika server belum menghitung, isi fallback
  if (!data.analisisBebanKerja || typeof data.analisisBebanKerja !== 'object') {
    data.analisisBebanKerja = {
      wkeTersimpan: 0,
      totalWaktuEfektifJam: 0,
      totalWaktuEfektifMenit: 0, // DEPRECATED: alias kompatibilitas
      kebutuhanPegawaiIdeal: 0,
      formasiIdeal: 0,
      catatan: ''
    };
  }

  return data;
}

function getMockAiAnjab_(namaJabatan, unitKerja, namaOPD) {
  var normalizedName = (namaJabatan || '').toLowerCase();
  
  var isFinancial = normalizedName.indexOf('keuangan') !== -1 || normalizedName.indexOf('bendahara') !== -1 || normalizedName.indexOf('akuntansi') !== -1;
  var isPolicy = normalizedName.indexOf('kebijakan') !== -1 || normalizedName.indexOf('penelaah') !== -1;

  if (isPolicy) {
    return {
      ikhtisarJabatan: "Melakukan kegiatan penelaahan, analisis, dan penyusunan draf rekomendasi kebijakan teknis di bidang " + unitKerja + " pada " + namaOPD + " sesuai ketentuan peraturan perundang-undangan agar pelayanan berjalan lancar.",
      kualifikasi: {
        pendidikanFormal: ["S-1 Administrasi Publik", "S-1 Kebijakan Publik", "S-1 Hukum", "S-1 Ilmu Sosial"],
        pendidikanPelatihan: ["Diklat Teknis Analisis Kebijakan", "Bimtek Penyusunan Nomenklatur Jabatan"],
        pengalamanKerja: ["Minimal 2 tahun di bidang analisis kebijakan atau administrasi publik"]
      },
      tugasPokok: [
        { nomorUrut: 1, uraianTugas: "Mengumpulkan bahan-bahan kerja dan regulasi terkait penelaahan kebijakan teknis di lingkungan " + unitKerja + ".", hasilKerja: "Berkas", waktuPenyelesaian: 3 },
        { nomorUrut: 2, uraianTugas: "Melakukan penelaahan dan identifikasi permasalahan kebijakan berdasarkan data empiris lapangan.", hasilKerja: "Dokumen", waktuPenyelesaian: 5 },
        { nomorUrut: 3, uraianTugas: "Menyusun draf rekomendasi dan usulan naskah kebijakan teknis untuk diajukan kepada atasan.", hasilKerja: "Naskah", waktuPenyelesaian: 6 },
        { nomorUrut: 4, uraianTugas: "Mengevaluasi pelaksanaan kebijakan teknis secara berkala untuk perbaikan masa depan.", hasilKerja: "Laporan", waktuPenyelesaian: 4 },
        { nomorUrut: 5, uraianTugas: "Melaporkan hasil pelaksanaan tugas secara berkala kepada atasan langsung.", hasilKerja: "Laporan", waktuPenyelesaian: 2 }
      ],
      hasilKerja: [
        "Dokumen hasil pengumpulan bahan dan regulasi kebijakan teknis",
        "Dokumen catatan penelaahan dan identifikasi permasalahan kebijakan",
        "Naskah draf rekomendasi kebijakan teknis",
        "Laporan evaluasi dan monitoring pelaksanaan kebijakan",
        "Laporan berkala hasil pelaksanaan tugas kepada pimpinan"
      ],
      bahanKerja: [
        { nomorUrut: 1, namaBahan: "Data dan Informasi Kebijakan", penggunaanDalamTugas: "Bahan penelaahan regulasi" },
        { nomorUrut: 2, namaBahan: "Instruksi Pimpinan", penggunaanDalamTugas: "Petunjuk arahan pelaksanaan tugas" },
        { nomorUrut: 3, namaBahan: "Laporan Kinerja Unit", penggunaanDalamTugas: "Bahan evaluasi kebijakan" },
        { nomorUrut: 4, namaBahan: "Peraturan Perundang-undangan", penggunaanDalamTugas: "Referensi hukum analisis" },
        { nomorUrut: 5, namaBahan: "Surat Masuk dan Disposisi", penggunaanDalamTugas: "Dasar penugasan analisis" }
      ],
      perangkatKerja: [
        { nomorUrut: 1, namaPerangkat: "Laptop dan Internet", penggunaanUntukTugas: "Menganalisis regulasi dan menyusun laporan" },
        { nomorUrut: 2, namaPerangkat: "Alat Tulis Kantor", penggunaanUntukTugas: "Mencatat poin penting telaahan" },
        { nomorUrut: 3, namaPerangkat: "SOP Pengelolaan Analisis", penggunaanUntukTugas: "Pedoman alur penelaahan" },
        { nomorUrut: 4, namaPerangkat: "Printer dan Scanner", penggunaanUntukTugas: "Mencetak dan memindai draf naskah" },
        { nomorUrut: 5, namaPerangkat: "Lemari Arsip Dokumen", penggunaanUntukTugas: "Menyimpan berkas fisik telaahan" }
      ],
      tanggungJawab: [
        { nomorUrut: 1, uraian: "Ketetapan rekomendasi kebijakan yang diusulkan" },
        { nomorUrut: 2, uraian: "Kerahasiaan dokumen dan kelancaran tugas penelaahan" },
        { nomorUrut: 3, uraian: "Akurasi data pendukung yang dianalisis" },
        { nomorUrut: 4, uraian: "Ketepatan waktu penyelesaian laporan evaluasi" },
        { nomorUrut: 5, uraian: "Kerapian penyimpanan berkas regulasi" }
      ],
      wewenang: [
        { nomorUrut: 1, uraian: "Meminta data pendukung ke unit terkait" },
        { nomorUrut: 2, uraian: "Memberikan masukan teknis kepada pimpinan" },
        { nomorUrut: 3, uraian: "Menolak data analisis yang tidak valid" },
        { nomorUrut: 4, uraian: "Mengatur tata letak penyimpanan arsip dinamis" },
        { nomorUrut: 5, uraian: "Memaraf draf surat rekomendasi kebijakan" }
      ],
      korelasiJabatan: [
        { nomorUrut: 1, namaJabatanTerkait: "Kepala Unit Kerja / Atasan", unitKerjaInstansi: unitKerja, dalamHal: "Menerima disposisi dan melaporkan hasil kerja" }
      ],
      kondisiLingkungan: [
        { nomorUrut: 1, aspek: "Tempat Kerja", faktor: "Di dalam ruangan" },
        { nomorUrut: 2, aspek: "Suhu", faktor: "Dingin/Sejuk" },
        { nomorUrut: 3, aspek: "Udara", faktor: "Segar" },
        { nomorUrut: 4, aspek: "Keadaan Ruangan", faktor: "Cukup Nyaman" },
        { nomorUrut: 5, aspek: "Letak", faktor: "Strategis" },
        { nomorUrut: 6, aspek: "Penerangan", faktor: "Terang" },
        { nomorUrut: 7, aspek: "Suara", faktor: "Tenang" },
        { nomorUrut: 8, aspek: "Keadaan Tempat Kerja", faktor: "Rapi" },
        { nomorUrut: 9, aspek: "Getaran", faktor: "Tidak ada" }
      ],
      risikoBahaya: [
        { nomorUrut: 1, namaRisiko: "Kelelahan mata dan otot punggung", penyebab: "Duduk terlalu lama bekerja di depan laptop" }
      ],
      syaratJabatan: {
        keterampilanKerja: ["Mengoperasikan komputer", "Menganalisis regulasi hukum", "Menulis laporan telaahan"],
        bakatKerja: ["G", "V", "Q"],
        temperamenKerja: ["D", "F", "I"],
        minatKerja: ["1b", "2b"],
        upayaFisik: ["Duduk", "Melihat", "Berbicara"],
        kondisiFisik: {
          jenisKelamin: "Laki-laki / Perempuan",
          umur: "Minimal 23 tahun",
          tinggiBadan: "155 cm",
          beratBadan: "Proporsional",
          posturBadan: "Tegak",
          penampilan: "Rapi"
        },
        fungsiPekerjaan: ["D2", "O6", "B7"]
      },
      prestasiKerja: {
        uraian: "Dapat memberikan kinerja yang baik untuk mendukung kelancaran pelaksanaan tugas pokok dan fungsi jabatan."
      }
    };
  } else if (isFinancial) {
    return {
      ikhtisarJabatan: "Mengelola administrasi penatausahaan keuangan, pembukuan, dan penyusunan laporan pertanggungjawaban anggaran di lingkungan " + unitKerja + " pada " + namaOPD + " secara transparan dan akuntabel.",
      kualifikasi: {
        pendidikanFormal: ["S-1 Akuntansi", "S-1 Manajemen Keuangan", "D-III Perpajakan"],
        pendidikanPelatihan: ["Bimtek Penatausahaan SIPD-RI", "Pelatihan Pengelolaan Keuangan Daerah"],
        pengalamanKerja: ["Minimal 2 tahun di bidang administrasi keuangan atau perbendaharaan"]
      },
      tugasPokok: [
        { nomorUrut: 1, uraianTugas: "Menerima, mencatat, dan memverifikasi kelengkapan berkas Surat Pertanggungjawaban (SPJ) pengeluaran.", hasilKerja: "Berkas", waktuPenyelesaian: 2 },
        { nomorUrut: 2, uraianTugas: "Memasukkan data transaksi penerimaan dan pengeluaran ke dalam sistem informasi aplikasi keuangan daerah (SIPD).", hasilKerja: "Data", waktuPenyelesaian: 3 },
        { nomorUrut: 3, uraianTugas: "Menyusun draf laporan realisasi anggaran bulanan dan tahunan sebagai bahan pertanggungjawaban.", hasilKerja: "Dokumen", waktuPenyelesaian: 8 },
        { nomorUrut: 4, uraianTugas: "Mengarsipkan dokumen transaksi belanja daerah secara teratur untuk mempermudah audit keuangan.", hasilKerja: "Berkas", waktuPenyelesaian: 3 },
        { nomorUrut: 5, uraianTugas: "Melaporkan hasil pelaksanaan penatausahaan keuangan secara berkala kepada atasan.", hasilKerja: "Laporan", waktuPenyelesaian: 2 }
      ],
      hasilKerja: [
        "Berkas Surat Pertanggungjawaban (SPJ) pengeluaran terverifikasi lengkap",
        "Buku pembukuan transaksi digital (SIPD) terisi lengkap",
        "Dokumen Laporan Realisasi Anggaran (LRA) bulanan/tahunan",
        "Arsip dokumen transaksi belanja daerah yang tertata rapi",
        "Laporan berkala penatausahaan keuangan kepada pimpinan"
      ],
      bahanKerja: [
        { nomorUrut: 1, namaBahan: "Berkas Kuitansi dan Nota Belanja", penggunaanDalamTugas: "Bahan verifikasi SPJ" },
        { nomorUrut: 2, namaBahan: "DPA (Dokumen Pelaksanaan Anggaran)", penggunaanDalamTugas: "Rujukan plafon anggaran belanja" },
        { nomorUrut: 3, namaBahan: "Buku Rekening Koran Bank", penggunaanDalamTugas: "Bahan rekonsiliasi kas" },
        { nomorUrut: 4, namaBahan: "Surat Perintah Membayar (SPM)", penggunaanDalamTugas: "Referensi pencairan dana" },
        { nomorUrut: 5, namaBahan: "Peraturan Kepala Daerah tentang APBD", penggunaanDalamTugas: "Dasar hukum alokasi belanja" }
      ],
      perangkatKerja: [
        { nomorUrut: 1, namaPerangkat: "Aplikasi SIPD / Penatausahaan Keuangan", penggunaanUntukTugas: "Input transaksi belanja" },
        { nomorUrut: 2, namaPerangkat: "Kalkulator dan Alat Tulis", penggunaanUntukTugas: "Menghitung nominal dan rekap manual" },
        { nomorUrut: 3, namaPerangkat: "Komputer dan Jaringan Internet", penggunaanUntukTugas: "Mengakses aplikasi keuangan daerah" },
        { nomorUrut: 4, namaPerangkat: "SOP Penatausahaan Keuangan", penggunaanUntukTugas: "Pedoman alur verifikasi berkas" },
        { nomorUrut: 5, namaPerangkat: "Stempel / Cap Dinas", penggunaanUntukTugas: "Validasi keabsahan dokumen" }
      ],
      tanggungJawab: [
        { nomorUrut: 1, uraian: "Keabsahan berkas kuitansi dan SPJ yang disetujui" },
        { nomorUrut: 2, uraian: "Kesesuaian saldo buku kas dengan saldo fisik kas" },
        { nomorUrut: 3, uraian: "Keamanan penyimpanan uang kas di brankas" },
        { nomorUrut: 4, uraian: "Ketepatan waktu pembayaran tagihan pihak ketiga" },
        { nomorUrut: 5, uraian: "Kerapian pengarsipan dokumen SPJ keuangan" }
      ],
      wewenang: [
        { nomorUrut: 1, uraian: "Menolak berkas pencairan anggaran yang tidak lengkap" },
        { nomorUrut: 2, uraian: "Meminta bukti pendukung pengeluaran riil" },
        { nomorUrut: 3, uraian: "Melakukan verifikasi kelayakan transaksi" },
        { nomorUrut: 4, uraian: "Mengatur brankas penyimpanan kas kecil" },
        { nomorUrut: 5, uraian: "Menandatangani kuitansi tanda terima dana" }
      ],
      korelasiJabatan: [
        { nomorUrut: 1, namaJabatanTerkait: "Pejabat Penatausahaan Keuangan (PPK)", unitKerjaInstansi: unitKerja, dalamHal: "Koordinasi verifikasi dan pengesahan SPJ" }
      ],
      kondisiLingkungan: [
        { nomorUrut: 1, aspek: "Tempat Kerja", faktor: "Di dalam ruangan" },
        { nomorUrut: 2, aspek: "Suhu", faktor: "Dingin/Sejuk" },
        { nomorUrut: 3, aspek: "Udara", faktor: "Bersih" },
        { nomorUrut: 4, aspek: "Keadaan Ruangan", faktor: "Nyaman" },
        { nomorUrut: 5, aspek: "Letak", faktor: "Datar" },
        { nomorUrut: 6, aspek: "Penerangan", faktor: "Terang" },
        { nomorUrut: 7, aspek: "Suara", faktor: "Tenang" },
        { nomorUrut: 8, aspek: "Keadaan Tempat Kerja", faktor: "Rapi" },
        { nomorUrut: 9, aspek: "Getaran", faktor: "Tidak ada" }
      ],
      risikoBahaya: [
        { nomorUrut: 1, namaRisiko: "Kelelahan mata dan stres", penyebab: "Beban kerja tinggi saat akhir tahun anggaran" }
      ],
      syaratJabatan: {
        keterampilanKerja: ["Mengoperasikan Excel tingkat lanjut", "Penatausahaan transaksi keuangan", "Rekonsiliasi bank"],
        bakatKerja: ["G", "N", "Q"],
        temperamenKerja: ["M", "T"],
        minatKerja: ["3a", "1b"],
        upayaFisik: ["Duduk", "Melihat", "Berbicara"],
        kondisiFisik: {
          jenisKelamin: "Laki-laki / Perempuan",
          umur: "Minimal 23 tahun",
          tinggiBadan: "155 cm",
          beratBadan: "Proporsional",
          posturBadan: "Tegak",
          penampilan: "Rapi"
        },
        fungsiPekerjaan: ["D2", "O6", "B7"]
      },
      prestasiKerja: {
        uraian: "Dapat memberikan kinerja yang baik untuk mendukung kelancaran pelaksanaan tugas pokok dan fungsi jabatan."
      }
    };
  } else {
    return {
      ikhtisarJabatan: "Melaksanakan kegiatan dukungan administrasi perkantoran, pengarsipan, pelayanan surat-menyurat di lingkungan " + unitKerja + " pada " + namaOPD + " sesuai petunjuk teknis.",
      kualifikasi: {
        pendidikanFormal: ["S-1 Manajemen", "S-1 Administrasi Negara", "D-III Perkantoran"],
        pendidikanPelatihan: ["Pelatihan Tata Naskah Dinas", "Bimtek Kearsipan Modern"],
        pengalamanKerja: ["Minimal 1 tahun di bidang kesekretariatan atau administrasi kantor"]
      },
      tugasPokok: [
        { nomorUrut: 1, uraianTugas: "Menerima, mencatat, dan menyortir surat masuk dan keluar sesuai dengan klasifikasi tata kearsipan.", hasilKerja: "Berkas", waktuPenyelesaian: 1 },
        { nomorUrut: 2, uraianTugas: "Menyusun draf surat undangan, nota dinas, dan administrasi surat keluar berdasarkan instruksi pimpinan.", hasilKerja: "Dokumen", waktuPenyelesaian: 2 },
        { nomorUrut: 3, uraianTugas: "Menyiapkan ruang rapat dan kelengkapan dokumen pendukung pertemuan koordinasi internal.", hasilKerja: "Kegiatan", waktuPenyelesaian: 3 },
        { nomorUrut: 4, uraianTugas: "Membuat laporan bulanan pelaksanaan kegiatan administrasi tata usaha untuk diserahkan ke atasan.", hasilKerja: "Laporan", waktuPenyelesaian: 4 },
        { nomorUrut: 5, uraianTugas: "Melakukan pengarsipan berkas dinas dan dokumen kepegawaian agar tertata rapi.", hasilKerja: "Arsip", waktuPenyelesaian: 1 }
      ],
      hasilKerja: [
        "Berkas pencatatan surat masuk dan surat keluar",
        "Dokumen draf surat undangan dan nota dinas",
        "Kegiatan fasilitasi sarana pertemuan rapat koordinasi",
        "Laporan bulanan pelaksanaan tata usaha",
        "Berkas dokumen arsip aktif yang tersusun rapi"
      ],
      bahanKerja: [
        { nomorUrut: 1, namaBahan: "Surat Masuk / Undangan dari OPD lain", penggunaanDalamTugas: "Bahan pencatatan agenda" },
        { nomorUrut: 2, namaBahan: "Konsep Memo dari Atasan", penggunaanDalamTugas: "Bahan pengetikan surat resmi" },
        { nomorUrut: 3, namaBahan: "Daftar Hadir Rapat", penggunaanDalamTugas: "Bahan rekap kehadiran pertemuan" },
        { nomorUrut: 4, namaBahan: "Berkas Surat Keluar", penggunaanDalamTugas: "Bahan registrasi nomor agenda" },
        { nomorUrut: 5, namaBahan: "Regulasi Tata Naskah Dinas", penggunaanDalamTugas: "Acuan format surat menyurat" }
      ],
      perangkatKerja: [
        { nomorUrut: 1, namaPerangkat: "Komputer dan Printer", penggunaanUntukTugas: "Mengetik dan mencetak surat dinas" },
        { nomorUrut: 2, namaPerangkat: "Buku Agenda Surat", penggunaanUntukTugas: "Registrasi fisik surat masuk/keluar" },
        { nomorUrut: 3, namaPerangkat: "Mesin Fotokopi / Scanner", penggunaanUntukTugas: "Menggandakan berkas pertemuan" },
        { nomorUrut: 4, namaPerangkat: "Jaringan Internet", penggunaanUntukTugas: "Mengirim email dinas eksternal" },
        { nomorUrut: 5, namaPerangkat: "Lemari / Map Snelhechter", penggunaanUntukTugas: "Menyimpan fisik surat dinas" }
      ],
      tanggungJawab: [
        { nomorUrut: 1, uraian: "Kerapian penyimpanan arsip surat dinas" },
        { nomorUrut: 2, uraian: "Ketepatan penyampaian surat masuk ke atasan" },
        { nomorUrut: 3, uraian: "Keamanan berkas penting kepegawaian" },
        { nomorUrut: 4, uraian: "Ketersediaan fasilitas ruang pertemuan" },
        { nomorUrut: 5, uraian: "Kecepatan distribusi surat keluar" }
      ],
      wewenang: [
        { nomorUrut: 1, uraian: "Meminta nomor surat dinas ke sekretariat" },
        { nomorUrut: 2, uraian: "Mengatur tata letak berkas arsip aktif" },
        { nomorUrut: 3, uraian: "Menolak menerima surat masuk tanpa tanda pengirim" },
        { nomorUrut: 4, uraian: "Mengatur jadwal penggunaan ruang rapat" },
        { nomorUrut: 5, uraian: "Meminta ATK untuk kebutuhan administrasi" }
      ],
      korelasiJabatan: [
        { nomorUrut: 1, namaJabatanTerkait: "Kepala Sub Bagian Umum", unitKerjaInstansi: unitKerja, dalamHal: "Menerima tugas harian dan melaporkan berkas" }
      ],
      kondisiLingkungan: [
        { nomorUrut: 1, aspek: "Tempat Kerja", faktor: "Di dalam ruangan" },
        { nomorUrut: 2, aspek: "Suhu", faktor: "Dingin/Sejuk" },
        { nomorUrut: 3, aspek: "Udara", faktor: "Segar" },
        { nomorUrut: 4, aspek: "Keadaan Ruangan", faktor: "Nyaman" },
        { nomorUrut: 5, aspek: "Letak", faktor: "Datar" },
        { nomorUrut: 6, aspek: "Penerangan", faktor: "Terang" },
        { nomorUrut: 7, aspek: "Suara", faktor: "Tenang" },
        { nomorUrut: 8, aspek: "Keadaan Tempat Kerja", faktor: "Rapi" },
        { nomorUrut: 9, aspek: "Getaran", faktor: "Tidak ada" }
      ],
      risikoBahaya: [
        { nomorUrut: 1, namaRisiko: "Kelelahan mata dan otot punggung", penyebab: "Bekerja di depan layar komputer secara rutin" }
      ],
      syaratJabatan: {
        keterampilanKerja: ["Korespondensi surat menyurat", "Pengarsipan arsip dinamis", "Komunikasi interpersonal"],
        bakatKerja: ["G", "V", "Q"],
        temperamenKerja: ["R", "T"],
        minatKerja: ["3a", "1a"],
        upayaFisik: ["Duduk", "Berjalan", "Mendengar", "Melihat"],
        kondisiFisik: {
          jenisKelamin: "Laki-laki / Perempuan",
          umur: "Minimal 20 tahun",
          tinggiBadan: "155 cm",
          beratBadan: "Proporsional",
          posturBadan: "Tegak",
          penampilan: "Rapi"
        },
        fungsiPekerjaan: ["D2", "O6", "B7"]
      },
      prestasiKerja: {
        uraian: "Dapat memberikan kinerja yang baik untuk mendukung kelancaran pelaksanaan tugas pokok dan fungsi jabatan."
      }
    };
  }
}

function readMultipleEntities_(entities, scopedUnitKerjaId) {
  var result = {};
  var misses = [];
  var requests = [];
  
  var cacheable = [
    'unitKerja', 'jabatan', 'users', 'settings', 'abk', 'referensiJabatan', 
    'tugasPokok', 'syaratJabatan', 'kualifikasi', 'bahanKerja', 'anomaliExclusion',
    'perangkatKerja', 'tanggungJawab', 'wewenang', 'korelasiJabatan',
    'kondisiLingkungan', 'risikoBahaya', 'prestasiKerja', 'hasilKerja'
  ];
  var cacheEntityTTL = {
    'unitKerja': 600,          // 10 menit
    'referensiJabatan': 1800,  // 30 menit
    'jabatan': 300,            // 5 menit
    'abk': 300,                // 5 menit
    'tugasPokok': 300,         // 5 menit
    'syaratJabatan': 300,      // 5 menit
    'kualifikasi': 300,        // 5 menit
    'bahanKerja': 300,         // 5 menit
    'perangkatKerja': 300,     // 5 menit
    'tanggungJawab': 300,      // 5 menit
    'wewenang': 300,           // 5 menit
    'korelasiJabatan': 300,    // 5 menit
    'kondisiLingkungan': 300,  // 5 menit
    'risikoBahaya': 300,       // 5 menit
    'prestasiKerja': 300,      // 5 menit
    'hasilKerja': 300,         // 5 menit
    'users': 300,              // 5 menit
    'settings': 300,           // 5 menit
    'anomaliExclusion': 300    // 5 menit
  };

  entities.forEach(function(ent) {
    var e = ent.trim();
    if (!e) return;
    
    var path = getFirebasePath_(e);
    var cacheKey = 'fb_' + path.replace(/\//g, '_');
    var isCacheable = cacheable.indexOf(e) !== -1;
    var cached = isCacheable ? getLargeCache_(cacheKey) : null;
    
    if (cached !== null && cached !== undefined) {
      var records = Object.keys(cached).map(function (key) {
        var item = cached[key];
        item.id = key;
        if (e === 'users') delete item.password;
        return item;
      });
      records.sort(function (a, b) {
        if (e === 'security_logs') {
          var timeA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
          var timeB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
          return timeB - timeA;
        }
        return (a.nomorUrut || 0) - (b.nomorUrut || 0);
      });
      result[e] = records;
    } else {
      misses.push({ entity: e, path: path, cacheKey: cacheKey, isCacheable: isCacheable });
      var url = FIREBASE_URL + '/' + path + '.json?auth=' + FIREBASE_SECRET;
      requests.push({
        url: url,
        method: 'get',
        headers: { 'Accept-Encoding': 'gzip' },
        muteHttpExceptions: true
      });
    }
  });

  if (requests.length > 0) {
    var responses = UrlFetchApp.fetchAll(requests);
    for (var i = 0; i < requests.length; i++) {
      var miss = misses[i];
      var res = responses[i];
      var allData = {};
      assertFirebaseOk_(res, 'BULK-GET ' + miss.entity);
      var text = res.getContentText();
      if (text && text !== 'null') {
        allData = JSON.parse(text);
      }
      
      if (miss.isCacheable && allData && Object.keys(allData).length > 0) {
        var ttl = cacheEntityTTL[miss.entity] || 300;
        putLargeCache_(miss.cacheKey, allData, ttl);
      }
      
      var records = Object.keys(allData).map(function (key) {
        var item = allData[key];
        item.id = key;
        if (miss.entity === 'users') delete item.password;
        return item;
      });
      records.sort(function (a, b) {
        if (miss.entity === 'security_logs') {
          var timeA = a.timestamp ? new Date(a.timestamp).getTime() : 0;
          var timeB = b.timestamp ? new Date(b.timestamp).getTime() : 0;
          return timeB - timeA;
        }
        return (a.nomorUrut || 0) - (b.nomorUrut || 0);
      });
      
      result[miss.entity] = records;
    }
  }

  // Optional scoping per unitKerjaId untuk mengecilkan ukuran payload response operator OPD
  if (scopedUnitKerjaId) {
    var allowedUnits = getAllowedUnitKerjaIds_(scopedUnitKerjaId);
    var allowedJabatanSet = {};
    if (result.jabatan) {
      result.jabatan = result.jabatan.filter(function(j) {
        if (j && j.unitKerjaId && allowedUnits[j.unitKerjaId]) {
          allowedJabatanSet[j.id] = true;
          return true;
        }
        return false;
      });
    } else {
      var cachedJabs = cachedFbGet_(getFirebasePath_('jabatan'), 300) || {};
      Object.keys(cachedJabs).forEach(function(jId) {
        var j = cachedJabs[jId];
        if (j && j.unitKerjaId && allowedUnits[j.unitKerjaId]) {
          allowedJabatanSet[jId] = true;
        }
      });
    }
    var childFilterEntities = [
      'abk', 'tugasPokok', 'bahanKerja', 'perangkatKerja', 'tanggungJawab',
      'wewenang', 'korelasiJabatan', 'kondisiLingkungan', 'risikoBahaya',
      'syaratJabatan', 'kualifikasi', 'prestasiKerja', 'hasilKerja'
    ];
    childFilterEntities.forEach(function(cEnt) {
      if (result[cEnt]) {
        result[cEnt] = result[cEnt].filter(function(r) {
          var jId = r ? (r.jabatanId || r.id) : '';
          return !!allowedJabatanSet[jId];
        });
      }
    });
  }
  
  return result;
}

// Reset isian & statistik Anjab (laporan 2026-10-07): record dihitung "berisi"
// hanya bila punya konten nyata. Record kosong (hasil "Reset Isian" yang dulu
// ditulis ulang sebagai record kosong) tidak lagi dihitung terisi oleh
// getAnjabStatusSummary_, dan dihapus oleh saveBulkAnjabData_.
function anjabRowHasContent_(row) {
  if (!row || typeof row !== 'object') return false;
  var meta = { jabatanId: 1, id: 1, createdAt: 1, updatedAt: 1 };
  function hasValue(v) {
    if (v == null) return false;
    if (typeof v === 'string') return v.trim() !== '' && v !== '-';
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === 'object') {
      var ks = Object.keys(v);
      for (var j = 0; j < ks.length; j++) {
        if (hasValue(v[ks[j]])) return true;
      }
      return false;
    }
    return true;
  }
  var keys = Object.keys(row);
  for (var i = 0; i < keys.length; i++) {
    if (meta[keys[i]]) continue;
    if (hasValue(row[keys[i]])) return true;
  }
  return false;
}

function getAnjabStatusSummary_() {
  var cacheKey = 'fb_' + CURRENT_TAHUN + '_statusSummary';
  var cached = getLargeCache_(cacheKey);
  if (cached !== null && cached !== undefined) {
    return cached;
  }

  // 1. ABK filled IDs
  var abkData = cachedFbGet_(getFirebasePath_('abk'), 300) || {};
  var abkFilledSet = {};
  Object.keys(abkData).forEach(function(k) {
    var item = abkData[k];
    var jId = (item && item.jabatanId) ? item.jabatanId : k;
    if (jId) abkFilledSet[jId] = true;
  });

  // 2. Anjab filled IDs (tugasPokok, syaratJabatan, kualifikasi, bahanKerja)
  var anjabFilledSet = {};
  var entities = ['tugasPokok', 'syaratJabatan', 'kualifikasi', 'bahanKerja'];
  var requests = [];
  var misses = [];

  entities.forEach(function(ent) {
    var p = getFirebasePath_(ent);
    var cKey = 'fb_' + p.replace(/\//g, '_');
    var cData = getLargeCache_(cKey);
    if (cData !== null && cData !== undefined) {
      Object.keys(cData).forEach(function(k) {
        var row = cData[k];
        if (row && row.jabatanId && anjabRowHasContent_(row)) anjabFilledSet[row.jabatanId] = true;
      });
    } else {
      misses.push({ entity: ent, cacheKey: cKey, path: p });
      requests.push({
        url: FIREBASE_URL + '/' + p + '.json?auth=' + FIREBASE_SECRET,
        method: 'get',
        headers: { 'Accept-Encoding': 'gzip' },
        muteHttpExceptions: true
      });
    }
  });

  if (requests.length > 0) {
    var responses = UrlFetchApp.fetchAll(requests);
    for (var i = 0; i < requests.length; i++) {
      var miss = misses[i];
      var res = responses[i];
      assertFirebaseOk_(res, 'SUMMARY-GET ' + miss.entity);
      var text = res.getContentText();
      if (text && text !== 'null') {
        var data = JSON.parse(text);
        putLargeCache_(miss.cacheKey, data, 300);
        Object.keys(data).forEach(function(k) {
          var row = data[k];
          if (row && row.jabatanId && anjabRowHasContent_(row)) anjabFilledSet[row.jabatanId] = true;
        });
      }
    }
  }

  var result = {
    anjabFilled: Object.keys(anjabFilledSet),
    abkFilled: Object.keys(abkFilledSet)
  };

  putLargeCache_(cacheKey, result, 300);
  return result;
}

function getBulkAnjabByUnit_(unitKerjaId) {
  var allReqEntities = [
    'abk', 'tugasPokok', 'bahanKerja', 'perangkatKerja',
    'tanggungJawab', 'wewenang', 'korelasiJabatan',
    'kondisiLingkungan', 'risikoBahaya', 'syaratJabatan',
    'kualifikasi', 'prestasiKerja', 'hasilKerja'
  ];

  var bulk = readMultipleEntities_(allReqEntities);
  if (!unitKerjaId) {
    return bulk;
  }

  var allJabatan = cachedFbGet_(getFirebasePath_('jabatan'), 300) || {};
  var jbtIdSet = {};
  Object.keys(allJabatan).forEach(function(key) {
    var j = allJabatan[key];
    if (j.unitKerjaId === unitKerjaId) {
      jbtIdSet[key] = true;
    }
  });

  var filteredResult = {};
  allReqEntities.forEach(function(ent) {
    var items = bulk[ent] || [];
    filteredResult[ent] = items.filter(function(item) {
      var jId = item.jabatanId || item.id;
      return !!jbtIdSet[jId];
    });
  });

  return filteredResult;
}

// =============================================
// DATABASE BACKUP & RESTORE
// =============================================

function exportFullDatabase_() {
  var fullData = fbGet_('') || {};
  
  // Sanitasi node users: jangan ekspor hash password
  if (fullData.users && typeof fullData.users === 'object') {
    for (var uId in fullData.users) {
      if (fullData.users[uId]) {
        if (fullData.users[uId].password) {
          delete fullData.users[uId].password;
          fullData.users[uId]._hasPassword = true;
        }
      }
    }
  }

  // Sanitasi node settings: jangan ekspor kunci API AI mentah (dukung aiConfig maupun ai)
  var aiNodes = ['aiConfig', 'ai'];
  if (fullData.settings && typeof fullData.settings === 'object') {
    for (var a = 0; a < aiNodes.length; a++) {
      var ai = fullData.settings[aiNodes[a]];
      if (ai && typeof ai === 'object') {
        for (var k in ai) {
          if (k.toLowerCase().indexOf('apikey') !== -1 || k.toLowerCase().indexOf('secret') !== -1 || k === 'savedKeys') {
            delete ai[k];
          }
        }
      }
    }
  }

  return {
    app: 'SIANJAB_ABK',
    version: '1.0',
    timestamp: new Date().toISOString(),
    exportedAt: new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }),
    sanitized: true,
    data: fullData
  };
}

function restoreFullDatabase_(backupPayload, currentUser) {
  var restoredData = (backupPayload && backupPayload.data && typeof backupPayload.data === 'object')
    ? backupPayload.data
    : backupPayload;
  if (!restoredData || typeof restoredData !== 'object' || Object.keys(restoredData).length === 0) {
    throw new Error('Payload backup tidak valid: Node data utama tidak ditemukan.');
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    throw new Error('Server sedang sibuk memproses transaksi database lain. Silakan coba beberapa saat lagi.');
  }

  try {
    // Preservasi kredensial akun aktif jika file backup tidak memiliki password
    var existingUsers = fbGet_('users') || {};
    if (restoredData.users && typeof restoredData.users === 'object') {
      for (var uId in restoredData.users) {
        var rUser = restoredData.users[uId];
        if (rUser && !rUser.password && existingUsers[uId] && existingUsers[uId].password) {
          rUser.password = existingUsers[uId].password;
        }
        delete rUser._hasPassword;
      }
    }

    // Preservasi kredensial AI jika file backup tidak menyertakannya (dukung aiConfig maupun ai)
    var existingAi = fbGet_('settings/aiConfig') || fbGet_('settings/ai') || {};
    var rAi = (restoredData.settings && typeof restoredData.settings === 'object')
      ? (restoredData.settings.aiConfig || restoredData.settings.ai)
      : null;
    if (rAi && typeof rAi === 'object') {
      for (var aiKey in existingAi) {
        if (!rAi[aiKey] && (aiKey.toLowerCase().indexOf('apikey') !== -1 || aiKey === 'savedKeys')) {
          rAi[aiKey] = existingAi[aiKey];
        }
      }
    }

    // Eksekusi penulisan node utama
    var rootKeys = Object.keys(restoredData);
    for (var i = 0; i < rootKeys.length; i++) {
      var key = rootKeys[i];
      fbPut_(key, restoredData[key]);
    }

    invalidateAllCaches_();
    logSecurityEvent_({
      timestamp: new Date().toISOString(),
      event: 'RESTORE_DATABASE',
      user: currentUser ? (currentUser.username || currentUser.nama) : 'System Admin',
      details: 'Database restored safely (' + rootKeys.length + ' top-level nodes restored, credentials preserved)'
    });

    return {
      success: true,
      message: 'Database berhasil dipulihkan (' + rootKeys.length + ' node utama ter-update, kredensial pengguna diamankan)',
      restoredKeysCount: rootKeys.length
    };
  } finally {
    lock.releaseLock();
  }
}

function logSecurityEvent_(eventObj) {
  try {
    fbPost_('security_logs', eventObj);
    rotateSecurityLogs_();
  } catch (err) {
    Logger.log('Failed to log security event: ' + err.message);
  }
}

// =============================================
// VERIFIKASI SPT DIGITAL (SERVER-SIDE PROXY)
// =============================================

function checkSptOpd_(unitKerjaId) {
  if (!unitKerjaId) {
    return { success: false, hasSubmitted: false, message: 'Unit Kerja ID wajib diisi.' };
  }
  var unit = readRecord_('unitKerja', unitKerjaId);
  var opdName = (unit && unit.nama) ? unit.nama : '';
  if (!opdName) {
    return { success: false, hasSubmitted: false, message: 'Nama Unit Kerja / OPD tidak ditemukan.' };
  }
  var props = PropertiesService.getScriptProperties();
  // A9 (audit 2026-10-07): fail-closed — tanpa fallback URL/token hardcoded.
  // Bila properti belum diisi, integrasi gagal keras (konsisten INTEGRATION_TOKEN).
  var sptUrl = props.getProperty('SPT_DIGITAL_URL');
  var sptToken = props.getProperty('SPT_DIGITAL_TOKEN');
  if (!sptUrl || !sptToken) {
    throw new Error('Integrasi SPT Digital belum dikonfigurasi: SPT_DIGITAL_URL dan SPT_DIGITAL_TOKEN wajib diisi di Script Properties.');
  }
  var checkUrl = sptUrl + '?action=checkSpt&opd=' + encodeURIComponent(opdName) + '&integrasi=SIANJAB&token=' + encodeURIComponent(sptToken);
  try {
    var response = UrlFetchApp.fetch(checkUrl, { muteHttpExceptions: true });
    var resJson = JSON.parse(response.getContentText());
    if (resJson.status === 'success' && resJson.hasSubmitted) {
      return {
        success: true,
        hasSubmitted: true,
        namaAdmin: resJson.namaAdmin || resJson.adminNama || resJson.penandatanganNama || '',
        nipAdmin: resJson.nipAdmin || resJson.adminNip || resJson.penandatanganNip || ''
      };
    }
    return {
      success: true,
      hasSubmitted: false,
      message: 'OPD "' + opdName + '" belum mengisi SPT Digital untuk kegiatan SIANJAB.'
    };
  } catch (err) {
    return { success: false, hasSubmitted: false, message: 'Gagal menghubungi server SPT Digital: ' + err.toString() };
  }
}

// =============================================
// MIGRASI WKE ABK LAMA -> STANDAR 1250 JAM (75000 MENIT)
// =============================================
/**
 * Migrasi data ABK lama yang memakai WKE non-standar (mis. 72000 menit atau
 * nilai di luar 1250 jam/75000 menit) agar seluruh histori berhitung dengan
 * WKE standar. Logika (sesuai rumus kebijakan: waktu efektif = waktu × volume):
 *  - Satuan menit: WKE diubah ke 75000. totalWaktuEfektif (menit) TIDAK diubah
 *    (waktu × volume adalah fakta riil, bukan hasil WKE). Total kebutuhan
 *    dihitung ulang = totalWaktuEfektif / 75000; formasi pembulatan dihitung
 *    ulang lalu menerapkan batas jenis jabatan (struktural = 1; pelaksana /
 *    fungsional min 2).
 *  - Satuan jam: WKE diubah ke 1250 bila berbeda; total & kebutuhan dihitung
 *    ulang dengan cara yang sama (total dalam jam / 1250).
 *  - ABK tanpa satuan dianggap 'menit' bila wke besar (>=1000) atau 'jam'
 *    bila wke kecil, mengikuti konvensi aplikasi.
 * Fungsi ini HANYA dipanggil manual dari editor Apps Script (bukan via
 * doGet/doPost), wajib dijalankan dry-run dulu: migrateOldAbkWke_(true).
 */
function migrateOldAbkWke_(dryRun) {
  var startMs = Date.now();
  var timeoutMs = 5 * 60 * 1000; // guard kuota eksekusi 6 menit
  var tahunList = [2026, 2025]; // ABK adalah entity per-tahun
  var ringkasan = {
    dryRun: !!dryRun,
    tahunSaatIni: CURRENT_TAHUN,
    perTahun: {},
    totalKena: 0
  };

  for (var t = 0; t < tahunList.length; t++) {
    var tahun = tahunList[t];
    if (Date.now() - startMs > timeoutMs) {
      Logger.log('TIMEOUT guard: hentikan sebelum tahun ' + tahun);
      break;
    }
    var path = tahun + '/abk';
    var all;
    try {
      all = fbGet_(path);
    } catch (eGet) {
      // Tahun belum punya data abk -> skip
      Logger.log('Tahun ' + tahun + ': tidak ada data abk (skip). ' + eGet.message);
      continue;
    }
    if (!all) {
      Logger.log('Tahun ' + tahun + ': kosong (skip).');
      continue;
    }

    // PRF-06: Baca seluruh jabatan tahun ini 1 kali di luar loop (menggantikan N panggilan fbGet_ per item)
    var allJabatanTahun = {};
    try {
      allJabatanTahun = fbGet_(tahun + '/jabatan') || {};
    } catch (eJAll) {
      allJabatanTahun = {};
    }

    var updatePayload = {}; // PATCH multipath dalam satu request
    var count = 0;
    var detail = {
      wke72000: 0,
      wke1350: 0,
      wkeLain: 0,
      sudahStandar: 0,
      patched: 0
    };

    for (var id in all) {
      if (!Object.prototype.hasOwnProperty.call(all, id)) continue;
      var abk = all[id];
      if (!abk || typeof abk !== 'object') continue;
      if (Date.now() - startMs > timeoutMs) break;

      var wkeLama = Number(abk.wke) || 0;
      var satuan = String(abk.waktuSatuan || (wkeLama >= 1000 ? 'menit' : 'jam'));
      var wkeStandar = satuan === 'menit' ? 75000 : 1250;

      // Sudah standar? lewati (tidak menyentuh data yang sudah sesuai)
      if (wkeLama === wkeStandar && abk.kategori === 'pegawai') {
        detail.sudahStandar++; continue;
      }

      var rows = Array.isArray(abk.rows) ? abk.rows : [];
      var totalWaktuEfektif = 0;
      for (var i = 0; i < rows.length; i++) {
        var r = rows[i] || {};
        totalWaktuEfektif += (Number(r.waktu) || 0) * (Number(r.volume) || 0);
      }
      var kebutuhan = wkeStandar > 0 ? totalWaktuEfektif / wkeStandar : 0;

      var jbt = allJabatanTahun[id] || null;
      var jenis = (jbt && jbt.jenisJabatan) ? jbt.jenisJabatan : '';

      var kategori = getKategoriServer_(jenis); // 'struktural' | 'fungsional' | 'pelaksana' | 'lainnya'
      var pembulatan = kebutuhan > 0 ? (kebutuhan < 1.5 ? 1 : Math.round(kebutuhan)) : 0;
      if (kategori === 'struktural') { pembulatan = pembulatan > 0 ? 1 : 0; }
      else if ((kategori === 'pelaksana' || kategori === 'fungsional') && pembulatan > 0 && pembulatan < 2) { pembulatan = 2; }

      var catatanMigrasi = '[Migrasi WKE ' + (dryRun ? '[DRY-RUN]' : '') + ': ' + wkeLama + ' -> ' + wkeStandar + ' (' + satuan + ')] ';
      var patch = {
        wke: wkeStandar,
        waktuSatuan: satuan,
        totalWaktuEfektif: totalWaktuEfektif,
        totalKebutuhan: kebutuhan,
        formasiPembulatan: pembulatan,
        kategori: 'pegawai',
        catatanMigrasiWke: catatanMigrasi + 'total kebutuhan ' + Math.round(kebutuhan * 10000) / 10000 + ', formasi ' + pembulatan +
          '. Baris tugas & volume TIDAK diubah - hanya rumus penyebut yang dinormalisasi.'
      };
      updatePayload[id] = patch;

      // Klasifikasi untuk laporan
      if (wkeLama === 72000) detail.wke72000++;
      else if (wkeLama === 1350) detail.wke1350++;
      else if (wkeLama !== wkeStandar) detail.wkeLain++;
      count++;
    }

    if (Object.keys(updatePayload).length === 0) {
      Logger.log('Tahun ' + tahun + ': tidak ada yang perlu dinormalisasi.');
      ringkasan.perTahun[tahun] = { kena: 0, detail: detail };
      continue;
    }

    ringkasan.totalKena += count;
    detail.patched = count;
    ringkasan.perTahun[tahun] = { kena: count, detail: detail };

    if (dryRun) {
      Logger.log('Tahun ' + tahun + ' [DRY-RUN]: akan PATCH ' + count + ' ABK: ' + JSON.stringify(detail));
    } else {
      // BACKUP dulu sebelum tulis (snapshot penuh path tahun/abk)
      var backupPath = 'backup/migrasi-wke/' + tahun + '/' + new Date().toISOString().replace(/[.:]/g, '-');
      fbPut_(backupPath, all);
      // PATCH sekaligus (multipath) untuk minimalisasi penulisan
      var url = FIREBASE_URL + '/' + path + '.json?auth=' + FIREBASE_SECRET;
      var resPatch = UrlFetchApp.fetch(url, {
        method: 'patch',
        contentType: 'application/json',
        payload: JSON.stringify(updatePayload),
        muteHttpExceptions: true
      });
      assertFirebaseOk_(resPatch, 'PATCH ' + path);
      Logger.log('Tahun ' + tahun + ': PATCH sukses ' + count + ' ABK (backup di ' + backupPath + ').');
      invalidateCache_('abk');
    }
  }
  Logger.log('MIGRASI ' + (dryRun ? 'DRY-RUN' : 'SELESAI') + ': total ' + ringkasan.totalKena + ' ABK. Ringkasan: ' + JSON.stringify(ringkasan));
  return ringkasan;
}

/**
 * Ikat kategori jenis jabatan di server (paritas dengan klien).
 */
function getKategoriServer_(jenisJabatan) {
  var j = String(jenisJabatan || '').toLowerCase();
  if (j.indexOf('pimpinan tinggi') !== -1 || j.indexOf('administrator') !== -1 ||
      j.indexOf('pengawas') !== -1 || j.indexOf('struktural') !== -1) return 'struktural';
  if (j.indexOf('fungsional') !== -1) return 'fungsional';
  if (j.indexOf('pelaksana') !== -1) return 'pelaksana';
  return 'lainnya';
}

/**
 * Pembersih ABK yatim/orphan & data uji: hapus abk yang jabatan induknya
 * sudah tidak ada, atau yang barisnya masih “urtu1/urtu2/hk1/jk2/test/coba”
 * (artefak percobaan). Jalankan manual dari editor Apps Script, bukan via web.
 * Dry-run dulu: cleanupTestAbk_(true) — hanya laporan; cleanupTestAbk_(false)
 * akan backup dulu setiap record lalu menghapusnya per tahun.
 */
function cleanupTestAbk_(dryRun) {
  var startMs = Date.now();
  var timeoutMs = 5 * 60 * 1000;
  var tahunList = [2026, 2025];
  var polaUji = /(^|\b)(urtu\d*|test|coba|percobaan|dummy)(\b|$)/i;
  var ringkasan = { dryRun: !!dryRun, perTahun: {}, totalTarget: 0 };

  for (var t = 0; t < tahunList.length; t++) {
    var tahun = tahunList[t];
    if (Date.now() - startMs > timeoutMs) break;
    var pathAbk = tahun + '/abk';
    var allAbk, allJbt;
    try { allAbk = fbGet_(pathAbk); } catch (eAbk) { continue; }
    if (!allAbk) continue;
    try { allJbt = fbGet_(tahun + '/jabatan') || {}; } catch (eJbt) { allJbt = {}; }

    var targets = {};
    Object.keys(allAbk).forEach(function (id) {
      var a = allAbk[id];
      if (!a || typeof a !== 'object') return;
      var jabatanAda = !!(allJbt[id] && typeof allJbt[id] === 'object');
      var rows = Array.isArray(a.rows) ? a.rows : [];
      var semuaRow = rows.length > 0;
      rows.forEach(function (r) {
        var nama = String((r && r.tugas) || '');
        var sat = String((r && r.satuan) || '');
        if (!polaUji.test(nama) && !polaUji.test(sat)) semuaRow = false;
      });
      var alasan = [];
      if (!jabatanAda) alasan.push('orphan: jabatan induk tidak ada');
      if (semuaRow) alasan.push('data uji (urasian “urtu”/flag test)');
      if (alasan.length > 0) targets[id] = { alasan: alasan.join('; '), snapshot: a };
    });

    ringkasan.perTahun[tahun] = { target: Object.keys(targets).length, detail: [] };
    Object.keys(targets).forEach(function (id) {
      ringkasan.perTahun[tahun].detail.push({ id: id, alasan: targets[id].alasan });
    });
    ringkasan.totalTarget += Object.keys(targets).length;

    if (Object.keys(targets).length === 0) {
      Logger.log('Tahun ' + tahun + ': tidak ada ABK yatim/data uji.');
      continue;
    }

    if (dryRun) {
      Logger.log('Tahun ' + tahun + ' [DRY-RUN] target hapus ' + Object.keys(targets).length + ': ' + JSON.stringify(ringkasan.perTahun[tahun].detail));
    } else {
      var backupPath = 'backup/cleanup-test-abk/' + tahun + '/' + new Date().toISOString().replace(/[.:]/g, '-');
      var snapshot = {};
      Object.keys(targets).forEach(function (id2) { snapshot[id2] = targets[id2].snapshot; });
      fbPut_(backupPath, snapshot);
      // PATCH null menghapus node dalam satu request
      var nullPayload = {};
      Object.keys(targets).forEach(function (id3) { nullPayload[id3] = null; });
      var url = FIREBASE_URL + '/' + pathAbk + '.json?auth=' + FIREBASE_SECRET;
      var resPatch = UrlFetchApp.fetch(url, {
        method: 'patch', contentType: 'application/json',
        payload: JSON.stringify(nullPayload), muteHttpExceptions: true
      });
      assertFirebaseOk_(resPatch, 'PATCH hapus ' + pathAbk);
      Logger.log('Tahun ' + tahun + ': hapus ' + Object.keys(targets).length + ' abk (backup di ' + backupPath + ')');
      invalidateCache_('abk');
    }
  }
  Logger.log('CLEANUP ' + (dryRun ? 'DRY-RUN' : 'SELESAI') + ': ' + ringkasan.totalTarget + ' target. ' + JSON.stringify(ringkasan));
  return ringkasan;
}



