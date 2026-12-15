// Nsite mirror: publish a static site directory as a Nostr Nsite.
//
// Data plane: each file is uploaded to one or more Blossom servers as a
// content-addressed blob (kind 24242 auth event, Blossom Auth spec).
// Control plane: a kind 34128 event per server maps paths -> blob hashes,
// with the `d` tag naming the blossom server hostname. Gateways resolve
// pubkey -> manifest -> blobs, so the site outlives any single host.
import { readdirSync, statSync, readFileSync, createReadStream } from 'node:fs';
import { join, extname, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { serializeEvent, eventId, signEvent, loadOrCreateKeys, publishToRelay } from './nostr.mjs';

const MIME = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.txt': 'text/plain', '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2', '.xml': 'application/xml', '.md': 'text/markdown',
};

export function walkSite(dir, base = dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (['.git', '.pad', 'CNAME', '.nojekyll', 'node_modules', 'dist', 'build', 'test', 'tests'].includes(name) || name.startsWith('.')) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walkSite(p, base, out);
    else out.push({ abs: p, rel: relative(base, p).split('\\').join('/'), size: st.size });
  }
  return out;
}

function blossomAuth(keys, verb, hash, expirySec = 3600) {
  const ev = {
    kind: 24242,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ['t', verb],
      ['x', hash],
      ['expiration', String(Math.floor(Date.now() / 1000) + expirySec)],
    ],
    content: JSON.stringify({ t: verb }),
    pubkey: keys.pub,
  };
  return signEvent(ev, keys.seed);
}

async function blobExists(server, sha) {
  try {
    const r = await fetch(`${server.replace(/\/$/, '')}/${sha}`, { method: 'GET' });
    return r.ok;
  } catch { return false; }
}

export async function uploadBlob(server, keys, buf, sha, mime = 'application/octet-stream') {
  const mimes = [mime, 'application/octet-stream', 'text/plain'].filter((m, i, a) => a.indexOf(m) === i);
  let lastErr = null;
  for (const m of mimes) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return await uploadBlobOnce(server, keys, buf, sha, m); }
      catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 400 * (attempt + 1))); }
    }
  }
  throw lastErr;
}

async function uploadBlobOnce(server, keys, buf, sha, mime) {
  const auth = blossomAuth(keys, 'upload', sha);
  const r = await fetch(`${server.replace(/\/$/, '')}/upload`, {
    method: 'PUT',
    headers: {
      'Authorization': `Nostr ${Buffer.from(JSON.stringify(auth)).toString('base64')}`,
      'Content-Type': mime,
    },
    body: new Uint8Array(buf),
  });
  if (!r.ok) throw new Error(`${server} upload ${r.status}: ${(await r.text()).slice(0, 120)}`);
  const j = await r.json().catch(() => ({}));
  if (j.sha256 && j.sha256 !== sha) throw new Error(`${server} hash mismatch ${j.sha256} != ${sha}`);
  return { server, sha, skipped: false };
}

// NIP-5A root-site manifest: kind 15128, no d tag, `path` tags map absolute
// paths to blob sha256s, `x` carries the aggregate hash, `server` hints the
// blossom servers holding the blobs.
export function aggregateHash(files) {
  const lines = files.map((f) => `${f.sha} /${f.rel}\n`).sort();
  return createHash('sha256').update(lines.join('')).digest('hex');
}

export function buildNsiteEvent(keys, servers, files, meta = {}) {
  const ev = {
    kind: 15128,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ...files.map((f) => ['path', `/${f.rel}`, f.sha]),
      ['x', aggregateHash(files), 'aggregate'],
      ...servers.map((s) => ['server', s.replace(/\/$/, '')]),
      ...(meta.title ? [['title', meta.title]] : []),
      ...(meta.description ? [['description', meta.description]] : []),
      ...(meta.source ? [['source', meta.source]] : []),
    ],
    content: '',
    pubkey: keys.pub,
  };
  return signEvent(ev, keys.seed);
}

export async function publishNsite({ dir, servers, relays, keys, meta = {} } = {}) {
  keys = keys || loadOrCreateKeys();
  const files = walkSite(dir);
  const results = [];
  for (const f of files) {
    const buf = readFileSync(f.abs);
    f.sha = createHash('sha256').update(buf).digest('hex');
    f.mime = MIME[extname(f.abs).toLowerCase()] || 'application/octet-stream';
    const uploaded = [];
    for (const s of servers) {
      try { uploaded.push(await uploadBlob(s, keys, buf, f.sha, f.mime)); }
      catch (e) { console.log(`  upload FAIL ${f.rel} -> ${s}: ${e.message}`); }
    }
    if (!uploaded.length) throw new Error(`no server accepted ${f.rel}`);
    console.log(`  blob ${f.rel} ${f.sha.slice(0, 12)}… (${(buf.length / 1024).toFixed(0)} KB) ${uploaded.map(u => u.server.replace('https://', '') + (u.skipped ? ' (dedup)' : '')).join(', ')}`);
    results.push(f); results[results.length - 1].servers = uploaded.map((u) => u.server);
  }
  const full = servers.filter((sv) => results.every((f) => f.servers.includes(sv)));
  if (!full.length) throw new Error('no blossom server holds every file');
  const ev = buildNsiteEvent(keys, full, results, meta);
  const events = [];
  const pub = [];
  for (const r of relays) {
    const res = await publishToRelay(r, ev);
    pub.push(`${r.replace('wss://', '')}:${res.ok ? 'OK' : 'FAIL'}`);
  }
  console.log(`  nsite manifest (kind 15128, ${results.length} paths) -> ${pub.join(' ')}`);
  events.push(ev);
  // Legacy format (hzrd149 nsite-gateway <4.x): kind 34128, d=<server host>,
  // `web` tags — gateways not yet on NIP-5A resolve this form.
  for (const sv of full) {
    const host = sv.replace(/^https?:\/\//, '').replace(/\/$/, '');
    const legacy = signEvent({
      kind: 34128,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['d', host], ...results.map((f) => ['web', `/${f.rel}`, f.sha, f.mime || '']), ['server', sv.replace(/\/$/, '')]],
      content: '',
      pubkey: keys.pub,
    }, keys.seed);
    const pub2 = [];
    for (const r of relays) {
      const res = await publishToRelay(r, legacy);
      pub2.push(`${r.replace('wss://', '')}:${res.ok ? 'OK' : 'FAIL'}`);
    }
    console.log(`  legacy manifest d=${host} -> ${pub2.join(' ')}`);
    events.push(legacy);
  }
  return { files: results, events, npub: keys.npub };
}
