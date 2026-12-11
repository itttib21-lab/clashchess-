'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const clientSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'network-client.js'), 'utf8');

function loadClient() {
  let timerSequence = 0;
  const timers = new Map();
  const eventTarget = { addEventListener() {} };
  const overlay = {
    hidden: true,
    classList: { add() {}, remove() {}, contains() { return false; } },
    setAttribute() {},
    addEventListener() {},
    querySelector() { return eventTarget; }
  };
  const content = {};
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static last = null;

    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;
      this.listeners = new Map();
      this.closeCalled = false;
      FakeWebSocket.last = this;
    }

    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(listener);
    }

    dispatch(type, event = {}) {
      for (const listener of this.listeners.get(type) || []) listener(event);
    }

    close() {
      this.closeCalled = true;
      this.readyState = FakeWebSocket.CLOSED;
      this.dispatch('close', { code: 1000, reason: '' });
    }
  }

  const window = {
    location: { protocol: 'http:', host: 'host.example:3000' },
    setTimeout(callback, delay) {
      const id = ++timerSequence;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); }
  };
  const document = {
    getElementById(id) { return id === 'net-dialog' ? overlay : content; },
    addEventListener() {}
  };
  vm.runInNewContext(clientSource, { window, document, WebSocket: FakeWebSocket, URL, console });
  return { network: window.SlashMateNet, WebSocket: FakeWebSocket, timers };
}

test('initial WebSocket failure is reported once and is not mislabeled as a lost connection', async () => {
  const { network, WebSocket } = loadClient();
  let closeEvents = 0;
  network.on('connectionClosed', () => { closeEvents += 1; });

  const pending = network.connect();
  const socket = WebSocket.last;
  assert.equal(socket.url, 'ws://host.example:3000/ws');
  socket.dispatch('error');
  socket.readyState = WebSocket.CLOSED;
  socket.dispatch('close', { code: 1006, reason: '' });

  await assert.rejects(pending, /Не удалось подключиться к серверу ws:\/\/host\.example:3000\/ws/);
  assert.equal(closeEvents, 0);
});

test('connects to the configured public matchmaking server over secure WebSocket', async () => {
  const { network, WebSocket } = loadClient();
  const pending = network.connect('https://clashchess-q5i2.onrender.com');
  const socket = WebSocket.last;
  assert.equal(socket.url, 'wss://clashchess-q5i2.onrender.com/ws');
  socket.readyState = WebSocket.OPEN;
  socket.dispatch('open');
  await pending;
  assert.equal(network.connected, true);
});

test('switches from the local room server to the public matchmaking server without a false disconnect', async () => {
  const { network, WebSocket } = loadClient();
  let unexpectedDisconnects = 0;
  network.on('connectionClosed', () => { unexpectedDisconnects += 1; });

  const localPending = network.connect();
  const localSocket = WebSocket.last;
  localSocket.readyState = WebSocket.OPEN;
  localSocket.dispatch('open');
  await localPending;

  const publicPending = network.connect('https://clashchess-q5i2.onrender.com');
  const publicSocket = WebSocket.last;
  assert.equal(localSocket.closeCalled, true);
  assert.equal(publicSocket.url, 'wss://clashchess-q5i2.onrender.com/ws');
  publicSocket.readyState = WebSocket.OPEN;
  publicSocket.dispatch('open');
  await publicPending;
  assert.equal(unexpectedDisconnects, 0);
});

test('a connection attempt times out with an actionable address and server hint', async () => {
  const { network, WebSocket, timers } = loadClient();
  let closeEvents = 0;
  network.on('connectionClosed', () => { closeEvents += 1; });

  const pending = network.connect();
  const socket = WebSocket.last;
  const [timer] = timers.values();
  assert.equal(timer.delay, 12000);
  timer.callback();

  await assert.rejects(pending, /Сервер не ответил за 12 секунд/);
  assert.equal(socket.closeCalled, true);
  assert.equal(closeEvents, 0);
});

test('a socket that connected emits its close code when the server disconnects it', async () => {
  const { network, WebSocket } = loadClient();
  let closed = null;
  network.on('connectionClosed', message => { closed = message; });

  const pending = network.connect();
  const socket = WebSocket.last;
  socket.readyState = WebSocket.OPEN;
  socket.dispatch('open');
  await pending;
  socket.readyState = WebSocket.CLOSED;
  socket.dispatch('close', { code: 1011, reason: 'server error' });

  assert.deepEqual(JSON.parse(JSON.stringify(closed)), {
    address: 'ws://host.example:3000/ws',
    code: 1011,
    reason: 'server error'
  });
});
