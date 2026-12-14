// BIP-340 conformance: official bitcoin/bips test-vectors.csv (9 TRUE, 10 FALSE).
// Mirrors reference.py's test logic: keygen check when a secret key is present,
// sign check for TRUE vectors, verify-result check for every vector.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { schnorrPubkey, schnorrSign, schnorrVerify } from '../src/schnorr.mjs';

const csv = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'bip340-test-vectors.csv'), 'utf8');
const rows = csv.split('\n').slice(1).filter(Boolean).map((l) => l.split(','));

let passed = 0;
for (const [index, seckey, pubkey, aux, msg, sig, result, comment] of rows) {
  const expect = result === 'TRUE';
  const msgB = Buffer.from(msg, 'hex');
  const pubkeyB = Buffer.from(pubkey, 'hex');
  const sigB = Buffer.from(sig, 'hex');

  if (seckey) {
    // key generation must match (FALSE rows with a seckey still carry the real pubkey)
    assert.equal(schnorrPubkey(seckey), pubkey.toLowerCase(), `vector ${index}: pubkey_gen mismatch`);
    if (expect) {
      // deterministic signing with the vector's aux_rand must reproduce the exact signature
      assert.equal(schnorrSign(msgB, seckey, Buffer.from(aux, 'hex')), sig.toLowerCase(), `vector ${index}: sign mismatch`);
    }
  }
  assert.equal(schnorrVerify(msgB, pubkey, sig), expect, `vector ${index}: verify (${comment || result})`);
  passed++;
}

test(`BIP-340 official test vectors (${passed}/19)`, () => {
  assert.equal(passed, 19);
});

test('round-trip: sign then verify a Nostr-shaped event id', () => {
  // 32-byte "event id" as message, fresh aux randomness
  const seed = randomBytes(32).toString('hex');
  const pubkey = schnorrPubkey(seed);
  const msg = randomBytes(32);
  const sig = schnorrSign(msg, seed, randomBytes(32));
  assert.equal(sig.length, 128); // 64 bytes hex
  assert.ok(schnorrVerify(msg, pubkey, sig));
  assert.ok(!schnorrVerify(Buffer.alloc(32, 1), pubkey, sig)); // wrong message fails
});