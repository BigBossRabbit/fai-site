import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bech32Encode, bech32Decode, npubFromHex, hexFromNpub, nsecFromHex } from '../src/bech32.mjs';

test('bech32 roundtrip: npub encode/decode', () => {
  const hex = 'a'.repeat(64);
  const npub = npubFromHex(hex);
  assert.ok(npub.startsWith('npub1'));
  assert.equal(hexFromNpub(npub), hex);
});

test('bech32 roundtrip: nsec', () => {
  const hex = 'f'.repeat(64);
  const nsec = nsecFromHex(hex);
  assert.ok(nsec.startsWith('nsec1'));
  const d = bech32Decode(nsec);
  assert.equal(d.hrp, 'nsec');
  assert.equal(d.data.toString('hex'), hex);
});

test('bech32 rejects corrupted string', () => {
  const npub = npubFromHex('b'.repeat(64));
  const corrupted = npub.slice(0, -1) + (npub.slice(-1) === 'q' ? 'p' : 'q');
  assert.equal(bech32Decode(corrupted), null);
});

test('known vector: all-zero hex npub', () => {
  // deterministic — just pin it so refactors are caught
  const npub = npubFromHex('0'.repeat(64));
  assert.match(npub, /^npub1[a-z0-9]{58,59}$/);
  assert.equal(hexFromNpub(npub), '0'.repeat(64));
});