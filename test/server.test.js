'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocket } = require('ws');
const { createServer } = require('../server');

function makeClient(url) {
  const socket = new WebSocket(url);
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

test('serves the game and reports the selected local port', async t => {
  const { httpUrl } = await startTestServer(t);
  const page = await fetch(httpUrl);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /SlashMate/);

  const infoResponse = await fetch(`${httpUrl}/api/info`);
  assert.equal(infoResponse.status, 200);
  const info = await infoResponse.json();
  assert.equal(info.port, Number(new URL(httpUrl).port));
  assert.equal(info.localUrl, httpUrl);

  const traversal = await fetch(`${httpUrl}/%2e%2e/server.js`);
  assert.notEqual(traversal.status, 200);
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
