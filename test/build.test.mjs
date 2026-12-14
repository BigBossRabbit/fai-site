import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildListing30401, buildListing2003, buildStatus30402, parse2003, slug } from '../src/build.mjs';
import { generateKeypair, npubFromHex, verifyEvent } from '../src/nostr.mjs';

const keys = (() => { const { seed, pub } = generateKeypair(); return { seed, pub, npub: npubFromHex(pub) }; })();

const fakeInfo = {
  repo: 'test-org/test-model',
  commit: 'abc123def456',
  license: 'apache-2.0',
  files: [
    { path: 'README.md', size: 1740, git_blob: '1'.repeat(40), sha256: null },
    { path: 'model.gguf', size: 105455884, git_blob: '2'.repeat(40), sha256: 'a'.repeat(64) },
  ],
  webseeds: ['https://huggingface.co/test-org/test-model/resolve/abc123def456/model.gguf'],
};

test('slug normalizes repo id', () => {
  assert.equal(slug('Test-Org/Model_X'), 'test-org-model_x');
});

test('buildListing30401: valid signature, addressable d tag, payload parses', () => {
  const ev = buildListing30401(fakeInfo, keys, { magnet: 'magnet:?xt=urn:btih:' + 'b'.repeat(40) });
  assert.ok(verifyEvent(ev));
  assert.equal(ev.kind, 30401);
  assert.equal(ev.tags.find((t) => t[0] === 'd')[1], slug(fakeInfo.repo));
  const payload = JSON.parse(ev.content);
  assert.equal(payload.name, fakeInfo.repo);
  assert.equal(payload.publisher, keys.npub);
  assert.equal(payload.files.length, 2);
  assert.equal(payload.files[1].sha256, 'a'.repeat(64));
  assert.ok(ev.tags.some((t) => t[0] === 'magnet'));
  assert.ok(ev.tags.some((t) => t[0] === 'p' && t[1] === keys.pub));
});

test('buildListing2003: NostrFace-compatible tag schema', () => {
  const ev = buildListing2003(fakeInfo, keys, { btmh: 'btmh:1220' + 'c'.repeat(64) });
  assert.ok(verifyEvent(ev));
  assert.equal(ev.kind, 2003);
  const get = (n) => ev.tags.find((t) => t[0] === n)?.[1];
  assert.equal(get('d'), fakeInfo.repo);
  assert.equal(get('revision'), fakeInfo.commit);
  assert.equal(get('type'), 'model');
  assert.equal(get('size'), String(105455884 + 1740));
  assert.ok(ev.tags.some((t) => t[0] === 'i' && t[1].startsWith('btmh:1220')));
  assert.ok(ev.tags.some((t) => t[0] === 'file' && t[1] === 'model.gguf' && t[2] === '105455884'));
  assert.ok(ev.tags.some((t) => t[0] === 'sha256' && t[1] === 'model.gguf' && t[2] === 'a'.repeat(64)));
  // README has no sha256 (non-LFS) -> no sha256 tag for it
  assert.ok(!ev.tags.some((t) => t[0] === 'sha256' && t[1] === 'README.md'));
});

test('parse2003 roundtrip on our own event', () => {
  const ev = buildListing2003(fakeInfo, keys, { btmh: 'btmh:1220' + 'c'.repeat(64) });
  const rec = parse2003(ev);
  assert.equal(rec.repo, fakeInfo.repo);
  assert.equal(rec.revision, fakeInfo.commit);
  assert.equal(rec.size, 105457624);
  assert.equal(rec.btmh, 'btmh:1220' + 'c'.repeat(64));
  assert.equal(rec.files.length, 2);
  assert.equal(rec.sha256s.length, 1);
});

test('parse2003 handles NostrFace-style event with quantization + git-blob file tags', () => {
  const ev = {
    kind: 2003, created_at: 1797190373, id: 'x', pubkey: 'y', sig: 'z',
    content: '',
    tags: [
      ['title', 'SmolLM2'], ['d', 'jc-builds/SmolLM2-Q4'], ['x', 'rev1'],
      ['i', 'btmh:1220' + 'd'.repeat(64)], ['type', 'model'], ['revision', 'rev1'],
      ['upstream', 'https://huggingface.co/jc-builds/SmolLM2-Q4'], ['format', 'gguf'],
      ['quantization', 'Q4_K_M'],
      ['file', 'model.gguf', '105455884', 'e'.repeat(40)],
      ['sha256', 'model.gguf', 'f'.repeat(64)],
      ['size', '105455884'],
    ],
  };
  const rec = parse2003(ev);
  assert.equal(rec.repo, 'jc-builds/SmolLM2-Q4');
  assert.equal(rec.files[0].git_blob, 'e'.repeat(40));
  assert.equal(rec.sha256s[0].sha256, 'f'.repeat(64));
});

test('buildStatus30402: probe result event', () => {
  const ev = buildStatus30402(fakeInfo.repo, keys, { ok: true, status: 200, bytes: 100 });
  assert.ok(verifyEvent(ev));
  assert.equal(ev.kind, 30402);
  assert.ok(ev.tags.some((t) => t[0] === 'probe' && t[1] === 'ok'));
  assert.ok(ev.tags.some((t) => t[0] === 'bytes' && t[1] === '100'));
});