import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startRelay } from '../src/relay.mjs';
import { generateKeypair, signEvent, npubFromHex } from '../src/nostr.mjs';

// Integration: spin up the relay on an ephemeral port, publish an event, query it back.
test('relay: publish -> store -> REQ returns event with EOSE', async () => {
  const { seed, pub } = generateKeypair();
  const keys = { seed, pub, npub: npubFromHex(pub) };
  const relay = startRelay({ port: 0, dataPath: null, log: () => {}, autoListen: false });
  await new Promise((r) => relay.server.listen(0, r));
  const port = relay.server.address().port;

  const ev = signEvent({
    kind: 30401, created_at: Math.floor(Date.now() / 1000),
    tags: [['d', 'test-model'], ['t', 'model'], ['p', pub]],
    content: JSON.stringify({ name: 'test-model', files: [] }),
  }, seed);

  // publish via client
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.onopen = () => ws.send(JSON.stringify(['EVENT', ev]));
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      ws.close();
      if (msg[0] === 'OK') resolve(msg); else reject(new Error('not OK: ' + JSON.stringify(msg)));
    };
    ws.onerror = reject;
    setTimeout(() => reject(new Error('timeout')), 5000);
  }).then((ok) => assert.equal(ok[2], true, 'relay accepted event'));

  // query back
  const events = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const got = [];
    ws.onopen = () => ws.send(JSON.stringify(['REQ', 'q1', { kinds: [30401], '#d': ['test-model'] }]));
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg[0] === 'EVENT') got.push(msg[2]);
      if (msg[0] === 'EOSE') { ws.close(); resolve(got); }
    };
    ws.onerror = reject;
    setTimeout(() => { ws.close(); resolve(got); }, 5000);
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].id, ev.id);

  // invalid signature rejected
  const bad = signEvent({ kind: 30401, created_at: 1700000000, tags: [['d', 'bad']], content: 'x' }, seed);
  bad.sig = 'f'.repeat(128);
  const rej = await new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.onopen = () => ws.send(JSON.stringify(['EVENT', bad]));
    ws.onmessage = (m) => { const msg = JSON.parse(m.data); ws.close(); resolve(msg); };
    setTimeout(() => { ws.close(); resolve(null); }, 5000);
  });
  assert.equal(rej[2], false, 'relay rejected bad signature');

  relay.close();
});