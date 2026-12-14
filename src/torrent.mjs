// BitTorrent hybrid (v1+v2) torrent packing — PirateFace Canonical Packing Standard v1.
// Deterministic: the same folder packs to a byte-identical info dict, so every tool
// lands on the same btih/btmh and peers find each other (one shared swarm).
// Spec: https://github.com/pirateface/pirateface_cli/blob/main/docs/PACKING_SPEC.md
// Reference builder: seed/hybrid.py @ e1c7dcc. Conformance: offline golden vector test.
import { createHash } from 'node:crypto';
import { openSync, readSync, closeSync, statSync } from 'node:fs';

export const PUBLIC_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'wss://tracker.openbittorrent.com:80',
];

const sha1 = (b) => createHash('sha1').update(b).digest();
const sha256 = (b) => createHash('sha256').update(b).digest();
const ZERO = Buffer.alloc(32);
const BLOCK = 16384; // BEP-52 merkle leaf block

// Canonical bencode. Dict keys sorted lexicographically by raw UTF-8 bytes.
// Map is supported (Buffer keys) for piece layers.
export function bencode(v) {
  if (typeof v === 'number') return Buffer.from(`i${v}e`, 'utf8');
  if (typeof v === 'string') { const b = Buffer.from(v, 'utf8'); return Buffer.concat([Buffer.from(`${b.length}:`, 'utf8'), b]); }
  if (Buffer.isBuffer(v)) return Buffer.concat([Buffer.from(`${v.length}:`, 'utf8'), v]);
  if (Array.isArray(v)) return Buffer.concat([Buffer.from('l', 'utf8'), ...v.map(bencode), Buffer.from('e', 'utf8')]);
  if (v instanceof Map) {
    const entries = [...v.entries()].sort((a, b) => {
      const ka = Buffer.isBuffer(a[0]) ? a[0] : Buffer.from(String(a[0]), 'utf8');
      const kb = Buffer.isBuffer(b[0]) ? b[0] : Buffer.from(String(b[0]), 'utf8');
      return ka.compare(kb);
    });
    const out = [Buffer.from('d', 'utf8')];
    for (const [k, val] of entries) out.push(bencode(k), bencode(val));
    out.push(Buffer.from('e', 'utf8'));
    return Buffer.concat(out);
  }
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).sort((a, b) => Buffer.from(a, 'utf8').compare(Buffer.from(b, 'utf8')));
    const out = [Buffer.from('d', 'utf8')];
    for (const k of keys) out.push(bencode(k), bencode(v[k]));
    out.push(Buffer.from('e', 'utf8'));
    return Buffer.concat(out);
  }
  throw new Error('bencode: unsupported type');
}

// Section 4: piece length from total (unpadded) size alone. 256 KiB .. 256 MiB.
export function pieceLength(totalSize) {
  let exp = 18;
  while (exp < 26 && totalSize / (1 << exp) > 2000) exp += 1;
  while (totalSize / (1 << exp) > 57000 && exp < 28) exp += 1;
  return 1 << exp;
}

// Section 5: merkle(nodes, pad) — pad to next power of two with `pad`, pairwise SHA-256.
function merkle(nodes, pad) {
  let n = 1;
  while (n < nodes.length) n *= 2;
  let layer = nodes.slice();
  while (layer.length < n) layer.push(pad);
  while (layer.length > 1) {
    const next = [];
    for (let i = 0; i < layer.length; i += 2) next.push(sha256(Buffer.concat([layer[i], layer[i + 1]])));
    layer = next;
  }
  return layer[0];
}

// Pack a set of files into a canonical hybrid torrent (PACKING_SPEC v1).
// files: [{ parts: string[] (POSIX path components), path?: string, data?: Buffer }]
// padConvention: 'indexed' (hybrid.py: .pad/<n>-<pad>, default) | 'bare' (libtorrent/BEP47: .pad/<pad>)
// Returns { info, infoBytes, btih, btmh, plen, pieceCount, pieceLayers, files, tree, total, name }.
export function packFiles(files, { name, padConvention = 'indexed' } = {}) {
  if (!files.length) throw new Error('packFiles: empty file list');
  if (!name) throw new Error('packFiles: name required (repo basename)');

  // Section 3: sort by raw UTF-8 bytes, one path component at a time.
  const sorted = files.slice().sort((a, b) => {
    const pa = a.parts.map((s) => Buffer.from(s, 'utf8'));
    const pb = b.parts.map((s) => Buffer.from(s, 'utf8'));
    for (let i = 0; i < Math.min(pa.length, pb.length); i += 1) {
      const c = pa[i].compare(pb[i]);
      if (c !== 0) return c;
    }
    return pa.length - pb.length;
  });

  const sizes = sorted.map((f) => (f.data ? f.data.length : statSync(f.path).size));
  const total = sizes.reduce((a, b) => a + b, 0);
  const plen = pieceLength(total);
  const perPiece = plen / BLOCK;
  const piecePad = merkle(Array.from({ length: perPiece }, () => ZERO), ZERO);

  const v1Files = [];          // v1 files list incl. pad entries
  const tree = {};             // v2 file tree
  const pieceLayers = new Map(); // Buffer root -> Buffer layer (outside info)
  const shaPieces = [];        // v1 SHA-1 digests
  let v1Buf = Buffer.alloc(0);
  const multi = sorted.length > 1; // BEP-47 padding only when >1 real file

  for (let fi = 0; fi < sorted.length; fi += 1) {
    const f = sorted[fi];
    const size = sizes[fi];
    const parts = f.parts;

    // Single read pass feeds both v1 (padded stream) and v2 (merkle).
    const fd = f.path ? openSync(f.path, 'r') : null;
    let memOff = 0;
    const read = (len) => {
      if (fd !== null) {
        const b = Buffer.alloc(len);
        let got = 0;
        while (got < len) {
          const n = readSync(fd, b, got, len - got);
          if (n <= 0) break;
          got += n;
        }
        return b.subarray(0, got);
      }
      const d = f.data.subarray(memOff, Math.min(memOff + len, f.data.length));
      memOff += len;
      return d;
    };

    let root = null;
    if (size === 0) {
      root = null; // zero-length file: no pieces root
    } else if (size <= plen) {
      // one piece-worth: root = merkle(leaves, ZERO)
      const leaves = [];
      let off = 0;
      while (off < size) {
        const d = read(Math.min(BLOCK, size - off));
        if (d.length === 0) break;
        leaves.push(sha256(d));
        v1Buf = Buffer.concat([v1Buf, d]);
        while (v1Buf.length >= plen) { shaPieces.push(sha1(v1Buf.subarray(0, plen))); v1Buf = v1Buf.subarray(plen); }
        off += d.length;
      }
      root = merkle(leaves, ZERO);
    } else {
      // multi-piece: one root per piece; root = merkle(piece_roots, piece_pad)
      const pieceRoots = [];
      let cur = [];
      let off = 0;
      while (off < size) {
        const d = read(Math.min(BLOCK, size - off));
        if (d.length === 0) break;
        cur.push(sha256(d));
        v1Buf = Buffer.concat([v1Buf, d]);
        while (v1Buf.length >= plen) { shaPieces.push(sha1(v1Buf.subarray(0, plen))); v1Buf = v1Buf.subarray(plen); }
        off += d.length;
        if (cur.length === perPiece) { pieceRoots.push(merkle(cur, ZERO)); cur = []; }
      }
      if (cur.length) {
        while (cur.length < perPiece) cur.push(ZERO); // partial final piece: pad leaves with ZERO
        pieceRoots.push(merkle(cur, ZERO));
      }
      root = merkle(pieceRoots, piecePad);
      if (!pieceLayers.has(root)) pieceLayers.set(root, Buffer.concat(pieceRoots));
    }

    // v1 files list + BEP-47 pad (hybrid.py indexed vs libtorrent bare conventions)
    v1Files.push({ length: size, path: parts });
    if (multi) {
      const pad = size === 0 ? 0 : (plen - (size % plen)) % plen;
      if (pad > 0) {
        const padPath = padConvention === 'bare' ? ['.pad', String(pad)] : ['.pad', `${fi + 1}-${pad}`];
        v1Files.push({ attr: 'p', length: pad, path: padPath });
        v1Buf = Buffer.concat([v1Buf, Buffer.alloc(pad)]);
        while (v1Buf.length >= plen) { shaPieces.push(sha1(v1Buf.subarray(0, plen))); v1Buf = v1Buf.subarray(plen); }
      }
    }

    // v2 file tree
    let node = tree;
    for (const p of parts) { if (!node[p]) node[p] = {}; node = node[p]; }
    node[''] = size > 0 ? { length: size, 'pieces root': root } : { length: 0 };

    if (fd !== null) closeSync(fd);
  }

  // Final short v1 chunk (single-file torrents only — no pad applied).
  if (v1Buf.length > 0) { shaPieces.push(sha1(v1Buf)); v1Buf = Buffer.alloc(0); }

  const info = {
    'file tree': tree,
    files: v1Files,
    'meta version': 2,
    name,
    'piece length': plen,
    pieces: Buffer.concat(shaPieces),
  };
  const infoBytes = bencode(info);
  return {
    info, infoBytes,
    btih: sha1(infoBytes).toString('hex'),
    btmh: sha256(infoBytes).toString('hex'),
    plen, pieceCount: shaPieces.length, pieceLayers,
    files: v1Files, tree, total, name,
  };
}

// Full .torrent metainfo. Outer fields never affect the infohashes.
export function buildTorrent(packed, { urlList = [], comment = 'fai', createdBy = 'fai/0.2' } = {}) {
  const t = {
    'announce-list': PUBLIC_TRACKERS.map((tr) => [tr]),
    info: packed.info,
    'created by': createdBy,
  };
  if (comment) t.comment = comment;
  if (packed.pieceLayers.size) t['piece layers'] = packed.pieceLayers;
  if (urlList.length) t['url-list'] = urlList;
  return bencode(t);
}

// Magnet with both v1 (btih) and v2 (btmh) selectors — v2 clients prefer btmh.
export function magnetUri({ infohash = null, btmh = null, name, trackers = PUBLIC_TRACKERS }) {
  const params = [];
  if (infohash) params.push(`xt=urn:btih:${infohash}`);
  if (btmh) params.push(`xt=urn:btmh:1220${btmh}`);
  if (name) params.push(`dn=${encodeURIComponent(name)}`);
  for (const tr of trackers) params.push(`tr=${encodeURIComponent(tr)}`);
  return `magnet:?${params.join('&')}`;
}