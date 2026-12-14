// Live-vector conformance test — PACKING_SPEC v1's published vectors.
// Offline by default; set FAI_LIVE_TESTS=1 to run (downloads ~21 MB for Paham).
// Proof: FAI's packer reproduces the exact infohash of a torrent that exists
// on the network, i.e. FAI swarms merge with PirateFace/NostrFace swarms.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { packFiles } from '../src/torrent.mjs';

const LIVE = process.env.FAI_LIVE_TESTS === '1';
const FIXTURE = '/tmp/paham-files';
const TREE = '/tmp/paham-tree.json';

test('live vector: DeepNarra/Paham @ 3e22aa07 reproduces published btih+btmh (bare pads)', { skip: !LIVE || !existsSync(TREE) }, async () => {
  const tree = JSON.parse((await import('node:fs')).readFileSync(TREE, 'utf8'));
  const files = tree.map((t) => ({ parts: t.path.split('/'), path: `${FIXTURE}/${t.path.replace(/\//g, '__')}` }));
  const packed = packFiles(files, { name: 'Paham', padConvention: 'bare' });
  assert.equal(packed.btih, 'c7675652631519ca0ef73ae9b76d459ef8edc9a9');
  assert.equal(packed.btmh, 'b6f5d19e7cc1838941b37126347519651e062cc0e8cfa065bd1e6f4b82be6caf');
  assert.equal(packed.total, 21_118_717);
  assert.equal(packed.plen, 262_144);
  assert.equal(packed.pieceCount, 88);
});

// Documented manual procedure (no network needed once fixture exists):
// 1. curl -s https://huggingface.co/api/models/DeepNarra/Paham/tree/3e22aa0741b856d64e3276538d9822e8550a5c16?recursive=true
//    -> keep staged files (exclude dotfiles), save to /tmp/paham-tree.json
// 2. Download each file: https://huggingface.co/DeepNarra/Paham/resolve/<rev>/<path> -> /tmp/paham-files/<path with / -> __>
// 3. FAI_LIVE_TESTS=1 node --test test/live-vector.test.mjs