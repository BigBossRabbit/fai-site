# FAI.okinent.org — leaf site

Single-file LEAF-brand site for the FAI sovereign model archive.
No build step, no dependencies, no server: it reads the catalog live from
public Nostr relays over WebSocket and renders it client-side.

## Contents

- `index.html` — the entire site (inline CSS, inline JS, inline logo + Bitcoin QR)
- `CNAME` — `fai.okinent.org`
- `.nojekyll` — disables Jekyll processing on GitHub Pages

## Deploy (GitHub Pages)

This is the standard okinent.org leaf pattern (same as `easysats-site` → bitcoin.okinent.org,
`gto-leaf` → gto.okinent.org). **Requires credentials the deployer must have:**

1. Create a GitHub repo, e.g. `BigBossRabbit/fai-site`, and push these files:
   ```bash
   git init && git add -A && git commit -m "FAI leaf"
   git remote add origin git@github.com:BigBossRabbit/fai-site.git
   git push -u origin main
   ```
2. Repo **Settings → Pages** → Source: `main` branch, `/ (root)`.
3. **DNS** for the `okinent.org` zone: add a CNAME record
   ```
   fai  CNAME  BigBossRabbit.github.io
   ```
   (apex records for the other leaves already exist in the same zone; follow the
   exact pattern the estate uses — CNAME to `<owner>.github.io`).
4. GitHub Pages issues the TLS certificate automatically once DNS resolves
   (usually minutes to an hour). Then `https://fai.okinent.org` serves this file.

## Notes

- The site connects to `wss://relay.damus.io`, `wss://nos.lol`, `wss://relay.snort.social`.
  Per-relay failover means one dead relay (damus currently returns HTTP 503) does not
  break the catalog.
- The catalog is signed Nostr events (kind 30401); relays enforce signatures. The page
  renders event data with `textContent` only — no `innerHTML` on untrusted content.
- Donations go to `bc1qwm6xmk9906ld5z5rtr3exrz58tgtt5g0ypdfcn`.