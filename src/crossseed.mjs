// Cross-seed: scan local caches (HF / Ollama / LM Studio) and seed them as
// canonical PACKING_SPEC v1 hybrid torrents — the same folder packs to the
// same infohash in every tool, so FAI swarms interop with PirateFace/NostrFace.
import { readdirSync, statSync, writeFileSync, appendFileSync, existsSync, mkdirSync, openSync, closeSync, truncateSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { packFiles, buildTorrent, magnetUri } from './torrent.mjs';
import { DEFAULT_RELAYS, faiDir, publishToRelay } from './nostr.mjs';

function walkFiles(dir, depth = 0) {
  const out = [];
  if (depth > 8) return out;
  let entries;
  try { entries = readdirSync(dir); } catch { return out; }
  for (const name of entries) {
    const p = join(dir, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) out.push(...walkFiles(p, depth + 1));
    else if (st.isFile()) out.push({ path: p, size: st.size });
  }
  return out;
}

// Returns [{ repo, revision, source, rel, path, size }]
export function scanCaches() {
  const out = [];
  const hfHub = join(homedir(), '.cache', 'huggingface', 'hub');
  if (existsSync(hfHub)) {
    for (const modelDir of readdirSync(hfHub)) {
      const repo = modelDir.replace(/^models--/, '').replace(/--/g, '/');
      const snapshots = join(hfHub, modelDir, 'snapshots');
      if (!existsSync(snapshots)) continue;
      for (const rev of readdirSync(snapshots)) {
        for (const f of walkFiles(join(snapshots, rev))) {
          out.push({ repo, revision: rev, source: 'huggingface', rel: f.path.slice(join(snapshots, rev).length + 1), path: f.path, size: f.size });
        }
      }
    }
  }
  const ollama = join(homedir(), '.ollama', 'models', 'blobs');
  if (existsSync(ollama)) {
    for (const f of walkFiles(ollama)) {
      const blobId = f.path.slice(ollama.length + 1);
      out.push({ repo: `ollama:${blobId.slice(7, 19)}`, revision: blobId, source: 'ollama', rel: blobId, path: f.path, size: f.size });
    }
  }
  const lmsRoot = join(homedir(), '.lmstudio', 'models');
  if (existsSync(lmsRoot)) {
    for (const repoDir of readdirSync(lmsRoot)) {
      for (const revDir of readdirSync(join(lmsRoot, repoDir))) {
        for (const f of walkFiles(join(lmsRoot, repoDir, revDir))) {
          out.push({ repo: repoDir, revision: revDir, source: 'lmstudio', rel: f.path.slice(join(lmsRoot, repoDir, revDir).length + 1), path: f.path, size: f.size });
        }
      }
    }
  }
  return out;
}

// Pack one repo folder (all its files) into a canonical hybrid torrent.
// name = repo basename (never author--model), per spec Section 2.
// padConvention: 'indexed' (hybrid.py default) | 'bare' (matches libtorrent-style live torrents, e.g. Paham).
export function packGroup(group, { padConvention = 'indexed' } = {}) {
  const name = group.repo.split('/').pop();
  const files = group.files.map((f) => ({ parts: f.rel.split('/'), path: f.path }));
  const packed = packFiles(files, { name, padConvention });
  // BEP-19: url-list entries are BASE urls — for multi-file torrents the client
  // appends `<info.name>/<rel>`, which 404s on HF (repos are flat). Per-file
  // resolve URLs live in the 30401 listing's `webseeds` instead; keep the
  // torrent's url-list empty so clients don't hammer dead URLs.
  const urlList = group.source === 'huggingface' ? [] : [];
  const torrent = buildTorrent(packed, { urlList });
  const magnet = magnetUri({ infohash: packed.btih, btmh: packed.btmh, name });
  return { packed, torrent, magnet, name, urlList };
}

export async function runCrossSeed(opts = {}) {
  const limit = opts.limit ?? 0;
  const minSize = opts.minSize ?? 1024 * 1024;
  const publish = !!opts.publish;
  const relays = opts.relays ?? DEFAULT_RELAYS;
  const outDir = opts.outDir ?? join(faiDir(), 'torrents');
  const padConvention = opts.padConvention ?? 'indexed';

  const raw = [...scanCaches()];
  for (const d of opts.dirs ?? []) {
    for (const f of walkFiles(d.dir)) {
      raw.push({ repo: d.repo, revision: d.revision, source: d.hf ? 'local-dir-hf' : 'local-dir', rel: f.path.slice(d.dir.length + 1), path: f.path, size: f.size });
    }
  }
  const entries = raw.filter((e) => e.size >= minSize);
  const groups = new Map();
  for (const e of entries) {
    const key = `${e.repo}@${e.revision}`;
    if (!groups.has(key)) groups.set(key, { repo: e.repo, revision: e.revision, source: e.source, files: [] });
    groups.get(key).files.push(e);
  }
  let list = [...groups.values()];
  if (opts.only) list = list.filter((g) => g.repo.toLowerCase().includes(opts.only.toLowerCase()));
  if (limit > 0) list = list.slice(0, limit);
  if (!list.length) { console.log('no cache entries above minSize — nothing to cross-seed'); return []; }

  mkdirSync(outDir, { recursive: true });
  const seeded = [];
  const listings = [];
  for (const g of list) {
    const { packed, torrent, magnet, urlList } = packGroup(g, { padConvention });
    const torrentPath = join(outDir, `${packed.btih}.torrent`);
    writeFileSync(torrentPath, torrent);
    // Materialize declared pad files (BEP-47 'p' attr). Clients like aria2 do
    // not create them, and piece checks fail in pad regions without them.
    try {
      const f0 = g.files[0];
      const srcDir = f0.path.slice(0, f0.path.length - f0.rel.length - 1);
      if (g.files.every((f) => f.path.startsWith(srcDir + '/'))) {
        const padDir = join(srcDir, '.pad');
        let pads = 0;
        for (const pf of packed.info.files || []) {
          if (pf.attr === 'p') {
            const rel = pf.path.join('/');
            mkdirSync(padDir, { recursive: true });
            const fh = openSync(join(padDir, rel), 'w');
            closeSync(fh);
            truncateSync(join(padDir, rel), pf.length);
            pads++;
          }
        }
        if (pads) console.log(`pads: materialized ${pads} pad file(s) -> ${padDir}`);
      }
    } catch (e) { console.log(`pads: skipped (${e.message})`); }
    seeded.push({
      repo: g.repo, revision: g.revision, source: g.source,
      btih: packed.btih, btmh: packed.btmh, magnet, torrentPath,
      name: g.repo.split('/').pop(), files: g.files.length,
      totalSize: packed.total, pieceLength: packed.plen, padConvention,
      seeded_at: new Date().toISOString(),
    });
    console.log(`seeded ${g.repo}@${g.revision.slice(0, 8)} | ${g.files.length} files | ${(packed.total / 1e9).toFixed(2)} GB | btih ${packed.btih.slice(0, 12)}… | btmh ${packed.btmh.slice(0, 12)}…`);
    if (publish) {
      listings.push({
        repo: g.repo, commit: g.revision, name: g.repo.split('/').pop(), description: '', license: null,
        files: g.files.map((f) => ({ path: f.rel, size: f.size, sha256: null })),
        revision: g.revision, hf_url: `https://huggingface.co/${g.repo}`, publisher: null,
        size_bytes: packed.total,
        webseeds: (g.source === 'huggingface' || g.source === 'local-dir-hf')
          ? g.files.map((f) => `https://huggingface.co/${g.repo}/resolve/${g.revision}/${f.rel}`)
          : [],
        magnet, btih: packed.btih, btmh: packed.btmh,
        indexed_at: new Date().toISOString(),
      });
    }
  }
  appendFileSync(join(faiDir(), 'seeded.jsonl'), seeded.map((s) => JSON.stringify(s)).join('\n') + '\n');
  console.log(`${seeded.length} torrents -> ${outDir}`);

  if (publish) {
    const { loadOrCreateKeys } = await import('./nostr.mjs');
    const { buildListing30401, buildListing2003 } = await import('./build.mjs');
    const keys = loadOrCreateKeys();
    for (const info of listings) {
      for (const ev of [
        buildListing30401(info, keys, { magnet: info.magnet, btih: info.btih, btmh: info.btmh, webseeds: info.webseeds }),
        buildListing2003(info, keys, { magnet: info.magnet, btih: info.btih, btmh: info.btmh }),
      ]) {
        for (const r of relays) {
          try { await publishToRelay(r, ev); console.log(`OK kind:${ev.kind} -> ${r}`); } catch (err) { console.log(`FAIL kind:${ev.kind} -> ${r}: ${err.message}`); }
        }
      }
    }
  }
  return seeded;
}