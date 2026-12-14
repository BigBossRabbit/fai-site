// Cross-seed: scan local model caches (HF / Ollama / LM Studio), create torrents
// for content already on disk (zero extra disk), publish FAI listings with real magnets.
import { readdirSync, statSync, existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createTorrent, magnetUri, computeBtmh, PUBLIC_TRACKERS } from './torrent.mjs';
import { loadOrCreateKeys, publishToRelay, faiDir } from './nostr.mjs';
import { buildListing30401 } from './build.mjs';

export function scanCaches({ minSize = 1024 * 1024 } = {}) {
  const found = [];
  const home = homedir();

  // Hugging Face cache: ~/.cache/huggingface/hub/models--<org>--<name>/snapshots/<rev>/<files>
  const hfHub = join(home, '.cache', 'huggingface', 'hub');
  if (existsSync(hfHub)) {
    for (const modelDir of safeReaddir(hfHub)) {
      const snapRoot = join(hfHub, modelDir, 'snapshots');
      if (!existsSync(snapRoot)) continue;
      for (const rev of safeReaddir(snapRoot)) {
        const snap = join(snapRoot, rev);
        for (const f of walkFiles(snap, minSize)) {
          const rel = f.path.slice(snap.length + 1);
          const repo = modelDir.replace(/^models--/, '').replace(/--/g, '/');
          found.push({ source: 'huggingface', repo, revision: rev, path: f.path, rel, size: f.size });
        }
      }
    }
  }

  // Ollama blobs: ~/.ollama/models/blobs/sha256-<hex> (opaque names; size known)
  const ollamaBlobs = join(home, '.ollama', 'models', 'blobs');
  if (existsSync(ollamaBlobs)) {
    for (const f of safeReaddir(ollamaBlobs)) {
      const p = join(ollamaBlobs, f);
      try {
        const st = statSync(p);
        if (st.size >= minSize && f.startsWith('sha256-')) {
          found.push({ source: 'ollama', repo: `ollama/blob/${f.slice(7, 19)}`, revision: f.slice(7), path: p, rel: f, size: st.size });
        }
      } catch {}
    }
  }

  // LM Studio: ~/.lmstudio/models (if present)
  const lmsRoot = join(home, '.lmstudio', 'models');
  if (existsSync(lmsRoot)) {
    for (const f of walkFiles(lmsRoot, minSize)) {
      found.push({ source: 'lmstudio', repo: `lmstudio/${f.path.slice(lmsRoot.length + 1)}`, revision: 'local', path: f.path, rel: f.path.slice(lmsRoot.length + 1), size: f.size });
    }
  }
  return found;
}

function safeReaddir(dir) {
  try { return readdirSync(dir); } catch { return []; }
}

function walkFiles(dir, minSize, out = [], depth = 0) {
  if (depth > 8) return out;
  for (const name of safeReaddir(dir)) {
    const p = join(dir, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walkFiles(p, minSize, out, depth + 1);
    else if (st.size >= minSize) out.push({ path: p, size: st.size });
  }
  return out;
}

// Torrent for a cache entry. HF snapshot files are often symlinks into the blobs dir —
// statSync follows them, so hashing works; we hash the resolved content.
export function torrentFor(entry) {
  const t = createTorrent(entry.path);
  let btmh = null;
  try { btmh = computeBtmh(entry.path); } catch {}
  return { ...t, btmh, magnet: magnetUri({ infohash: t.infohash, name: t.name }) };
}

export async function runCrossSeed({ minSize = 1024 * 1024, publish = false, relays = null, limit = null } = {}) {
  const keys = loadOrCreateKeys();
  const entries = scanCaches({ minSize });
  const outDir = join(faiDir(), 'torrents');
  mkdirSync(outDir, { recursive: true });
  const seeded = [];
  const take = limit ? entries.slice(0, limit) : entries;
  for (const e of take) {
    try {
      const t = torrentFor(e);
      const torrentPath = join(outDir, `${t.infohash}.torrent`);
      writeFileSync(torrentPath, t.torrent);
      seeded.push({ ...e, infohash: t.infohash, btmh: t.btmh, magnet: t.magnet, pieces: t.pieces, torrentPath, seeded_at: Math.floor(Date.now() / 1000) });
      console.log(`seeded ${e.repo} (${(e.size / 1e9).toFixed(2)} GB) -> ${t.infohash}`);
    } catch (err) {
      console.error(`skip ${e.path}: ${err.message}`);
    }
  }
  const logPath = join(faiDir(), 'seeded.jsonl');
  if (seeded.length) {
    writeFileSync(logPath, seeded.map((s) => JSON.stringify(s)).join('\n') + '\n', { flag: 'a' });
  }
  console.log(`\n${seeded.length} torrents created (${logPath})`);

  if (publish && seeded.length) {
    // Publish FAI listings for cross-seeded content: real magnets, publisher = us.
    for (const s of seeded.slice(0, 50)) {
      const info = {
        repo: s.repo, commit: s.revision, license: null,
        files: [{ path: s.rel, size: s.size, sha256: null, git_blob: null }],
        webseeds: [],
      };
      const ev = buildListing30401(info, keys, { magnet: s.magnet, btmh: s.btmh });
      for (const url of relays || []) {
        const r = await publishToRelay(url, ev);
        console.log(`${r.ok ? 'OK ' : 'ERR'} ${url} ${ev.id.slice(0, 12)} ${r.detail || ''}`);
      }
    }
  }
  return seeded;
}