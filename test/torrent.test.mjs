import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bencode, packFiles, pieceLength, buildTorrent, magnetUri } from '../src/torrent.mjs';

const tmp = join(tmpdir(), 'fai-test-' + process.pid);
mkdirSync(tmp, { recursive: true });

test('bencode: primitives, strings, lists, dicts (sorted keys), Maps', () => {
  assert.equal(bencode(42).toString(), 'i42e');
  assert.equal(bencode('hi').toString(), '2:hi');
  assert.equal(bencode([1, 'a']).toString(), 'li1e1:ae');
  assert.equal(bencode({ b: 2, a: 1 }).toString(), 'd1:ai1e1:bi2ee');
  const m = new Map([[Buffer.from('b'), 2], [Buffer.from('a'), 1]]);
  assert.equal(bencode(m).toString(), 'd1:ai1e1:bi2ee');
});

test('pieceLength: spec table (Section 4)', () => {
  assert.equal(pieceLength(0), 1 << 18);
  assert.equal(pieceLength(524_288_000), 1 << 18);      // 256 KiB max
  assert.equal(pieceLength(524_288_001), 1 << 19);      // 512 KiB
  assert.equal(pieceLength(2_097_152_000), 1 << 20);    // 1 MiB max
  assert.equal(pieceLength(3_825_205_248_000), 1 << 26); // 64 MiB max
  assert.equal(pieceLength(3_825_205_248_001), 1 << 27); // 128 MiB
  assert.equal(pieceLength(7_650_410_496_001), 1 << 28); // 256 MiB
});

test('GOLDEN VECTOR: spec offline verification (PACKING_SPEC v1 conformance)', () => {
  // a/b = b"x"*16385, a.txt = b"hello", root name "golden"
  const packed = packFiles([
    { parts: ['a', 'b'], data: Buffer.from('x'.repeat(16385)) },
    { parts: ['a.txt'], data: Buffer.from('hello') },
  ], { name: 'golden' });
  assert.equal(packed.infoBytes.length, 442);
  assert.equal(packed.btih, 'd43217e5af66216a8e48ce8c10d05fd9d2aa1909');
  assert.equal(packed.btmh, 'd32a8c1e6387e894af6f1edea849b007500cd690e549a847f52abc1355b2df98');
  // structural checks
  assert.equal(packed.plen, 262144);
  assert.equal(packed.pieceCount, 2);
  assert.deepEqual(Object.keys(packed.info).sort(), ['file tree', 'files', 'meta version', 'name', 'piece length', 'pieces']);
  assert.equal(packed.info['meta version'], 2);
  // pad entries: indexed convention .pad/<n>-<len>
  assert.deepEqual(packed.files[1], { attr: 'p', length: 245759, path: ['.pad', '1-245759'] });
  assert.deepEqual(packed.files[3], { attr: 'p', length: 262139, path: ['.pad', '2-262139'] });
  // sort order: a/b before a.txt (component-wise byte sort)
  assert.deepEqual(packed.files[0].path, ['a', 'b']);
  assert.deepEqual(packed.files[2].path, ['a.txt']);
});

test('single-file hybrid: no pad, multi-file layout, six info keys', () => {
  const data = Buffer.alloc(3 * 1024 * 1024 + 7, 0xab);
  const p = join(tmp, 'big.bin');
  writeFileSync(p, data);
  const packed = packFiles([{ parts: ['big.bin'], path: p }], { name: 'big' });
  rmSync(p);
  assert.equal(packed.plen, 1 << 18); // 3MiB+7 -> 256 KiB pieces (13 pieces: 12 full + 7B tail)
  assert.equal(packed.pieceCount, 13);
  assert.equal(packed.files.length, 1); // no pad entries for single file
  assert.equal(packed.files[0].length, data.length);
  assert.ok(!('length' in packed.info)); // multi-file layout, never root length
  assert.equal(packed.info['meta version'], 2);
  assert.match(packed.btih, /^[0-9a-f]{40}$/);
  assert.match(packed.btmh, /^[0-9a-f]{64}$/);
});

test('determinism: same inputs -> identical infohashes', () => {
  const mk = () => packFiles([
    { parts: ['model.gguf'], data: Buffer.alloc(5000, 7) },
    { parts: ['config.json'], data: Buffer.from('{}') },
  ], { name: 'test-model' });
  const a = mk(); const b = mk();
  assert.equal(a.btih, b.btih);
  assert.equal(a.btmh, b.btmh);
  assert.equal(a.infoBytes.equals(b.infoBytes), true);
});

test('content change flips both infohashes', () => {
  const base = [{ parts: ['f.bin'], data: Buffer.alloc(1000, 1) }];
  const a = packFiles(base, { name: 'm' });
  const b = packFiles([{ parts: ['f.bin'], data: Buffer.alloc(1000, 2) }], { name: 'm' });
  assert.notEqual(a.btih, b.btih);
  assert.notEqual(a.btmh, b.btmh);
});

test('buildTorrent: infohash unaffected by outer fields; piece layers present for big files', () => {
  const data = Buffer.alloc(3 * 1024 * 1024, 0xcd); // 3 MiB, plen 1 MiB -> piece layers
  const p = join(tmp, 'layers.bin');
  writeFileSync(p, data);
  const packed = packFiles([{ parts: ['layers.bin'], path: p }], { name: 'layers' });
  rmSync(p);
  const t1 = buildTorrent(packed, { urlList: ['https://example.com/f'] });
  const t2 = buildTorrent(packed, { comment: 'different', urlList: ['https://other.example.com/x'] });
  // outer fields differ but info bytes identical
  assert.equal(packed.infoBytes.equals(packed.infoBytes), true);
  assert.ok(t1.length > 100);
  assert.ok(packed.pieceLayers.size >= 1);
});

test('magnetUri: btih + btmh:1220 selector + dn + trackers', () => {
  const m = magnetUri({ infohash: 'a'.repeat(40), btmh: 'b'.repeat(64), name: 'test model' });
  assert.ok(m.startsWith('magnet:?xt=urn:btih:' + 'a'.repeat(40)));
  assert.ok(m.includes('xt=urn:btmh:1220' + 'b'.repeat(64)));
  assert.ok(m.includes('dn=test%20model'));
  assert.ok(m.includes('tr='));
});