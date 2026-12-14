// Minimal NIP-01 relay. Zero deps: hand-rolled RFC6455 server over node:http.
// Supports: EVENT (sig-verified, addressable replace), REQ (kinds/#d/#p/since/limit),
// OK/EOSE/EVENT, ping/pong, JSONL persistence.
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { verifyEvent } from './nostr.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function startRelay({ port = 7777, dataPath = null, log = console.log, autoListen = true } = {}) {
  const store = new Map();      // id -> event
  const replaceable = new Map(); // `${pubkey}:${kind}:${d}` -> id
  const clients = new Set();
  if (dataPath) {
    mkdirSync(dirname(dataPath), { recursive: true });
    if (existsSync(dataPath)) {
      for (const line of readFileSync(dataPath, 'utf8').split('\n').filter(Boolean)) {
        try { const ev = JSON.parse(line); if (verifyEvent(ev)) store.set(ev.id, ev); } catch {}
      }
      log(`loaded ${store.size} events from ${dataPath}`);
    }
  }

  const server = createServer((req, res) => {
    if (req.url === '/healthz') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true, events: store.size, clients: clients.size })); }
    res.writeHead(426, { 'content-type': 'text/plain' });
    res.end('websocket only');
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.setNoDelay(true);
    clients.add(socket);
    let frag = null; // fragmentation buffer

    socket.on('data', (buf) => {
      try {
        const frames = parseFrames(buf, frag);
        frag = frames.remainder;
        for (const frame of frames.frames) {
          if (frame.opcode === 9) { socket.write(encodeFrame(frame.payload, 10)); continue; } // ping -> pong
          if (frame.opcode === 8) { socket.end(); clients.delete(socket); return; }           // close
          if (frame.opcode === 1) {
            let msg;
            try { msg = JSON.parse(frame.payload.toString('utf8')); } catch { continue; }
            handleMessage(msg, socket);
          }
        }
      } catch { socket.destroy(); }
    });
    socket.on('error', () => clients.delete(socket));
    socket.on('close', () => clients.delete(socket));

    function handleMessage(msg, from) {
      if (!Array.isArray(msg)) return;
      if (msg[0] === 'EVENT') {
        const ev = msg[1];
        if (!ev || !verifyEvent(ev)) return from.write(encodeFrame(JSON.stringify(['OK', ev?.id || '', false, 'invalid: signature or structure']), 1));
        if (ev.kind >= 30000 && ev.kind < 40000) {
          const d = (ev.tags || []).find((t) => t[0] === 'd')?.[1] || '';
          const rk = `${ev.pubkey}:${ev.kind}:${d}`;
          const old = replaceable.get(rk);
          if (old && old !== ev.id) store.delete(old);
          replaceable.set(rk, ev.id);
        }
        store.set(ev.id, ev);
        if (dataPath) { try { appendFileSync(dataPath, JSON.stringify(ev) + '\n'); } catch {} }
        from.write(encodeFrame(JSON.stringify(['OK', ev.id, true, '']), 1));
        for (const c of clients) if (c !== from && c.writable) c.write(encodeFrame(JSON.stringify(['EVENT', ev]), 1));
        log(`EVENT ${ev.kind} ${ev.id.slice(0, 12)} stored (${store.size})`);
      } else if (msg[0] === 'REQ') {
        const sub = msg[1];
        const filters = msg.slice(2);
        for (const ev of query(store, filters)) from.write(encodeFrame(JSON.stringify(['EVENT', sub, ev]), 1));
        from.write(encodeFrame(JSON.stringify(['EOSE', sub]), 1));
      }
    }
  });

  if (autoListen !== false) server.listen(port, () => log(`fai relay listening on :${port}${dataPath ? ` (data: ${dataPath})` : ''}`));
  return { server, store, close: () => { for (const c of clients) c.destroy(); server.close(); } };
}

function query(store, filters) {
  const out = [];
  const all = [...store.values()];
  for (const f of filters || []) {
    let hits = all;
    if (f.kinds) hits = hits.filter((e) => f.kinds.includes(e.kind));
    if (f['#d']) hits = hits.filter((e) => (e.tags || []).some((t) => t[0] === 'd' && f['#d'].includes(t[1])));
    if (f['#p']) hits = hits.filter((e) => (e.tags || []).some((t) => t[0] === 'p' && f['#p'].includes(t[1])));
    if (f.since) hits = hits.filter((e) => e.created_at >= f.since);
    if (f.limit) hits = hits.slice(-f.limit);
    for (const e of hits) if (!out.includes(e)) out.push(e);
  }
  return out;
}

// --- RFC6455 frame codec (client frames are masked; server frames unmasked) ---
function parseFrames(buf, remainder) {
  let offset = 0;
  const frames = [];
  let carry = remainder ? Buffer.concat([remainder.buf, buf]) : buf;
  // parse as many complete frames as possible
  while (true) {
    if (carry.length < 2) break;
    const b0 = carry[0], b1 = carry[1];
    const opcode = b0 & 0x0f;
    const fin = (b0 & 0x80) !== 0;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let headerLen = 2;
    if (len === 126) { if (carry.length < 4) break; len = carry.readUInt16BE(2); headerLen = 4; }
    else if (len === 127) { if (carry.length < 10) break; len = Number(carry.readBigUInt64BE(2)); headerLen = 10; }
    let mask = null;
    if (masked) { if (carry.length < headerLen + 4) break; mask = carry.subarray(headerLen, headerLen + 4); headerLen += 4; }
    if (carry.length < headerLen + len) break;
    let payload = Buffer.from(carry.subarray(headerLen, headerLen + len));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    frames.push({ opcode, payload, fin });
    carry = carry.subarray(headerLen + len);
  }
  return { frames, remainder: carry.length ? { buf: carry } : null };
}

function encodeFrame(payload, opcode = 1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const len = data.length;
  let header;
  if (len < 126) { header = Buffer.alloc(2); header[1] = len; }
  else if (len < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, data]);
}

if (process.argv[1] && process.argv[1].endsWith('relay.mjs')) {
  const args = process.argv.slice(2);
  const port = Number(args.find((a) => a.startsWith('--port='))?.split('=')[1] || process.env.FAI_RELAY_PORT || 7777);
  const data = args.find((a) => a.startsWith('--data='))?.split('=')[1] || null;
  startRelay({ port, dataPath: data });
}