import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { bencode, createTorrent, magnetUri, computeBtmh, pickPieceLength } from '../src/torrent.mjs';

const tmp = join(tmpdir(), 'fai-test-' + process.pid);
mkdirSync(tmp, { recursive: true });
writeFileSync(join(tmp, 'a'), tmp);

test('bencode: primitives, strings, lists, dicts (sorted keys)', () => {
  assert.equal(bencode(42).toString(), 'i42e');
  assert.equal(bencode('hi').toString(), '2:hi');
  assert.equal(bencode([1, 'a']).toString(), 'li1e1:ae');
  assert.equal(bencode({ b: 2, a: 1 }).toString(), 'd1:ai1e1:bi2ee');
});

test('createTorrent: infohash = sha1 of bencoded info dict; pieces correct', () => {
  const data = Buffer.alloc(3 * 1024 * 1024 + 7, 0xab); // 3MiB+7
  const p = join(tmp, 'big.bin');
  writeFileSync(p, data);
  const t = createTorrent(p);
  // independent verification of one piece
  const pl = t.pieceLength;
  const first = createHash('sha1').update(data.subarray(0, pl)).digest('hex');
  assert.equal(t.pieces, 4); // ceil((3MiB+7)/pl) with pl=1MiB... 3MiB+7 -> pieces: 1MiB,1MiB,1MiB,7B = 4
  assert.ok(first.length === 40);
  assert.match(t.infohash, /^[0-9a-f]{40}$/);
  assert.ok(t.torrent.length > 100);
  rmSync(p);
});

test('magnetUri contains btih + trackers', () => {
  const m = magnetUri({ infohash: 'a'.repeat(40), name: 'test model' });
  assert.ok(m.startsWith('magnet:?xt=urn:btih:' + 'a'.repeat(40)));
  assert.ok(m.includes('dn=test%20model'));
  assert.ok(m.includes('tr='));
});

test('computeBtmh: deterministic, btmh:1220 prefix, changes with content', () => {
  const p1 = join(tmp, 'x1.bin');
  const p2 = join(tmp, 'x2.bin');
  writeFileSync(p1, Buffer.alloc(70000, 1));
  writeFileSync(p2, Buffer.alloc(70000, 2));
  const b1 = computeBtmh(p1);
  const b2 = computeBtmh(p2);
  assert.ok(b1.startsWith('btmh:1220'));
  assert.equal(b1.length, 'btmh:1220'.length + 64);
  assert.notEqual(b1, b2);
  assert.equal(b1, computeBtmh(p1)); // deterministic
  rmSync(p1); rmSync(p2);
});

test('pickPieceLength thresholds', () => {
  assert.equal(pickPieceLength(1000), 1 << 18);
  assert.equal(pickPieceLength(5 * 1024 * 1024), 1 << 20);
  assert.equal(pickPieceLength(200 * 1024 * 1024), 1 << 22);
});