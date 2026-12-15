// Manifest builders: HF repo metadata -> signed Nostr listings.
// Two kinds, both emitted per listing:
//   kind 30401 — FAI-native addressable listing (d=<repo slug>, payload JSON in content)
//   kind 2003  — NIP-35-style model-info event, NostrFace-compatible tag schema (interop)
import { signEvent } from './nostr.mjs';

export const slug = (repoId) => repoId.toLowerCase().replace(/[\/]/g, '-');

// kind 30401 — FAI native. Content = JSON payload.
export function buildListing30401(info, keys, { magnet = null, btih = null, btmh = null, webseeds = null } = {}) {
  const payload = {
    repo: info.repo,
    name: info.repo,
    description: `Open-weight model archive listing: ${info.repo}`,
    license: info.license,
    size_bytes: info.files.reduce((a, f) => a + (f.size || 0), 0),
    revision: info.commit,
    hf_url: `https://huggingface.co/${info.repo}`,
    publisher: keys.npub,
    files: info.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256, git_blob: f.git_blob })),
    webseeds: webseeds || info.webseeds,
    magnet, btih, btmh,
    indexed_at: Math.floor(Date.now() / 1000),
  };
  const tags = [
    ['d', slug(info.repo)],
    ['t', 'model'],
    ['p', keys.pub],
    ...(magnet ? [['magnet', magnet]] : []),
    ...(btmh ? [['i', btmh]] : []),
    ['upstream', `https://huggingface.co/${info.repo}`],
  ];
  return signEvent({
    kind: 30401,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: JSON.stringify(payload),
  }, keys.seed);
}

// kind 2003 — NostrFace-compatible schema (their catalog tag convention).
// Tags: title, t, d, x(revision), i(btmh), type, revision, upstream, format?, size,
// per-file: [file, path, size, git_blob], [sha256, path, sha256]
export function buildListing2003(info, keys, { magnet = null, btih = null, btmh = null } = {}) {
  const total = info.files.reduce((a, f) => a + (f.size || 0), 0);
  const S = (v) => (v == null ? '' : String(v));
  const tags = [
    ['title', S(info.repo.split('/').pop())],
    ['t', S(info.repo)],
    ['d', S(info.repo)],
    ['x', S(info.commit)],
    ...(btmh ? [['i', S(btmh)]] : []),
    ['type', 'model'],
    ['revision', S(info.commit)],
    ['upstream', `https://huggingface.co/${info.repo}`],
    ...info.files.map((f) => ['file', S(f.path), String(f.size || 0), S(f.git_blob)]),
    ...info.files.filter((f) => f.sha256).map((f) => ['sha256', S(f.path), S(f.sha256)]),
    ['size', String(total)],
  ];
  return signEvent({
    kind: 2003,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: `Open-weight model listing. Verified by sha256 where upstream provides it. Upstream: https://huggingface.co/${info.repo}`,
  }, keys.seed);
}

// Swarm status event — kind 30402, addressable by slug. Webseed availability probe result.
export function buildStatus30402(repoId, keys, probe) {
  const tags = [
    ['d', slug(repoId)],
    ['t', 'status'],
    ['p', keys.pub],
    ['probe', probe.ok ? 'ok' : 'fail'],
    ['http', String(probe.status)],
    ['at', String(Math.floor(Date.now() / 1000))],
    ...(probe.bytes ? [['bytes', String(probe.bytes)]] : []),
  ];
  return signEvent({
    kind: 30402,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: `Webseed availability: ${probe.ok ? 'available' : 'unavailable'} (${probe.status})`,
  }, keys.seed);
}

// Parse a kind 2003 event (theirs or ours) into a normalized record.
export function parse2003(ev) {
  const tag = (name) => ev.tags.filter((t) => t[0] === name);
  const get = (name) => tag(name)[0]?.[1] ?? null;
  return {
    id: ev.id,
    pubkey: ev.pubkey,
    created_at: ev.created_at,
    title: get('title'),
    repo: get('d'),
    revision: get('revision'),
    upstream: get('upstream'),
    btmh: get('i'),
    type: get('type'),
    size: Number(get('size')) || null,
    files: tag('file').map((t) => ({ path: t[1], size: Number(t[2]), git_blob: t[3] })),
    sha256s: tag('sha256').map((t) => ({ path: t[1], sha256: t[2] })),
  };
}