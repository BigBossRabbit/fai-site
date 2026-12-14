// BIP-340 Schnorr signatures over secp256k1 — pure JS, zero deps.
// Ported 1:1 from bitcoin/bips bip-0340/reference.py (BSD-2/MIT/CC0).
// Verified against the official test-vectors.csv in test/schnorr.test.mjs.
import { createHash, randomBytes } from 'node:crypto';

const P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2Fn;
const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
const G = [
  0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n,
  0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n,
];

const sha = (b) => createHash('sha256').update(b).digest();
// tagged_hash(tag, msg) = SHA256(SHA256(tag) || SHA256(tag) || msg)
const tagHash = (tag, msg) => {
  const th = sha(Buffer.from(tag, 'utf8'));
  return sha(Buffer.concat([th, th, msg]));
};
const i2b = (x) => {
  const b = Buffer.alloc(32);
  let v = x;
  for (let i = 31; i >= 0; i--) { b[i] = Number(v & 0xFFn); v >>= 8n; }
  return b;
};
const b2i = (b) => { let v = 0n; for (const byte of b) v = (v << 8n) | BigInt(byte); return v; };
const xorB = (a, b) => Buffer.from(a.map((x, i) => x ^ b[i]));

function powMod(base, exp, mod) {
  let r = 1n, b = ((base % mod) + mod) % mod, e = exp;
  while (e > 0n) { if (e & 1n) r = r * b % mod; b = b * b % mod; e >>= 1n; }
  return r;
}
const modInv = (a) => powMod(a, P - 2n, P);

function pointAdd(p1, p2) {
  if (p1 === null) return p2;
  if (p2 === null) return p1;
  const [x1, y1] = p1, [x2, y2] = p2;
  if (x1 === x2 && y1 !== y2) return null; // P + (-P) = infinity
  let lam;
  if (x1 === x2) {
    lam = 3n * x1 % P * x1 % P * modInv(2n * y1 % P) % P; // 3x^2 / 2y
  } else {
    lam = (y2 - y1 + P) % P * modInv((x2 - x1 + P) % P) % P;
  }
  const x3 = ((lam * lam - x1 - x2) % P + P) % P;
  const y3 = ((lam * (x1 - x3) - y1) % P + P) % P;
  return [x3, y3];
}

function pointMul(pt, k) {
  let R = null;
  for (let i = 0n; i < 256n; i++) {
    if ((k >> i) & 1n) R = pointAdd(R, pt);
    pt = pointAdd(pt, pt);
  }
  return R;
}

function liftX(x) {
  if (x >= P) return null;
  const ySq = (x * x % P * x % P + 7n) % P; // x^3 + 7
  const y = powMod(ySq, (P + 1n) / 4n, P);
  if (powMod(y, 2n, P) !== ySq) return null; // not on curve
  return [x, (y & 1n) === 0n ? y : P - y];   // prefer even y
}

const hasEvenY = (pt) => pt !== null && pt[1] % 2n === 0n;

// x-only public key (32 bytes, hex) from a 32-byte secret scalar (hex).
export function schnorrPubkey(seckeyHex) {
  const d0 = b2i(Buffer.from(seckeyHex, 'hex'));
  if (d0 < 1n || d0 >= N) throw new Error('secret key out of range');
  const pt = pointMul(G, d0);
  if (!pt) throw new Error('invalid point');
  return i2b(pt[0]).toString('hex');
}

// Sign a 32-byte message. auxRand = 32 bytes of fresh randomness (synthetic nonce).
// Returns 64-byte hex signature (R.x || s).
export function schnorrSign(msg, seckeyHex, auxRand) {
  const msgB = Buffer.isBuffer(msg) ? msg : Buffer.from(msg, 'hex');
  const d0 = b2i(Buffer.from(seckeyHex, 'hex'));
  if (d0 < 1n || d0 >= N) throw new Error('secret key out of range');
  const aux = Buffer.isBuffer(auxRand) ? auxRand : Buffer.from(auxRand);
  if (aux.length !== 32) throw new Error('aux_rand must be 32 bytes');

  const pt = pointMul(G, d0);
  if (!pt) throw new Error('invalid point');
  const d = hasEvenY(pt) ? d0 : N - d0;
  const t = xorB(i2b(d), tagHash('BIP0340/aux', aux));
  const k0 = b2i(tagHash('BIP0340/nonce', Buffer.concat([t, i2b(pt[0]), msgB]))) % N;
  if (k0 === 0n) throw new Error('nonce failure (negligible probability)');
  const R = pointMul(G, k0);
  if (!R) throw new Error('invalid R');
  const k = hasEvenY(R) ? k0 : N - k0;
  const e = b2i(tagHash('BIP0340/challenge', Buffer.concat([i2b(R[0]), i2b(pt[0]), msgB]))) % N;
  const sig = Buffer.concat([i2b(R[0]), i2b((k + e * d) % N)]);
  if (!schnorrVerify(msgB, i2b(pt[0]).toString('hex'), sig.toString('hex'))) {
    throw new Error('self-verify failed');
  }
  return sig.toString('hex');
}

// Verify a 64-byte hex signature over a 32-byte message against an x-only pubkey (hex).
export function schnorrVerify(msg, pubkeyHex, sigHex) {
  try {
    const pubkey = Buffer.from(pubkeyHex, 'hex');
    const sig = Buffer.from(sigHex, 'hex');
    const msgB = Buffer.isBuffer(msg) ? msg : Buffer.from(msg, 'hex');
    if (pubkey.length !== 32 || sig.length !== 64) return false;
    const pt = liftX(b2i(pubkey));
    if (!pt) return false;
    const r = b2i(sig.subarray(0, 32));
    const s = b2i(sig.subarray(32, 64));
    if (r >= P || s >= N) return false;
    const e = b2i(tagHash('BIP0340/challenge', Buffer.concat([sig.subarray(0, 32), pubkey, msgB]))) % N;
    const R = pointAdd(pointMul(G, s), pointMul(pt, N - e));
    if (!R || !hasEvenY(R) || R[0] !== r) return false;
    return true;
  } catch {
    return false;
  }
}

export const randomAux = () => randomBytes(32);