// NIP-01 event signing + relay client. Zero deps (node:crypto + global WebSocket).
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { schnorrPubkey, schnorrSign, schnorrVerify } from './schnorr.mjs';
import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { npubFromHex, nsecFromHex, hexFromNpub } from './bech32.mjs';

// secp256k1 keypair (Nostr / BIP-340). Raw 32-byte scalar + x-only public key.
export function generateKeypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  const dJwk = privateKey.export({ format: 'jwk' });
  const xJwk = publicKey.export({ format: 'jwk' });
  const seed = Buffer.from(dJwk.d, 'base64url');
  const pub = Buffer.from(xJwk.x, 'base64url');
  if (seed.length !== 32 || pub.length !== 32) throw new Error('key export length mismatch');
  return { seed: seed.toString('hex'), pub: pub.toString('hex') };
}

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

// NIP-01 canonical serialization: [0, pubkey, created_at, kind, tags, content].
// The leading 0 is a version marker REQUIRED by the spec — omitting it produces a
// different event id than every conforming relay computes.
export function serializeEvent(ev) {
  return JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]);
}

export function eventId(ev) {
  return sha256Hex(Buffer.from(serializeEvent(ev), 'utf8'));
}

export function signEvent(ev, hexSeed) {
  const pub = schnorrPubkey(hexSeed);
  const full = { ...ev, pubkey: ev.pubkey || pub };
  const id = eventId(full);
  const sig = schnorrSign(Buffer.from(id, 'hex'), hexSeed, randomBytes(32));
  return { ...full, id, sig };
}

export function verifyEvent(ev) {
  if (!ev.id || !ev.sig || !ev.pubkey) return false;
  try {
    // NIP-01: id must match the serialization of the event itself, and sig must be valid BIP-340 over it.
    if (eventId(ev) !== ev.id) return false;
    return schnorrVerify(Buffer.from(ev.id, 'hex'), ev.pubkey, ev.sig);
  } catch {
    return false;
 }
}

// --- keys ---
export const faiDir = () => process.env.FAI_DIR || join(homedir(), '.fai');
export const keysPath = () => join(faiDir(), 'keys.json');

export function loadOrCreateKeys() {
  const p = keysPath();
  if (existsSync(p)) {
    const k = JSON.parse(readFileSync(p, 'utf8'));
    if (k.seed && k.pub) return k;
  }
  const { seed, pub } = generateKeypair();
  mkdirSync(faiDir(), { recursive: true });
  writeFileSync(p, JSON.stringify(
    { seed, pub, npub: npubFromHex(pub), nsec: nsecFromHex(seed), created_at: Math.floor(Date.now() / 1000) },
    null, 2));
  chmodSync(p, 0o600);
  return { seed, pub, npub: npubFromHex(pub), nsec: nsecFromHex(seed) };
}

// --- relay client ---
export const DEFAULT_RELAYS = [
  'wss://relay.damus.io',
  'wss://nos.lol',
  'wss://relay.snort.social',
];

// Single publish attempt. Resolves { ok, detail, url }.
function publishOnce(url, ev, timeoutMs) {
  return new Promise((resolve) => {
    let ws;
    const done = (ok, detail) => { try { ws.close(); } catch {} resolve({ ok, detail, url }); };
    try { ws = new WebSocket(url); } catch (e) { return done(false, String(e)); }
    const timer = setTimeout(() => done(false, 'timeout'), timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify(['EVENT', ev]));
    ws.onmessage = (m) => {
      try {
        const msg = JSON.parse(typeof m.data === 'string' ? m.data : m.data.toString());
        if (Array.isArray(msg) && msg[0] === 'OK' && msg[1] === ev.id) {
          clearTimeout(timer);
          done(Boolean(msg[2]), msg[3] || '');
        }
      } catch {}
    };
    ws.onerror = (e) => { clearTimeout(timer); done(false, e.message || 'ws error'); };
    ws.onclose = () => clearTimeout(timer);
  });
}

// Connection-level failures are worth retrying; a relay's own verdict is final.
const TRANSIENT = /ws error|timeout|socket|ECON|websocket|network|failed|reset/i;

export async function publishToRelay(url, ev, { timeoutMs = 15000, attempts = 2 } = {}) {
  let last = { ok: false, detail: 'not attempted', url };
  for (let i = 0; i < attempts; i++) {
    last = await publishOnce(url, ev, timeoutMs);
    if (last.ok || !TRANSIENT.test(last.detail || '')) return last;
    await new Promise((r) => setTimeout(r, 400)); // brief backoff before retry
  }
  return last;
}

export async function queryRelay(url, filters, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    let ws;
    const events = [];
    const done = () => { clearTimeout(timer); try { ws.close(); } catch {} resolve(events); };
    try { ws = new WebSocket(url); } catch { return resolve(events); }
    const timer = setTimeout(done, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify(['REQ', 'fai', ...filters]));
    ws.onmessage = (m) => {
      try {
        const msg = JSON.parse(typeof m.data === 'string' ? m.data : m.data.toString());
        if (Array.isArray(msg) && msg[0] === 'EVENT' && msg[1] === 'fai') events.push(msg[2]);
        if (Array.isArray(msg) && msg[0] === 'EOSE') done();
      } catch {}
    };
    ws.onerror = () => done();
    ws.onclose = () => done();
  });
}

export { npubFromHex, nsecFromHex, hexFromNpub };