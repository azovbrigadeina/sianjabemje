/**
 * Header request untuk dua target backend yang aturan CORS-nya berbeda.
 *
 * Google Apps Script (GAS) TIDAK menangani preflight OPTIONS. Menambahkan
 * `Authorization` membuat request menjadi non-simple sehingga browser
 * mengirim preflight yang gagal → fetch reject "Failed to fetch".
 * Karena itu token ke GAS tetap lewat query string, bukan header.
 *
 * Homeserver (server.js) mendukung CORS + preflight, jadi token aman
 * dikirim lewat header Authorization.
 */
export interface RequestHeaderOptions {
  isWriteOperation: boolean;
  token?: string;
  sendAuthorization: boolean;
}

export function buildRequestHeaders({
  isWriteOperation,
  token,
  sendAuthorization,
}: RequestHeaderOptions): Record<string, string> {
  const headers: Record<string, string> = {};
  if (isWriteOperation) {
    headers['Content-Type'] = 'text/plain';
  }
  if (sendAuthorization && token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}
