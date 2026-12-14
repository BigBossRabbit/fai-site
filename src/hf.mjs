// Hugging Face API client. Metadata-only: no weight downloads.
const HF = 'https://huggingface.co';

async function jget(url, { timeoutMs = 20000 } = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'fai-archive/0.2 (nostr-indexed)' } });
  if (!res.ok) throw new Error(`HF ${res.status} ${url}`);
  return res.json();
}

// Top models by downloads (or likes/trending). Returns [{id, downloads, likes}].
export async function topModels({ limit = 25, sort = 'downloads' } = {}) {
  const list = await jget(`${HF}/api/models?sort=${sort}&direction=-1&limit=${limit}`);
  return list.map((m) => ({ id: m.id ?? m.modelId, downloads: m.downloads, likes: m.likes }));
}

// Full repo metadata incl. per-file hashes. Recursive tree endpoint gives real sizes +
// LFS sha256 (lfs.oid) + Xet sha256 (xetHash) for free — zero disk.
export async function repoInfo(repoId) {
  const safe = repoId.split('/').map(encodeURIComponent).join('/');
  const info = await jget(`${HF}/api/models/${safe}`);
  const commit = info.sha;
  const license = (info.cardData && info.cardData.license) || (info.tags || []).find((t) => t.startsWith('license:'))?.slice(8) || null;
  let tree = [];
  try {
    tree = await jget(`${HF}/api/models/${safe}/tree/main?recursive=true`, { timeoutMs: 30000 });
  } catch { /* tree unavailable; fall back to siblings (no sizes/hashes) */ }
  const files = tree.length
    ? tree.filter((e) => e.type === 'file').map((e) => ({
        path: e.path,
        size: e.size ?? e.lfs?.size ?? 0,
        git_blob: e.oid || null,                      // 40-hex git object id
        sha256: e.lfs?.oid || e.xetHash || null,      // 64-hex sha256 of raw content
        lfs: Boolean(e.lfs),
      }))
    : (info.siblings || []).map((s) => ({ path: s.rfilename, size: 0, git_blob: null, sha256: null, lfs: false }));
  return {
    repo: repoId,
    commit,
    license,
    downloads: info.downloads,
    likes: info.likes,
    tags: info.tags || [],
    files,
    webseeds: files.filter((f) => f.size > 0).map((f) => `${HF}/${repoId}/resolve/${commit}/${encodeURI(f.path)}`),
  };
}

// Probe a webseed URL: does the file exist right now? (availability telemetry)
export async function probeWebseed(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(10000), redirect: 'follow' });
    return { ok: res.ok, status: res.status, bytes: Number(res.headers.get('content-length')) || null };
  } catch (e) {
    return { ok: false, status: 0, error: String(e.message || e) };
  }
}