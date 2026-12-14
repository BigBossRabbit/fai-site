// BitTorrent v1 torrent creation (single-file) + magnet URIs. Zero deps.
// Used by cross-seed for content already on local disk (HF cache / Ollama blobs).
import { createHash } from 'node:crypto';
import { openSync, readSync, closeSync, statSync } from 'node:fs';

export const PUBLIC_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'wss://tracker.openbittorrent.com:80',
];

export function bencode(v) {
  if (typeof v === 'number') return Buffer.from(`i${v}e`, 'utf8');
  if (typeof v === 'string') { const b = Buffer.from(v, 'utf8'); return Buffer.concat([Buffer.from(`${b.length}:`, 'utf8'), b]); }
  if (Buffer.isBuffer(v)) return Buffer.concat([Buffer.from(`${v.length}:`, 'utf8'), v]);
  if (Array.isArray(v)) return Buffer.concat([Buffer.from('l', 'utf8'), ...v.map(bencode), Buffer.from('e', 'utf8')]);
  if (v instanceof Map || (v && typeof v === 'object' && v.constructor === Object)) {
    const keys = Object.keys(v).sort();
    const out = [Buffer.from('d', 'utf8')];
    for (const k of keys) out.push(bencode(k), bencode(v[k]));
    out.push(Buffer.from('e', 'utf8'));
    return Buffer.concat(out);
  }
  throw new Error('bencode: unsupported type');
}

const sha1 = (buf) => createHash('sha1').update(buf).digest();

export function pickPieceLength(size) {
  if (size <= (1 << 20)) return 1 << 18;   // 256 KiB for small files
  if (size <= (1 << 26)) return 1 << 20;   // 1 MiB
  return 1 << 22;                          // 4 MiB for large
}

// Create a single-file v1 torrent. Streams the file in piece chunks (constant memory).
export function createTorrent(filePath, { pieceLength = null, isPrivate = 1, comment = 'fai cross-seed' } = {}) {
  const size = statSync(filePath).size;
  const pl = pieceLength || pickPieceLength(size);
  const fd = openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(pl);
  const pieces = [];
  let pos = 0;
  while (pos < size) {
    const want = Math.min(pl, size - pos);
    let got = 0;
    while (got < want) {
      const n = readSync(fd, buf, got, want - got, pos + got);
      if (n <= 0) break;
      got += n;
    }
    pieces.push(sha1(buf.subarray(0, got)));
    pos += want;
  }
  closeSync(fd);
  const name = filePath.split('/').pop();
  const info = { name, pieceLength: pl, pieces: Buffer.concat(pieces), length: size, private: isPrivate, 'created by': 'fai/0.2' };
  const infoBytes = bencode(info);
  const infohash = sha1(infoBytes); // v1: sha1 of bencoded info dict
  const torrent = bencode({ info, annotation: 'fai', 'created by': 'fai/0.2', encoding: 'UTF-8' });
  return { infohash: infohash.toString('hex'), torrent, pieceLength: pl, pieces: pieces.length, size, name };
}

export function magnetUri({ infohash = null, btmh = null, name, trackers = PUBLIC_TRACKERS }) {
  const params = [];
  if (infohash) params.push(`xt=urn:btih:${infohash}`);
  if (btmh) params.push(`xt=urn:btmh:${btmh}`);
  if (name) params.push(`dn=${encodeURIComponent(name)}`);
  for (const tr of trackers) params.push(`tr=${encodeURIComponent(tr)}`);
  return `magnet:?${params.join('&')}`;
}

// BT v2 merkle root (btmh) for a single file: 16 KiB pieces, sha256 leaves,
// pad leaves to power of two by duplicating the last leaf (BEP-52).
export function computeBtmh(filePath) {
  const size = statSync(filePath).size;
  const PL = 1 << 14;
  const fd = openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(PL);
  const leaves = [];
  let pos = 0;
  while (pos < size) {
    const want = Math.min(PL, size - pos);
    let got = 0;
    while (got < want) {
      const n = readSync(fd, buf, got, want - got, pos + got);
      if (n <= 0) break;
      got += n;
    }
    leaves.push(createHash('sha256').update(buf.subarray(0, got)).digest());
    pos += want;
  }
  closeSync(fd);
  // pad to power of two (duplicate last leaf)
  let n = leaves.length;
  while ((n & (n - 1)) !== 0) { leaves.push(leaves[leaves.length - 1]); n = leaves.length; }
  let level = leaves;
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(createHash('sha256').update(Buffer.concat([level[i], level[i + 1]])).digest());
    }
    level = next;
  }
  return 'btmh:1220' + level[0].toString('hex');
}