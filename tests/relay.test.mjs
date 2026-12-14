// Relay client tests: node --test tests/
import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  RelayClient, memoryStore, makeRoomCode, makeSecret, makePairingLink, parsePairingLink, relayWsUrl, PING,
} from '../src/relay/client.js';

const ROOM = 'testroom42';
const SECRET = 'S3cretS3cretS3cret';
const flush = () => new Promise((r) => setImmediate(r));

function fakeWsClass() {
  class FakeWS {
    static all = [];
    static get last() { return FakeWS.all[FakeWS.all.length - 1]; }
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; FakeWS.all.push(this); }
    send(s) { if (this.readyState !== 1) throw new Error('not open'); this.sent.push(s); }
    close(code, reason) {
      if (this.readyState >= 2) return;
      this.readyState = 3; this.closedWith = { code, reason };
      this.onclose?.({ code, reason });
    }
    // --- test-side controls ---
    open() { this.readyState = 1; this.onopen?.({}); }
    recv(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); }
    serverClose(code = 1006, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
    get msgs() { return this.sent.filter((s) => s !== PING).map((s) => JSON.parse(s)); }
    get pings() { return this.sent.filter((s) => s === PING).length; }
  }
  return FakeWS;
}

function setup(opts = {}) {
  const WS = fakeWsClass();
  const win = new EventTarget();
  const doc = new EventTarget();
  doc.visibilityState = 'visible';
  const store = opts.store || memoryStore();
  const client = new RelayClient({ baseUrl: 'https://relay.example', store, WebSocket: WS, win, doc, ...opts.client });
  const events = [];
  for (const t of ['status', 'job', 'ack', 'error', 'outbox']) client.addEventListener(t, (e) => events.push({ type: t, ...e.detail }));
  return { WS, win, doc, store, client, events };
}

async function joinOnline(ctx, role, welcome = {}) {
  const p = ctx.client.join({ room: ROOM, secret: SECRET, role });
  await flush();
  const ws = ctx.WS.last;
  ws.open();
  ws.recv({ type: 'welcome', role, peers: { printer: role === 'printer', sender: role === 'sender' ? 1 : 0 }, pending: [], ...welcome });
  const r = await p;
  return { ws, r };
}

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval'] }));
afterEach(() => mock.timers.reset());

// ---------------------------------------------------------------------------

test('room codes, secrets and pairing links round-trip', () => {
  const room = makeRoomCode();
  const secret = makeSecret();
  assert.match(room, /^[a-z2-9]{10}$/);
  assert.match(secret, /^[A-Za-z0-9]{20}$/);
  assert.notEqual(makeRoomCode(), makeRoomCode());

  const link = makePairingLink({ room, secret, baseUrl: 'https://periprint.example/' });
  assert.equal(link, `https://periprint.example/#relay=${room}.${secret}`);
  assert.deepEqual(parsePairingLink(link), { room, secret, role: 'sender' });

  const plink = makePairingLink({ room, secret, role: 'printer', baseUrl: 'https://x.dev/app/index.html#old' });
  assert.equal(plink, `https://x.dev/app/index.html#relay=${room}.${secret}&role=printer`);
  assert.deepEqual(parsePairingLink(plink), { room, secret, role: 'printer' });

  assert.deepEqual(parsePairingLink(`#relay=${room}.${secret}`), { room, secret, role: 'sender' });
  assert.deepEqual(parsePairingLink(`${room}.${secret}`), { room, secret, role: 'sender' });
  assert.equal(parsePairingLink('https://x.dev/#foo=bar'), null);
  assert.equal(parsePairingLink('#relay=short.secretsecret'), null);
  assert.equal(parsePairingLink('#relay=nodotatall'), null);
  assert.equal(parsePairingLink(null), null);
  assert.throws(() => makePairingLink({ room: 'x', secret }));
});

test('relayWsUrl derives ws/wss from the page origin', () => {
  assert.equal(relayWsUrl('https://a.b', ROOM, 'sender'), `wss://a.b/relay/${ROOM}?role=sender`);
  assert.equal(relayWsUrl('http://localhost:8787/', ROOM, 'printer'), `ws://localhost:8787/relay/${ROOM}?role=printer`);
  assert.equal(relayWsUrl('wss://a.b', ROOM, 'sender'), `wss://a.b/relay/${ROOM}?role=sender`);
});

test('sender: hello, join resolves on welcome, job is sent and leaves outbox on queued', async () => {
  const ctx = setup();
  const { ws, r } = await joinOnline(ctx, 'sender');
  assert.equal(r.online, true);
  const hello = ws.msgs[0];
  assert.equal(hello.type, 'hello');
  assert.equal(hello.role, 'sender');
  assert.equal(hello.secret, SECRET);
  assert.ok(hello.clientId);
  assert.equal(ctx.client.state, 'online');

  const id = await ctx.client.send({ kind: 'text', text: 'Queen of hearts' });
  const job = ws.msgs.find((m) => m.type === 'job');
  assert.equal(job.id, id);
  assert.deepEqual(job.content, { kind: 'text', text: 'Queen of hearts' });
  assert.equal(ctx.client.outbox.length, 1);

  ws.recv({ type: 'queued', id, status: 'queued' });
  assert.equal(ctx.client.outbox.length, 0);
  ws.recv({ type: 'ack', id, status: 'printed', at: 123 });
  const acks = ctx.events.filter((e) => e.type === 'ack' && e.id === id).map((e) => e.status);
  assert.deepEqual(acks, ['pending', 'queued', 'printed']);
});

test('sender: job typed while offline survives a reload and is flushed on reconnect', async () => {
  const store = memoryStore();
  const a = setup({ store });
  const p = a.client.join({ room: ROOM, secret: SECRET, role: 'sender' });
  await flush();
  a.WS.last.serverClose(1006); // network down: the socket never opened
  const id = await a.client.send({ kind: 'text', text: 'offline prediction' });
  assert.equal(a.client.state, 'offline');
  mock.timers.tick(8000); // join timeout -> resolves offline (and a reconnect attempt happened)
  assert.deepEqual(await p, { online: false, peers: a.client.peers });
  assert.equal(a.WS.all.length >= 2, true, 'reconnect attempted with backoff');
  a.client.leave(); // "page reload"

  const b = setup({ store });
  const { ws } = await joinOnline(b, 'sender');
  const job = ws.msgs.find((m) => m.type === 'job');
  assert.ok(job, 'outbox flushed after welcome');
  assert.equal(job.id, id);
  assert.equal(job.content.text, 'offline prediction');
  // Server already had it (idempotent re-send) -> it says so in welcome.pending next time; here: queued.
  ws.recv({ type: 'queued', id });
  assert.equal(b.client.outbox.length, 0);
  assert.deepEqual(store.get(`periprint.relay.v1.${ROOM}.sender.outbox`), []);
});

test('sender: welcome.pending / welcome.done settle the outbox (ack lost while offline)', async () => {
  const store = memoryStore();
  store.set(`periprint.relay.v1.${ROOM}.sender.outbox`, [
    { id: 'a1', content: { kind: 'text', text: 'x' }, sentAt: 1 },
    { id: 'b2', content: { kind: 'text', text: 'y' }, sentAt: 2 },
    { id: 'c3', content: { kind: 'text', text: 'z' }, sentAt: 3 },
  ]);
  const ctx = setup({ store });
  const { ws } = await joinOnline(ctx, 'sender', {
    pending: [{ id: 'a1', status: 'received' }],
    done: [{ id: 'b2', status: 'printed', at: 500 }],
  });
  const jobs = ws.msgs.filter((m) => m.type === 'job').map((m) => m.id);
  assert.deepEqual(jobs, ['c3'], 'only the job the server does not know is re-sent');
  assert.ok(ctx.events.some((e) => e.type === 'ack' && e.id === 'b2' && e.status === 'printed'));
  assert.equal(store.get(`periprint.relay.v1.${ROOM}.sender.lastSeen`), 500);
});

test('reconnects with backoff after a drop, and resends hello', async () => {
  const ctx = setup();
  const { ws } = await joinOnline(ctx, 'sender');
  ws.serverClose(1006);
  assert.equal(ctx.client.state, 'offline');
  assert.equal(ctx.WS.all.length, 1);
  mock.timers.tick(700); // first backoff is 500 ms ±25 %
  assert.equal(ctx.WS.all.length, 2);
  const ws2 = ctx.WS.last;
  ws2.open();
  assert.equal(ws2.msgs[0].type, 'hello');
  assert.equal(ctx.client.state, 'connecting');
  ws2.recv({ type: 'welcome', peers: { printer: true, sender: 1 }, pending: [] });
  assert.equal(ctx.client.state, 'online');
  assert.equal(ctx.client.peers.printer, true);
});

test('heartbeat: pings every 15 s; silence => socket declared dead and replaced', async () => {
  const ctx = setup();
  const { ws } = await joinOnline(ctx, 'printer');
  mock.timers.tick(15000);
  assert.equal(ws.pings, 1);
  ws.recv({ type: 'pong' }); // alive
  mock.timers.tick(30000);
  assert.equal(ctx.client.state, 'online', 'pong reset the dead-man timer');
  // Now the network silently dies: no more messages at all.
  mock.timers.tick(6000);
  assert.equal(ctx.client.state, 'offline');
  assert.equal(ws.closedWith.code, 4000);
  mock.timers.tick(1000);
  assert.equal(ctx.WS.all.length, 2, 'new socket after backoff');
});

test("'online' reconnects immediately; visible probes an open socket", async () => {
  const ctx = setup();
  const { ws } = await joinOnline(ctx, 'sender');
  ctx.doc.dispatchEvent(new Event('visibilitychange'));
  assert.equal(ws.pings, 1, 'probe ping');
  mock.timers.tick(4100); // no reply within probe timeout
  assert.equal(ctx.client.state, 'offline');
  assert.equal(ws.closedWith.code, 4000);

  mock.timers.tick(10); // backoff not yet elapsed...
  const before = ctx.WS.all.length;
  ctx.win.dispatchEvent(new Event('online'));
  assert.equal(ctx.WS.all.length, before + 1, 'online => connect right away');
});

test('printer: emits each job once, auto-acks received, re-sends last ack on re-delivery', async () => {
  const store = memoryStore();
  const ctx = setup({ store });
  const j1 = { id: 'job1', content: { kind: 'text', text: 'seven' }, sentAt: 1 };
  const { ws } = await joinOnline(ctx, 'printer', { pending: [j1] });
  ws.recv({ type: 'job', ...j1 }); // duplicate live delivery
  const jobs = ctx.events.filter((e) => e.type === 'job');
  assert.equal(jobs.length, 1);
  assert.deepEqual(jobs[0].content, j1.content);
  assert.deepEqual(ws.msgs.filter((m) => m.type === 'ack'), [{ type: 'ack', id: 'job1', status: 'received' }, { type: 'ack', id: 'job1', status: 'received' }]);

  await ctx.client.ack('job1', 'printed');
  assert.deepEqual(ws.msgs.at(-1), { type: 'ack', id: 'job1', status: 'printed' });

  // Ack lost on a dying socket: server re-delivers on reconnect -> no reprint, ack re-sent.
  ws.serverClose(1006);
  mock.timers.tick(700);
  const ws2 = ctx.WS.last;
  ws2.open();
  ws2.recv({ type: 'welcome', peers: {}, pending: [j1] });
  assert.equal(ctx.events.filter((e) => e.type === 'job').length, 1);
  assert.deepEqual(ws2.msgs.filter((m) => m.type === 'ack'), [{ type: 'ack', id: 'job1', status: 'printed' }]);
  ctx.client.leave();

  // After a reload the dedupe memory persists too.
  const ctx2 = setup({ store });
  const { ws: ws3 } = await joinOnline(ctx2, 'printer', { pending: [j1] });
  assert.equal(ctx2.events.filter((e) => e.type === 'job').length, 0);
  assert.deepEqual(ws3.msgs.filter((m) => m.type === 'ack'), [{ type: 'ack', id: 'job1', status: 'printed' }]);
});

test('printer: job only "received" before a reload is handed over again (flagged)', async () => {
  const store = memoryStore();
  const a = setup({ store });
  const j = { id: 'jobX', content: { kind: 'text', text: 'ace' } };
  await joinOnline(a, 'printer', { pending: [j] });
  a.client.leave();
  const b = setup({ store });
  await joinOnline(b, 'printer', { pending: [j] });
  const jobs = b.events.filter((e) => e.type === 'job');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].redelivered, true);
});

test('printer dedupe memory is capped (~200 ids)', async () => {
  const ctx = setup();
  const pending = Array.from({ length: 250 }, (_, i) => ({ id: `j${i}`, content: { kind: 'text', text: String(i) } }));
  await joinOnline(ctx, 'printer', { pending });
  const saved = ctx.store.get(`periprint.relay.v1.${ROOM}.printer.seen`);
  assert.equal(saved.length, 200);
  assert.equal(saved[0][0], 'j50');
});

test('bad secret: join rejects and the client stops reconnecting', async () => {
  const ctx = setup();
  const p = ctx.client.join({ room: ROOM, secret: SECRET, role: 'sender' });
  await flush();
  ctx.WS.last.open();
  ctx.WS.last.recv({ type: 'error', code: 'bad_secret' });
  ctx.WS.last.serverClose(4001, 'bad secret');
  await assert.rejects(p, (e) => e.code === 'bad_secret');
  mock.timers.tick(60000);
  assert.equal(ctx.WS.all.length, 1);
  assert.ok(ctx.events.some((e) => e.type === 'status' && e.error === 'bad_secret'));
});

test('leave() stops everything and keeps the outbox', async () => {
  const ctx = setup();
  const { ws } = await joinOnline(ctx, 'sender');
  ws.readyState = 3; // pretend dead so send() only queues
  await ctx.client.send({ kind: 'text', text: 'keep me' });
  ctx.client.leave();
  assert.equal(ctx.client.state, 'offline');
  mock.timers.tick(60000);
  assert.equal(ctx.WS.all.length, 1);
  assert.equal(ctx.store.get(`periprint.relay.v1.${ROOM}.sender.outbox`).length, 1);
});
