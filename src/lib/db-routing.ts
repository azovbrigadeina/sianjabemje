import { isHomeserverNetworkFailure } from './homeserver-failure.ts';

/**
 * Keputusan backend: bebaa (Homeserver) adalah database utama, Firebase RTDB
 * hanya cadangan (write-behind). GAS dipakai saat mode di-switch ke RTDB atau
 * saat circuit breaker terbuka karena bebaa tidak terjangkau.
 *
 * Catatan CORS: GAS (Apps Script) tidak menangani preflight OPTIONS, sehingga
 * request ke GAS wajib "simple" (tanpa header Authorization). Semua aksi yang
 * butuh header Authorization — termasuk login dan draf Anjab AI — harus lewat
 * bebaa; bila bebaa mati, fallback GAS tetap dipakai tanpa header tersebut.
 */

export type DbMode = 'HOMESERVER' | 'RTDB';

export function resolveDbMode(stored: string | null | undefined): DbMode {
  return stored === 'RTDB' ? 'RTDB' : 'HOMESERVER';
}

export interface RoutingInput {
  action: string;
  mode: DbMode;
  url: string;
  circuitOpenUntil: number;
  now: number;
}

/**
 * Aksi yang WAJIB lewat bebaa (database & otoritas utama): login, logout,
 * dan AI. Berlaku juga saat mode data sedang RTDB; hanya circuit breaker /
 * URL kosong yang mengembalikannya ke GAS.
 */
export const PRIMARY_ACTIONS = ['login', 'logout', 'generateAnjabWithAI', 'generateAnjabAi', 'testAiConnection'];

export function shouldRouteToHomeserver({ action, mode, url, circuitOpenUntil, now }: RoutingInput): boolean {
  if (!action) return false;
  if (!url) return false;
  if (now < circuitOpenUntil) return false;
  if (PRIMARY_ACTIONS.includes(action)) return true;
  return mode === 'HOMESERVER';
}

export interface FallbackInput {
  action: string;
  httpStatus: number;
  message: string;
}

export function shouldFallbackToGas({ action, httpStatus, message }: FallbackInput): boolean {
  // Login/logout selalu boleh dicoba ke GAS: daftar user bebaa bisa basi
  // (operator baru dibuat via GAS saat outage) dan logout harus tetap tercabut.
  if (action === 'login' || action === 'logout') return true;

  if (!isHomeserverNetworkFailure(httpStatus, message)) return false;

  if (PRIMARY_ACTIONS.includes(action)) {
    // 500/501 = bebaa hidup tapi GAS/proxy-nya error → jangan ulangi (biaya AI).
    // 0/502/503/504 atau pesan "tidak terjangkau" = bebaa mati → boleh fallback.
    return httpStatus === 0 || httpStatus >= 502;
  }
  return true;
}
