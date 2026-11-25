import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveDbMode, shouldRouteToHomeserver } from './db-routing.ts';

const HS = 'https://bebaa-server-1.tail56d53d.ts.net:8443';

test('browser tanpa preferensi memakai HOMESERVER (bebaa) sebagai utama', () => {
  assert.equal(resolveDbMode(null), 'HOMESERVER');
  assert.equal(resolveDbMode(''), 'HOMESERVER');
  assert.equal(resolveDbMode('ngawur'), 'HOMESERVER');
});

test('pilihan admin tersimpan tetap dihormati', () => {
  assert.equal(resolveDbMode('HOMESERVER'), 'HOMESERVER');
  assert.equal(resolveDbMode('RTDB'), 'RTDB');
});

test('login dirutekan ke bebaa, bukan GAS', () => {
  assert.equal(
    shouldRouteToHomeserver({ action: 'login', mode: 'HOMESERVER', url: HS, circuitOpenUntil: 0, now: 1000 }),
    true
  );
});

test('login tetap ke bebaa walau mode data sedang RTDB (safe switch)', () => {
  assert.equal(
    shouldRouteToHomeserver({ action: 'login', mode: 'RTDB', url: HS, circuitOpenUntil: 0, now: 1000 }),
    true
  );
});

test('draf Anjab AI dirutekan ke bebaa, bukan GAS', () => {
  assert.equal(
    shouldRouteToHomeserver({ action: 'generateAnjabWithAI', mode: 'HOMESERVER', url: HS, circuitOpenUntil: 0, now: 1000 }),
    true
  );
  assert.equal(
    shouldRouteToHomeserver({ action: 'testAiConnection', mode: 'HOMESERVER', url: HS, circuitOpenUntil: 0, now: 1000 }),
    true
  );
  assert.equal(
    shouldRouteToHomeserver({ action: 'generateAnjabWithAI', mode: 'RTDB', url: HS, circuitOpenUntil: 0, now: 1000 }),
    true
  );
});

test('logout dirutekan ke bebaa agar pencabutan token berlaku', () => {
  assert.equal(
    shouldRouteToHomeserver({ action: 'logout', mode: 'HOMESERVER', url: HS, circuitOpenUntil: 0, now: 1000 }),
    true
  );
  assert.equal(
    shouldRouteToHomeserver({ action: 'logout', mode: 'RTDB', url: HS, circuitOpenUntil: 0, now: 1000 }),
    true
  );
});

test('aksi paksa tetap menghormati circuit breaker dan URL kosong', () => {
  assert.equal(
    shouldRouteToHomeserver({ action: 'login', mode: 'HOMESERVER', url: HS, circuitOpenUntil: 5000, now: 1000 }),
    false
  );
  assert.equal(
    shouldRouteToHomeserver({ action: 'login', mode: 'HOMESERVER', url: '', circuitOpenUntil: 0, now: 1000 }),
    false
  );
});

test('mode RTDB (safe switch) mengembalikan semua ke GAS + RTDB', () => {
  assert.equal(
    shouldRouteToHomeserver({ action: 'readAll', mode: 'RTDB', url: HS, circuitOpenUntil: 0, now: 1000 }),
    false
  );
});

test('circuit breaker terbuka memaksa GAS sampai habis masa tunggu', () => {
  assert.equal(
    shouldRouteToHomeserver({ action: 'readAll', mode: 'HOMESERVER', url: HS, circuitOpenUntil: 5000, now: 1000 }),
    false
  );
  assert.equal(
    shouldRouteToHomeserver({ action: 'readAll', mode: 'HOMESERVER', url: HS, circuitOpenUntil: 5000, now: 6000 }),
    true
  );
});

test('tanpa URL homeserver tetap ke GAS', () => {
  assert.equal(
    shouldRouteToHomeserver({ action: 'readAll', mode: 'HOMESERVER', url: '', circuitOpenUntil: 0, now: 1000 }),
    false
  );
});
