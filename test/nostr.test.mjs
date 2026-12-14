import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeypair, signEvent, verifyEvent, eventId, privateKeyObject } from '../src/nostr.mjs';
import { createPublicKey } from 'node:crypto';

test('keypair: seed -> public derivation is stable', () => {
  const { seed, pub } = generateKeypair();
  assert.equal(seed.length, 64);
  assert.equal(pub.length, 64);
  // re-importing the seed and deriving its public key must match
  const pub2 = createPublicKey(privateKeyObject(seed)).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  assert.equal(pub2, pub);
});

test('signEvent -> verifyEvent roundtrip', () => {
  const { seed, pub } = generateKeypair();
  const ev = signEvent({ kind: 30401, created_at: 1700000000, tags: [['d', 'test']], content: 'hello' }, seed);
  assert.match(ev.id, /^[0-9a-f]{64}$/);
  assert.match(ev.sig, /^[0-9a-f]{128}$/);
  assert.equal(ev.pubkey, pub);
  assert.ok(verifyEvent(ev));
});

test('tampered content fails verification', () => {
  const { seed, pub } = generateKeypair();
  const ev = signEvent({ kind: 30401, created_at: 1700000000, tags: [['d', 'test']], content: 'hello' }, seed);
  const tampered = { ...ev, content: 'goodbye' };
  assert.ok(!verifyEvent(tampered));
});

test('eventId is deterministic serialization', () => {
  const { seed, pub } = generateKeypair();
  const base = { kind: 1, created_at: 1700000000, tags: [], content: 'x' };
  const a = signEvent(base, seed);
  const b = signEvent({ ...base }, seed);
  assert.equal(a.id, b.id);
  assert.equal(eventId({ ...a }), a.id); // re-serializing the signed event reproduces the id
});

test('wrong pubkey fails verification', () => {
  const { seed } = generateKeypair();
  const other = generateKeypair();
  const ev = signEvent({ kind: 1, created_at: 1700000000, tags: [], content: 'x' }, seed);
  assert.ok(!verifyEvent({ ...ev, pubkey: other.pub }));
});