#!/usr/bin/env node
// fai — Sovereign Model Archive CLI. Zero dependencies.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOrCreateKeys, DEFAULT_RELAYS, publishToRelay, queryRelay, verifyEvent, faiDir } from './nostr.mjs';
import { topModels, repoInfo, probeWebseed } from './hf.mjs';
import { buildListing30401, buildListing2003, buildStatus30402, parse2003, slug } from './build.mjs';
import { seed, loadManifest } from './seed.mjs';
import { pull, resolve } from './pull.mjs';
import { runCrossSeed } from './crossseed.mjs';
import { startRelay } from './relay.mjs';
import { publishNsite } from './nsite.mjs';

const arg = (name, def = null) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.split('=').slice(1).join('=') : def;
};
const flag = (name) => process.argv.includes(`--${name}`);

const cmd = process.argv[2];
const manifestPath = arg('manifest', join(faiDir(), 'manifest.jsonl'));

const commands = {
  async init() {
    const keys = loadOrCreateKeys();
    console.log(`npub: ${keys.npub}`);
    console.log(`keys: ${join(faiDir(), 'keys.json')} (mode 600 — never publish the nsec)`);
  },

  async index() {
    const out = arg('out', manifestPath);
    const repo = arg('repo', null);
    if (repo) {
      console.log(`indexing ${repo}...`);
      const info = await repoInfo(repo);
      const line = JSON.stringify({ info });
      const existing = existsSync(out) ? readFileSync(out, 'utf8') : '';
      const lines = existing.split('\n').filter(Boolean);
      if (!lines.some((l) => { try { return (JSON.parse(l).info || {}).repo === repo; } catch { return false; } })) lines.push(line);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, lines.join('\n') + '\n');
      console.log(`  ${info.repo} — ${info.files.length} files, ${(info.files.reduce((a, f) => a + f.size, 0) / 1e9).toFixed(2)} GB`);
      console.log(`manifest: ${out} (${lines.length} listings)`);
      return;
    }
    const limit = Number(arg('limit', 25));
    const sort = arg('sort', 'downloads');
    console.log(`indexing top ${limit} models by ${sort}...`);
    const tops = await topModels({ limit, sort });
    const lines = [];
    for (const t of tops) {
      try {
        const info = await repoInfo(t.id);
        lines.push(JSON.stringify({ info }));
        console.log(`  ${t.id} — ${info.files.length} files, ${(info.files.reduce((a, f) => a + f.size, 0) / 1e9).toFixed(2)} GB`);
      } catch (e) {
        console.error(`  skip ${t.id}: ${e.message}`);
      }
    }
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, lines.join('\n') + '\n');
    console.log(`manifest: ${out} (${lines.length} listings)`);
  },

  async seed() {
    const relays = arg('relays', null)?.split(',').filter(Boolean) || DEFAULT_RELAYS;
    const snapshot = arg('snapshot', null);
    await seed({ manifestPath, relays, probe: flag('probe'), snapshotPath: snapshot });
  },

  async import() {
    // Import kind:2003 ecosystem listings (NostrFace-compatible) as FAI aggregator entries.
    // Source: --catalog <path> (their catalog.json) or --relays (live query).
    const keys = loadOrCreateKeys();
    const records = [];
    const catalogPath = arg('catalog', null);
    if (catalogPath) {
      const d = JSON.parse(readFileSync(catalogPath, 'utf8'));
      const models = d.models || d.archives || (Array.isArray(d) ? d : []);
      for (const ev of models) {
        if (ev.kind === 2003) records.push(parse2003(ev));
      }
    } else {
      const relays = arg('relays', null)?.split(',').filter(Boolean) || DEFAULT_RELAYS;
      for (const url of relays) {
        const evs = await queryRelay(url, [{ kinds: [2003], limit: Number(arg('limit', 300)) }], { timeoutMs: 20000 });
        for (const ev of evs) if (verifyEvent(ev)) records.push(parse2003(ev));
      }
    }
    // dedupe by repo (d tag)
    const byRepo = new Map();
    for (const r of records) if (r.repo && !byRepo.has(r.repo)) byRepo.set(r.repo, r);
    const out = arg('out', join(faiDir(), 'manifest-import.jsonl'));
    const lines = [];
    for (const r of byRepo.values()) {
      // i-tag arrives as `urn:btmh:1220<hex>` (or bare/1220-prefixed hex); normalize to raw hex
      const btmhHex = r.btmh ? r.btmh.replace(/^urn:btmh:/, '').replace(/^1220/, '') : null;
      const magnet = btmhHex ? `magnet:?xt=urn:btmh:1220${btmhHex}&xt=urn:btih:${btmhHex}` : null;
      lines.push(JSON.stringify({
        info: {
          repo: r.repo, commit: r.revision, license: null,
          hf_url: r.upstream || `https://huggingface.co/${r.repo}`,
          files: r.files.map((f) => ({ path: f.path, size: f.size, sha256: r.sha256s.find((s) => s.path === f.path)?.sha256 || null, git_blob: f.git_blob })),
          webseeds: [],
        },
        magnet, btmh: r.btmh,
        provenance: { pubkey: r.pubkey, event_id: r.id },
      }));
    }
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, lines.join('\n') + '\n');
    console.log(`imported ${byRepo.size} ecosystem listings -> ${out}`);
  },

  async pull() {
    const repo = arg('repo') || arg('d');
    if (!repo) { console.error('usage: fai pull --repo <owner/name>'); process.exit(2); }
    await pull(repo, { outDir: arg('out', null), manifestPath, maxFiles: arg('max-files', null) ? Number(arg('max-files')) : null });
  },

  async nsite() {
    const dir = arg('dir', process.cwd());
    const servers = (arg('servers', 'https://blossom.primal.net,https://cdn.nostrcheck.me,https://blossom.band')).split(',').map(s => s.trim()).filter(Boolean);
    const relays = (arg('relays', 'wss://nos.lol,wss://relay.snort.social,wss://relay.damus.io')).split(',').map(s => s.trim()).filter(Boolean);
    console.log(`nsite: publishing ${dir}`);
    const { npub, files } = await publishNsite({
      dir, servers, relays,
      meta: { title: arg('title'), description: arg('description'), source: arg('source') },
    });
    console.log(`npub: ${npub}`);
    console.log(`files: ${files.length}`);
    console.log(`gateway: https://${npub}.nsite.link/  (also <npub-hex> variants; see nsite.link)`);
  },

  async 'cross-seed'() {
    const dirs = process.argv.filter((a) => a.startsWith('--dir=')).map((a) => {
      const [dir, repo, revision, hf] = a.slice(6).split('::');
      if (!dir || !repo) { console.error('--dir=<path>::<repo>::<revision>[::hf]'); process.exit(2); }
      return { dir, repo, revision: revision || 'local', hf: hf === 'hf' };
    });
    await runCrossSeed({
      minSize: Number(arg('min-size', 1048576)),
      publish: flag('publish'),
      dirs,
      only: arg('only'),
      relays: arg('relays', null)?.split(',').filter(Boolean) || null,
      limit: arg('limit', null) ? Number(arg('limit')) : null,
      padConvention: arg('pad-convention', 'indexed'),
    });
  },

  async relay() {
    startRelay({ port: Number(arg('port', 7777)), dataPath: arg('data', join(faiDir(), 'relay.jsonl')) });
  },

  async web() {
    const { createServer } = await import('node:http');
    const root = dirname(fileURLToPath(import.meta.url)) + '/..';
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.md': 'text/plain' };
    createServer((req, res) => {
      const path = join(root, decodeURIComponent(req.url.split('?')[0]) === '/' ? 'index.html' : decodeURIComponent(req.url.split('?')[0]));
      try {
        const data = readFileSync(path);
        res.writeHead(200, { 'content-type': types[path.split('.').pop()] || 'application/octet-stream' });
        res.end(data);
      } catch { res.writeHead(404); res.end('not found'); }
    }).listen(Number(arg('port', 8080)), () => console.log(`fai web on :${arg('port', 8080)} serving ${root}`));
  },

  async snapshot() {
    const keys = loadOrCreateKeys();
    const { writeSnapshot } = await import('./seed.mjs');
    const out = arg('out', join(dirname(fileURLToPath(import.meta.url)), '..', 'catalog-snapshot.html'));
    writeSnapshot(loadManifest(manifestPath), out, keys);
    console.log(`snapshot: ${out}`);
  },

  async verify() {
    const repo = arg('repo');
    const rec = await resolve(repo, { manifestPath });
    if (!rec) { console.error('not found'); process.exit(1); }
    console.log(`source: ${rec.source}`);
    console.log(`model:  ${rec.info.name || rec.info.repo}`);
    if (rec.event) console.log(`signature: ${verifyEvent(rec.event) ? 'VALID' : 'INVALID'}`);
    const files = rec.info.files || [];
    console.log(`files: ${files.length}, sha256-verified: ${files.filter((f) => f.sha256).length}`);
  },

  async swarm() {
    const entries = loadManifest(manifestPath);
    const keys = loadOrCreateKeys();
    for (const entry of entries.slice(0, Number(arg('limit', 15)))) {
      const info = entry.info || entry;
      const ws = (entry.webseeds || info.webseeds || [])[0];
      if (!ws) { console.log(`${info.repo}: no webseed`); continue; }
      const p = await probeWebseed(ws);
      console.log(`${p.ok ? 'ALIVE ' : 'DEAD  '} ${info.repo} (${p.status}${p.bytes ? `, ${p.bytes} bytes` : ''})`);
      if (flag('publish')) {
        const st = buildStatus30402(info.repo, keys, p);
        await publishToRelay(arg('relay', DEFAULT_RELAYS[0]), st);
      }
    }
  },

  async help() {
    console.log(`fai — Sovereign Model Archive CLI

  init          generate signing keys (~/.fai/keys.json, mode 600)
  index         index top HF models -> manifest JSONL   (--limit N, --sort downloads|likes)
  import        import kind:2003 ecosystem listings     (--catalog path | --relays, --limit)
  seed          publish signed listings to relays       (--relays a,b,c, --probe, --snapshot path)
  pull          fetch a model via webseeds + sha256     (--repo owner/name, --out dir, --max-files N)
  cross-seed    torrent local HF/Ollama/LM Studio cache as PACKING_SPEC v1 hybrids
                (--min-size, --publish, --limit, --pad-convention indexed|bare)
  relay         run a minimal NIP-01 relay              (--port, --data)
  web           serve the site locally                  (--port)
  snapshot      static catalog HTML (JS-off fallback)   (--out)
  verify        resolve + verify a listing              (--repo)
  swarm         probe webseed availability              (--limit, --publish, --relay)

Relays default: ${DEFAULT_RELAYS.join(', ')}`);
  },
};

if (!cmd || !commands[cmd]) { await (commands.help || commands.init)(); process.exit(cmd ? 2 : 0); }
await commands[cmd]();