import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRequestHeaders } from './request-headers.ts';

test('GAS tidak dikirimi Authorization karena preflight CORS-nya tidak didukung', () => {
  const headers = buildRequestHeaders({
    isWriteOperation: true,
    token: 'token-abc',
    sendAuthorization: false,
  });
  assert.equal(headers.Authorization, undefined);
  assert.equal(headers['Content-Type'], 'text/plain');
});

test('Homeserver tetap menerima Authorization Bearer', () => {
  const headers = buildRequestHeaders({
    isWriteOperation: false,
    token: 'token-abc',
    sendAuthorization: true,
  });
  assert.equal(headers.Authorization, 'Bearer token-abc');
  assert.equal(headers['Content-Type'], undefined);
});

test('tanpa token tidak ada Authorization meski target mengizinkan', () => {
  const headers = buildRequestHeaders({
    isWriteOperation: false,
    token: '',
    sendAuthorization: true,
  });
  assert.equal(headers.Authorization, undefined);
});
