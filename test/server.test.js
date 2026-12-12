'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { createServer, networkInterfaceUrls, radminAddresses } = require('../server');

function makeClient(url, options = {}) {
  const socket = new WebSocket(url, options);
  const messages = [];
  const waiters = [];

  socket.on('message', buffer => {
    let message;
    try { message = JSON.parse(buffer.toString('utf8')); } catch (_) { return; }
    const index = waiters.findIndex(waiter => waiter.predicate(message));
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
      clearTimeout(waiter.timeout);
      waiter.resolve(message);
    } else {
      messages.push(message);
    }
  });

  return {
    socket,
    waitFor(type, timeoutMs = 3000) {
      const predicate = typeof type === 'function' ? type : message => message.type === type;
      const queuedIndex = messages.findIndex(predicate);
      if (queuedIndex >= 0) return Promise.resolve(messages.splice(queuedIndex, 1)[0]);
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          timeout: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error(`Timed out waiting for ${typeof type === 'string' ? type : 'message'}`));
          }, timeoutMs)
        };
        waiters.push(waiter);
      });
    },
    send(message) { socket.send(JSON.stringify(message)); }
  };
}

async function startTestServer(t) {
  const app = createServer({ port: 0, host: '127.0.0.1' });
  const address = await app.listen();
  t.after(async () => { await app.close(); });
  return {
    app,
    httpUrl: `http://127.0.0.1:${address.port}`,
    wsUrl: `ws://127.0.0.1:${address.port}/ws`
  };
}

test('detects Radmin VPN IPv4 addresses and excludes loopback and IPv6', () => {
  const interfaces = {
    'Radmin VPN': [{ address: '26.10.20.30', family: 'IPv4', internal: false }],
    'Ethernet 2': [{ address: '192.168.1.40', family: 4, internal: false }],
    'Loopback Pseudo-Interface 1': [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    'Radmin VPN IPv6': [{ address: 'fe80::1', family: 'IPv6', internal: false }]
  };

  assert.deepEqual(networkInterfaceUrls(3000, interfaces), [
    { name: 'Ethernet 2', address: '192.168.1.40', url: 'http://192.168.1.40:3000' },
    { name: 'Radmin VPN', address: '26.10.20.30', url: 'http://26.10.20.30:3000' }
  ]);
  assert.deepEqual(radminAddresses(3000, interfaces), ['http://26.10.20.30:3000']);
});

test('serves the game and reports the selected local port', async t => {
  const { httpUrl } = await startTestServer(t);
  const page = await fetch(httpUrl);
  assert.equal(page.status, 200);
  const pageHtml = await page.text();
  assert.match(pageHtml, /SlashMate/);
  assert.match(pageHtml, /network-client\.js\?v=6/);

  const client = await fetch(`${httpUrl}/js/network-client.js?v=6`);
  assert.equal(client.status, 200);
  assert.equal(client.headers.get('cache-control'), 'no-store');

  const infoResponse = await fetch(`${httpUrl}/api/info`);
  assert.equal(infoResponse.status, 200);
  const info = await infoResponse.json();
  assert.equal(info.port, Number(new URL(httpUrl).port));
  assert.equal(info.localUrl, httpUrl);
  assert.ok(Array.isArray(info.radminUrls));
  assert.ok(info.radminUrls.every(url => info.lanUrls.includes(url)));

  const health = await fetch(`${httpUrl}/healthz`, { headers: { Origin: 'http://127.0.0.1:4173' } });
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('access-control-allow-origin'), '*');

  const traversal = await fetch(`${httpUrl}/%2e%2e/server.js`);
  assert.notEqual(traversal.status, 200);
});

test('accepts loopback-origin clients that use the public matchmaking server from the EXE', async t => {
  const { wsUrl } = await startTestServer(t);
  const client = makeClient(wsUrl, { origin: 'http://127.0.0.1:4173' });
  t.after(() => { try { client.socket.terminate(); } catch (_) {} });

  await new Promise((resolve, reject) => {
    client.socket.once('open', resolve);
    client.socket.once('error', reject);
  });
  assert.equal((await client.waitFor('connected')).protocol, 1);
});

test('quick match pairs online players by mode and lets a player cancel the queue', async t => {
  const { httpUrl, wsUrl } = await startTestServer(t);
  const localAppOrigin = { origin: 'http://127.0.0.1:4173' };
  const first = makeClient(wsUrl, localAppOrigin);
  const otherMode = makeClient(wsUrl, localAppOrigin);
  const second = makeClient(wsUrl, localAppOrigin);
  const peers = [first, otherMode, second];
  t.after(() => {
    for (const peer of peers) {
      try { peer.socket.terminate(); } catch (_) {}
    }
  });

  await Promise.all(peers.map(peer => new Promise((resolve, reject) => {
    peer.socket.once('open', resolve);
    peer.socket.once('error', reject);
  })));
  await Promise.all(peers.map(peer => peer.waitFor('connected')));
  const deck = ['pawn', 'knight', 'bishop'];

  first.send({ type: 'quickMatch', name: 'First', deck, masters: [], mode: 'blitz' });
  const firstWaiting = await first.waitFor('matchWaiting');
  assert.equal(firstWaiting.mode, 'blitz');
  assert.equal(firstWaiting.playersWaiting, 1);

  otherMode.send({ type: 'quickMatch', name: 'Other mode', deck, masters: [], mode: 'standard' });
  await otherMode.waitFor('matchWaiting');
  otherMode.send({ type: 'cancelMatch' });
  assert.equal((await otherMode.waitFor('matchCancelled')).message, 'Поиск отменён.');

  const firstFoundPromise = first.waitFor('matchFound');
  const secondFoundPromise = second.waitFor('matchFound');
  const firstStartPromise = first.waitFor('gameStart');
  const secondStartPromise = second.waitFor('gameStart');
  second.send({ type: 'quickMatch', name: 'Second', deck, masters: [], mode: 'blitz' });
  const [firstFound, secondFound, firstStart, secondStart] = await Promise.all([
    firstFoundPromise, secondFoundPromise, firstStartPromise, secondStartPromise
  ]);

  assert.equal(firstFound.side, 'white');
  assert.equal(secondFound.side, 'black');
  assert.equal(firstFound.code, secondFound.code);
  assert.equal(firstStart.side, 'white');
  assert.equal(secondStart.side, 'black');
  assert.equal(firstStart.mode, 'blitz');
  assert.equal(firstStart.players.white.name, 'First');
  assert.equal(firstStart.players.black.name, 'Second');
  const health = await (await fetch(`${httpUrl}/healthz`)).json();
  assert.equal(health.waitingPlayers, 0);
});

test('creates a two-player room and relays validated moves and host snapshots', async t => {
  const { app, wsUrl } = await startTestServer(t);
  const white = makeClient(wsUrl);
  const black = makeClient(wsUrl);
  t.after(() => {
    for (const socket of [white.socket, black.socket]) {
      try { socket.terminate(); } catch (_) {}
    }
  });

  await Promise.all([
    new Promise((resolve, reject) => { white.socket.once('open', resolve); white.socket.once('error', reject); }),
    new Promise((resolve, reject) => { black.socket.once('open', resolve); black.socket.once('error', reject); })
  ]);
  await Promise.all([white.waitFor('connected'), black.waitFor('connected')]);

  const deck = ['pawn', 'knight', 'bishop', 'rook'];
  white.send({ type: 'createRoom', name: 'Белый', deck, masters: [], mode: 'blitz' });
  const created = await white.waitFor('roomCreated');
  assert.match(created.code, /^[A-HJ-NP-Z2-9]{5}$/);
  assert.equal(app.rooms.size, 1);

  black.send({ type: 'joinRoom', code: created.code.toLowerCase(), name: 'Чёрный', deck, masters: [] });
  const [joined, whiteStart, blackStart] = await Promise.all([
    black.waitFor('roomJoined'),
    white.waitFor('gameStart'),
    black.waitFor('gameStart')
  ]);
  assert.equal(joined.side, 'black');
  assert.equal(whiteStart.side, 'white');
  assert.equal(blackStart.side, 'black');
  assert.equal(whiteStart.mode, 'blitz');
  assert.deepEqual(whiteStart.hands, blackStart.hands);
  assert.equal(whiteStart.players.white.name, 'Белый');
  assert.equal(whiteStart.players.black.name, 'Чёрный');

  black.send({
    type: 'placeRequest',
    action: { actionId: 'black-1', side: 'black', type: 'pawn', cardIndex: 0, c: 4, r: 2 }
  });
  const request = await white.waitFor('placeRequest');
  assert.equal(request.senderSide, 'black');
  assert.equal(request.action.actionId, 'black-1');

  white.send({
    type: 'placeCommit',
    action: { ...request.action, nextCard: 'rook' }
  });
  const [whiteCommit, blackCommit] = await Promise.all([
    white.waitFor('placeCommitted'),
    black.waitFor('placeCommitted')
  ]);
  assert.equal(whiteCommit.action.actionId, 'black-1');
  assert.equal(blackCommit.action.nextCard, 'rook');

  white.send({ type: 'snapshot', state: { mana: 2, units: [], winner: null } });
  const snapshot = await black.waitFor('snapshot');
  assert.deepEqual(snapshot.state, { mana: 2, units: [], winner: null });

  white.send({ type: 'leaveRoom' });
  const opponentLeft = await black.waitFor('opponentLeft');
  assert.match(opponentLeft.message, /покинул игру/);
});
