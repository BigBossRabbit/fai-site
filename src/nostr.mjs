// NIP-01 event signing + relay client. Zero deps (node:crypto + global WebSocket).
import { createHash, createPrivateKey, createPublicKey, sign, verify, generateKeyPairSync } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { npubFromHex, nsecFromHex, hexFromNpub } from './bech32.mjs';

// Ed25519 DER wrappers (PKCS#8 private, SPKI public) — raw 32-byte keys <-> crypto KeyObjects.
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function privateKeyObject(hexSeed) {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_PREFIX, Buffer.from(hexSeed, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  });
}

export function publicKeyObject(hexPub) {
  return createPublicKey({
    key: Buffer.concat([SPKI_PREFIX, Buffer.from(hexPub, 'hex')]),
    format: 'der',
    type: 'spki',
  });
}

export function generateKeypair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('hex');
  const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  return { seed, pub };
}

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function serializeEvent(ev) {
  return JSON.stringify([ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]);
}

export function eventId(ev) {
  return sha256Hex(Buffer.from(serializeEvent(ev), 'utf8'));
}

export function signEvent(ev, hexSeed) {
  const pub = createPublicKey(privateKeyObject(hexSeed)).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  const full = { ...ev, pubkey: ev.pubkey || pub };
  const id = eventId(full);
  const sig = sign(null, Buffer.from(id, 'hex'), privateKeyObject(hexSeed)).toString('hex');
  return { ...full, id, sig };
}

export function verifyEvent(ev) {
  if (!ev.id || !ev.sig || !ev.pubkey) return false;
  try {
    // NIP-01: id must match the serialization of the event itself, and sig must verify over it.
    if (eventId(ev) !== ev.id) return false;
    return verify(null, Buffer.from(ev.id, 'hex'), publicKeyObject(ev.pubkey), Buffer.from(ev.sig, 'hex'));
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

export async function publishToRelay(url, ev, { timeoutMs = 15000 } = {}) {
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