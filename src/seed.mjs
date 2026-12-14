// Seed: publish catalog listings to relays + write the static snapshot (JS-off fallback).
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadOrCreateKeys, publishToRelay, DEFAULT_RELAYS, faiDir } from './nostr.mjs';
import { buildListing30401, buildListing2003, buildStatus30402 } from './build.mjs';
import { probeWebseed } from './hf.mjs';

// Load manifest entries (JSONL): each = repoInfo-shaped record (+ optional magnet/btmh/webseeds).
export function loadManifest(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

export async function seed({ manifestPath, relays = DEFAULT_RELAYS, probe = false, probeLimit = 10, snapshotPath = null, repoRoot = null }) {
  const keys = loadOrCreateKeys();
  const entries = loadManifest(manifestPath);
  if (!entries.length) { console.error('manifest empty — run `fai index` first'); return { published: 0 }; }
  console.log(`npub: ${keys.npub}`);
  console.log(`manifest: ${entries.length} listings`);

  let published = 0;
  const results = [];
  let probes = 0;
  for (const entry of entries) {
    const info = entry.info || entry;
    const e30401 = buildListing30401(info, keys, { magnet: entry.magnet, btih: entry.btih, btmh: entry.btmh, webseeds: entry.webseeds });
    const e2003 = buildListing2003(info, keys, { magnet: entry.magnet, btih: entry.btih, btmh: entry.btmh });
    for (const ev of [e30401, e2003]) {
      let anyOk = false;
      for (const url of relays) {
        const r = await publishToRelay(url, ev);
        if (r.ok) anyOk = true;
        results.push({ id: ev.id, kind: ev.kind, url, ok: r.ok, detail: r.detail });
      }
      if (anyOk) published++;
      const failDetail = results.filter((r) => r.id === ev.id && !r.ok).map((r) => r.detail).filter(Boolean).join(' · ');
      console.log(`${anyOk ? 'OK ' : 'ERR'} kind:${ev.kind} ${info.repo} ${ev.id.slice(0, 12)}${anyOk ? '' : '  [' + failDetail.slice(0, 90) + ']'}`);
    }
    if (probe && probes < probeLimit && info.webseeds && info.webseeds.length) {
      probes++;
      const p = await probeWebseed(info.webseeds[0]);
      const st = buildStatus30402(info.repo, keys, p);
      for (const url of relays.slice(0, 1)) await publishToRelay(url, st);
      console.log(`PROBE ${info.repo}: ${p.ok ? 'available' : 'unavailable'} (${p.status})`);
    }
  }

  if (snapshotPath) {
    writeSnapshot(entries, snapshotPath, keys);
    console.log(`snapshot: ${snapshotPath}`);
  }
  return { published, results, keys };
}

// Static catalog page — same estate tokens, zero JS, works with JS off / Tor.
export function writeSnapshot(entries, outPath, keys) {
  const rows = entries.map((entry) => {
    const info = entry.info || entry;
    const sizeGB = ((info.files || []).reduce((a, f) => a + (f.size || 0), 0) / 1e9).toFixed(2);
    const shaCount = (info.files || []).filter((f) => f.sha256).length;
    const fileCount = (info.files || []).length;
    const magnet = entry.magnet || '';
    const ws = (entry.webseeds || info.webseeds || [])[0] || '';
    return `<tr>
  <td><a href="${info.hf_url || 'https://huggingface.co/' + info.repo}">${info.repo}</a></td>
  <td>${sizeGB} GB</td>
  <td>${fileCount}${shaCount ? ` <span class="dim">(${shaCount} sha256)</span>` : ''}</td>
  <td>${info.license || '—'}</td>
  <td>${magnet ? `<code class="hash">${magnet.slice(0, 42)}…</code>` : '<span class="dim">webseed</span>'}</td>
  <td>${ws ? `<a href="${ws}">webseed</a>` : '<span class="dim">—</span>'}</td>
  <td><code class="hash">${(entry.event_id || '').slice(0, 16)}</code></td>
</tr>`;
  }).join('\n');

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>FAI — Sovereign Model Archive — Static Catalog</title>
<meta name="description" content="Static catalog snapshot. No JavaScript. No tracking.">
<style>
  :root { --canvas:#0a0c08; --ink:#e8e4d8; --gold:#c9a84c; --line:#23281e; --dim:#8a8f7d; }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--canvas); color:var(--ink);
         font:16px/1.6 ui-sans-serif,system-ui,-apple-system,sans-serif; }
  .wrap { max-width:960px; margin:0 auto; padding:48px 20px 80px; text-align:center; }
  h1 { font-family:ui-serif,Georgia,serif; font-weight:400; letter-spacing:.06em; margin:0 0 8px; }
  .tagline { color:var(--dim); margin:0 0 32px; }
  .publisher { color:var(--gold); font-size:.85rem; word-break:break-all; }
  table { width:100%; border-collapse:collapse; margin-top:24px; font-size:.9rem; text-align:left; }
  th { color:var(--gold); font-weight:500; border-bottom:1px solid var(--line); padding:8px; text-align:left; }
  td { border-bottom:1px solid var(--line); padding:8px; vertical-align:top; }
  a { color:var(--ink); }
  .dim { color:var(--dim); }
  code.hash { font-size:.75rem; color:var(--dim); word-break:break-all; }
  footer { margin-top:40px; color:var(--dim); font-size:.8rem; }
  @media (max-width:640px){ table{display:block;overflow-x:auto;} }
</style>
</head>
<body>
<div class="wrap">
  <h1>FAI — Sovereign Model Archive</h1>
  <p class="tagline">Static catalog snapshot — no JavaScript, no tracking, no reference.</p>
  <p class="publisher">publisher: ${keys.npub}</p>
  <table>
    <thead><tr><th>Model</th><th>Size</th><th>Files</th><th>License</th><th>Magnet</th><th>Webseed</th><th>Event</th></tr></thead>
    <tbody>
${rows}
    </tbody>
  </table>
  <footer>Generated ${new Date().toISOString()} · fai.okinent.org · index events signed on public Nostr relays</footer>
</div>
</body>
</html>`;
  mkdirSync(join(outPath, '..'), { recursive: true });
  writeFileSync(outPath, html);
}