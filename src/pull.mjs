// Pull: resolve a listing from relays (or local manifest), download via webseeds,
// verify sha256 per file. Magnets are printed for torrent clients when present.
import { mkdirSync, writeFileSync, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { queryRelay, DEFAULT_RELAYS } from './nostr.mjs';
import { parse2003 } from './build.mjs';
import { loadManifest } from './seed.mjs';
import { slug } from './build.mjs';

export async function resolve(repoOrSlug, { relays = DEFAULT_RELAYS, manifestPath = null } = {}) {
  // 1) local manifest
  if (manifestPath) {
    const entries = loadManifest(manifestPath);
    const hit = entries.find((e) => {
      const info = e.info || e;
      return slug(info.repo) === repoOrSlug || info.repo === repoOrSlug;
    });
    if (hit) { const info = hit.info || hit; return { source: 'manifest', info, magnet: hit.magnet, btmh: hit.btmh }; }
  }
  // 2) relays: kind 30401 with d=slug
  const dTag = repoOrSlug.includes('/') ? slug(repoOrSlug) : repoOrSlug;
  for (const url of relays) {
    const evs = await queryRelay(url, [{ kinds: [30401], '#d': [dTag], limit: 5 }], { timeoutMs: 12000 });
    if (evs.length) {
      const latest = evs.sort((a, b) => b.created_at - a.created_at)[0];
      try {
        const payload = JSON.parse(latest.content);
        return { source: `relay:${url}`, info: payload, event: latest };
      } catch {}
    }
  }
  return null;
}

export async function pull(repoOrSlug, { outDir = join(homedir(), 'Downloads', 'fai'), relays = DEFAULT_RELAYS, manifestPath = null, maxFiles = null } = {}) {
  const rec = await resolve(repoOrSlug, { relays, manifestPath });
  if (!rec) { console.error(`not found: ${repoOrSlug}`); return null; }
  const info = rec.info;
  console.log(`source: ${rec.source}`);
  console.log(`model:  ${info.name || info.repo}`);
  if (rec.magnet) console.log(`magnet: ${rec.magnet}`);
  if (rec.btmh) console.log(`btmh:   ${rec.btmh}`);

  const files = (info.files || []).filter((f) => f.sha256 && f.size > 0);
  const take = maxFiles ? files.slice(0, maxFiles) : files;
  if (!take.length) {
    console.log('no sha256-verified files to fetch (webseed listing). Open the magnet in your torrent client, or fetch from HF directly.');
    return rec;
  }
  const dir = join(outDir, slug(info.name || info.repo));
  mkdirSync(dir, { recursive: true });
  let ok = 0;
  for (const f of take) {
    const wsUrl = (info.webseeds || []).find((u) => u.endsWith(encodeURI(f.path))) ||
      `https://huggingface.co/${info.repo}/resolve/${info.revision || 'main'}/${encodeURI(f.path)}`;
    const dest = join(dir, f.path.replace(/[\/]/g, '_'));
    console.log(`fetch ${f.path} (${(f.size / 1e6).toFixed(1)} MB) from ${wsUrl}`);
    try {
      const res = await fetch(wsUrl, { redirect: 'follow' });
      if (!res.ok) { console.error(`  HTTP ${res.status}`); continue; }
      const hash = createHash('sha256');
      const ws = createWriteStream(dest);
      for await (const chunk of res.body) { hash.update(chunk); ws.write(chunk); }
      await new Promise((r) => ws.end(r));
      const digest = hash.digest('hex');
      if (digest !== f.sha256) { console.error(`  SHA256 MISMATCH (got ${digest.slice(0, 16)}…)`); continue; }
      console.log(`  verified ${digest.slice(0, 16)}…`);
      ok++;
    } catch (e) {
      console.error(`  failed: ${e.message}`);
    }
  }
  console.log(`done: ${ok}/${take.length} files verified -> ${dir}`);
  return { ...rec, dir, ok };
}