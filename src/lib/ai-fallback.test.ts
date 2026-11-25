import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldFallbackToGas } from './db-routing.ts';

test('kegagalan jaringan bebaa memicu fallback GAS', () => {
  assert.equal(shouldFallbackToGas({ action: 'readAll', httpStatus: 0, message: 'Failed to fetch' }), true);
  assert.equal(shouldFallbackToGas({ action: 'readAll', httpStatus: 502, message: 'Bad Gateway' }), true);
});

test('error bisnis bebaa tidak diulang ke GAS', () => {
  assert.equal(shouldFallbackToGas({ action: 'readAll', httpStatus: 401, message: 'Token tidak valid' }), false);
  assert.equal(shouldFallbackToGas({ action: 'readAll', httpStatus: 400, message: 'wajib diisi' }), false);
});

test('kegagalan 500 dari proxy AI tidak diulang agar tidak menagih AI dua kali', () => {
  assert.equal(shouldFallbackToGas({ action: 'generateAnjabWithAI', httpStatus: 500, message: 'GAS Error' }), false);
  assert.equal(shouldFallbackToGas({ action: 'testAiConnection', httpStatus: 500, message: 'timeout upstream' }), false);
});

test('login yang sudah dijawab bebaa tidak diulang ke GAS', () => {
  assert.equal(shouldFallbackToGas({ action: 'login', httpStatus: 500, message: 'Username atau password salah' }), false);
  assert.equal(shouldFallbackToGas({ action: 'login', httpStatus: 401, message: 'Username atau password salah' }), false);
});

test('login fallback ke GAS hanya bila bebaa tidak terjangkau', () => {
  assert.equal(shouldFallbackToGas({ action: 'login', httpStatus: 0, message: 'Failed to fetch' }), true);
  assert.equal(shouldFallbackToGas({ action: 'login', httpStatus: 503, message: 'Homeserver sedang OFF' }), true);
});

test('AI tetap fallback bila bebaa benar-benar tidak terjangkau', () => {
  assert.equal(shouldFallbackToGas({ action: 'generateAnjabWithAI', httpStatus: 0, message: 'Failed to fetch' }), true);
  assert.equal(shouldFallbackToGas({ action: 'generateAnjabWithAI', httpStatus: 503, message: 'Homeserver sedang OFF' }), true);
});
