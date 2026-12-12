'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { WebSocketServer, WebSocket } = require('ws');
const sea = require('node:sea');
const IS_SEA = sea.isSea();

const PUBLIC_DIR = path.join(__dirname, 'public');
if (IS_SEA && process.env.SLASHMATE_DEBUG === '1') console.log('[SEA]', PUBLIC_DIR, sea.getAssetKeys());
const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PIECES = new Set([
  'peasant', 'pawn', 'soldier', 'knight', 'camel', 'bishop', 'rook', 'reserve',
  'queen', 'lady', 'stonegen', 'wizard', 'clone', 'archer', 'wall', 'jumper',
  'checker', 'freeze', 'jumppot', 'damka', 'angel', 'sergeant', 'mage', 'samurai',
  'buffalo', 'fire', 'cannon', 'tree', 'amazon', 'dknight'
]);
const MASTER_PIECES = new Set([
  'peasant', 'pawn', 'soldier', 'knight', 'camel', 'bishop', 'rook', 'reserve',
  'queen', 'lady', 'stonegen', 'wizard', 'clone', 'archer', 'wall', 'checker',
  'freeze', 'fire', 'cannon', 'tree', 'jumppot'
]);
const GAME_MODES = new Set(['standard', 'blitz', 'fog', 'duck']);

function send(peer, message) {
  if (!peer || peer.ws.readyState !== WebSocket.OPEN) return false;
  try {
    peer.ws.send(JSON.stringify(message));
    return true;
  } catch (_) {
    return false;
  }
}

function tellError(peer, message) {
  send(peer, { type: 'serverError', message });
}

function safeName(value) {
  const name = typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 20)
    : '';
  return name || 'Игрок';
}

function validDeck(value) {
  if (!Array.isArray(value)) return null;
  const deck = [...new Set(value.filter(piece => typeof piece === 'string' && PIECES.has(piece)))].slice(0, 6);
  return deck.length >= 3 ? deck : null;
}

function safeMasters(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(piece => typeof piece === 'string' && MASTER_PIECES.has(piece)))].slice(0, 30);
}

function makePlayer(message) {
  const deck = validDeck(message.deck);
  if (!deck) return { error: 'Колода должна содержать от 3 до 6 доступных фигур.' };
  return {
    name: safeName(message.name),
    deck,
    masters: safeMasters(message.masters)
  };
}

function makeRoomCode(rooms) {
  for (let attempts = 0; attempts < 100; attempts += 1) {
    const bytes = crypto.randomBytes(5);
    let code = '';
    for (let i = 0; i < 5; i += 1) code += ROOM_ALPHABET[bytes[i] % ROOM_ALPHABET.length];
    if (!rooms.has(code)) return code;
  }
  throw new Error('Не удалось создать код комнаты. Попробуйте ещё раз.');
}

function makeRandom(seed) {
  let state = seed >>> 0;
  return function random() {
    state += 0x6D2B79F5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function initialHand(deck, seed, sideSalt) {
  const random = makeRandom((seed ^ sideSalt) >>> 0);
  const shuffled = deck.slice();
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled.slice(0, 3);
}

function networkInterfaceUrls(port, interfaces = os.networkInterfaces()) {
  const addresses = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries || []) {
      if (!entry.internal && (entry.family === 'IPv4' || entry.family === 4)) {
        addresses.push({ name, address: entry.address, url: `http://${entry.address}:${port}` });
      }
    }
  }
  return addresses.sort((a, b) => a.name.localeCompare(b.name) || a.address.localeCompare(b.address));
}

function networkAddresses(port, interfaces = os.networkInterfaces()) {
  return [...new Set(networkInterfaceUrls(port, interfaces).map(entry => entry.url))].sort();
}

function radminAddresses(port, interfaces = os.networkInterfaces()) {
  return [...new Set(networkInterfaceUrls(port, interfaces)
    .filter(entry => /radmin/i.test(entry.name))
    .map(entry => entry.url))].sort();
}

function isLocalBrowserOrigin(originUrl) {
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
  const hostname = originUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  const octets = hostname.split('.').map(Number);
  if (octets.length !== 4 || octets.some(value => !Number.isInteger(value) || value < 0 || value > 255)) return false;
  const [first, second] = octets;
  return first === 10 || first === 127 || first === 26 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    (first === 169 && second === 254);
}

function isAllowedWebSocketOrigin(origin, requestHost) {
  let originUrl;
  try { originUrl = new URL(origin); } catch (_) { return false; }
  return originUrl.host.toLowerCase() === String(requestHost || '').toLowerCase() || isLocalBrowserOrigin(originUrl);
}

function contentType(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  return ({
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.txt': 'text/plain; charset=utf-8',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2'
  })[extension] || 'application/octet-stream';
}

function jsonResponse(response, statusCode, value, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(value));
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  });
  response.end(body);
}

function createServer(options = {}) {
  const host = options.host || '0.0.0.0';
  const requestedPort = Number.isInteger(options.port) ? options.port : 3000;
  const rooms = new Map();
  const clients = new Set();
  const matchQueue = [];
  const maxQueuedMoves = 8;
  const maxMatchQueue = 500;
  let httpServer;

  function removeFromMatchQueue(peer) {
    const entry = peer && peer.matchQueueEntry;
    if (!entry) return false;
    peer.matchQueueEntry = null;
    const index = matchQueue.indexOf(entry);
    if (index >= 0) matchQueue.splice(index, 1);
    return index >= 0;
  }

  function createRoomRecord(mode) {
    const code = makeRoomCode(rooms);
    const room = {
      code,
      mode,
      started: false,
      players: { white: null, black: null },
      moveQueue: [],
      pendingMove: null,
      lastSnapshotAt: 0
    };
    rooms.set(code, room);
    return room;
  }

  function attachPlayer(room, side, player, peer) {
    room.players[side] = { ...player, peer };
    peer.room = room;
    peer.side = side;
    peer.player = player;
  }

  function getRoomInfoPort() {
    const address = httpServer && httpServer.address();
    return address && typeof address === 'object' ? address.port : requestedPort;
  }

  function readPublicFile(filePath, callback) {
    if (!IS_SEA) return fs.readFile(filePath, callback);
    const relativePath = path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/');
    let data;
    try {
      data = sea.getAsset(`public/${relativePath}`);
    } catch (cause) {
      if (process.env.SLASHMATE_DEBUG === '1') console.error('[SEA asset]', relativePath, cause.message);
      const error = new Error('Bundled asset not found');
      error.code = 'ENOENT';
      callback(error);
      return;
    }
    callback(null, Buffer.isBuffer(data) ? data : Buffer.from(data));
  }

  function respondStatic(request, response) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' });
      response.end('Method not allowed');
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    } catch (_) {
      response.writeHead(400);
      response.end('Bad request');
      return;
    }

    if (pathname === '/api/info') {
      const port = getRoomInfoPort();
      jsonResponse(response, 200, {
        port,
        lanUrls: networkAddresses(port),
        radminUrls: radminAddresses(port),
        localUrl: `http://127.0.0.1:${port}`
      });
      return;
    }
    if (pathname === '/healthz') {
      jsonResponse(response, 200, { ok: true, rooms: rooms.size, waitingPlayers: matchQueue.length }, {
        'Access-Control-Allow-Origin': '*'
      });
      return;
    }

    const relativePath = pathname.replace(/^\/+/, '') || 'index.html';
    const filePath = path.resolve(PUBLIC_DIR, relativePath);
    const publicRoot = path.resolve(PUBLIC_DIR);
    if (filePath !== publicRoot && !filePath.startsWith(`${publicRoot}${path.sep}`)) {
      response.writeHead(403);
      response.end('Forbidden');
      return;
    }

    readPublicFile(filePath, (error, data) => {
      if (error) {
        response.writeHead(error.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end(error.code === 'ENOENT' ? 'Not found' : 'Unable to read file');
        return;
      }
      response.writeHead(200, {
        'Content-Type': contentType(filePath),
        'Content-Length': data.length,
        'Cache-Control': path.basename(filePath) === 'index.html' || relativePath === 'js/network-client.js' ? 'no-store' : 'public, max-age=3600',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'strict-origin-when-cross-origin'
      });
      response.end(request.method === 'HEAD' ? undefined : data);
    });
  }

  function clearPending(room, reason) {
    if (!room || !room.pendingMove) return;
    const pending = room.pendingMove;
    clearTimeout(pending.timeout);
    room.pendingMove = null;
    if (reason) send(pending.requester, { type: 'placeRejected', actionId: pending.action.actionId, reason });
  }

  function dispatchNextMove(room) {
    if (!room || room.pendingMove || !room.started || room.moveQueue.length === 0) return;
    const request = room.moveQueue.shift();
    const authority = room.players.white;
    if (!authority || !authority.peer || authority.peer.ws.readyState !== WebSocket.OPEN) {
      send(request.peer, { type: 'placeRejected', actionId: request.action.actionId, reason: 'Игровой сервер отключился.' });
      dispatchNextMove(room);
      return;
    }
    const pending = { ...request, timeout: null };
    pending.timeout = setTimeout(() => {
      if (room.pendingMove !== pending) return;
      room.pendingMove = null;
      send(request.peer, { type: 'placeRejected', actionId: request.action.actionId, reason: 'Сервер не ответил на ход. Попробуйте ещё раз.' });
      dispatchNextMove(room);
    }, 8000);
    room.pendingMove = pending;
    send(authority.peer, {
      type: 'placeRequest',
      action: pending.action,
      senderSide: pending.peer.side
    });
  }

  function leaveRoom(peer, notifyOpponent = true) {
    removeFromMatchQueue(peer);
    const room = peer.room;
    if (!room) return;
    const side = peer.side;
    peer.room = null;
    peer.side = null;

    if (room.pendingMove) {
      const pending = room.pendingMove;
      if (pending.peer === peer || (side === 'white' && room.players.white && room.players.white.peer === peer)) {
        clearPending(room, 'Игрок покинул комнату.');
      } else {
        room.moveQueue = room.moveQueue.filter(entry => entry.peer !== peer);
      }
    }
    room.moveQueue = room.moveQueue.filter(entry => entry.peer !== peer);

    if (notifyOpponent && room.started) {
      const opponent = side === 'white' ? room.players.black : room.players.white;
      if (opponent && opponent.peer) {
        send(opponent.peer, { type: 'opponentLeft', message: `${safeName(peer.player && peer.player.name)} покинул игру.` });
      }
    }
    for (const player of Object.values(room.players)) {
      if (player && player.peer && player.peer.room === room) {
        player.peer.room = null;
        player.peer.side = null;
        player.peer.player = null;
      }
    }
    rooms.delete(room.code);
    if (options.log) console.log(`[room ${room.code}] закрыта`);
  }

  function startRoom(room) {
    if (!room || room.started || !room.players.white || !room.players.black) return;
    room.started = true;
    const seed = crypto.randomInt(1, 0x7fffffff);
    const players = {
      white: { name: room.players.white.name, deck: room.players.white.deck, masters: room.players.white.masters },
      black: { name: room.players.black.name, deck: room.players.black.deck, masters: room.players.black.masters }
    };
    const hands = {
      white: initialHand(players.white.deck, seed, 0x57a17e),
      black: initialHand(players.black.deck, seed, 0xb1ac)
    };
    for (const side of ['white', 'black']) {
      const player = room.players[side];
      send(player.peer, {
        type: 'gameStart',
        code: room.code,
        side,
        mode: room.mode,
        players,
        hands
      });
    }
    if (options.log) console.log(`[room ${room.code}] игра началась: ${players.white.name} против ${players.black.name}`);
  }

  function enqueueQuickMatch(peer, message) {
    if (peer.room) leaveRoom(peer, true);
    removeFromMatchQueue(peer);
    const player = makePlayer(message);
    if (player.error) return tellError(peer, player.error);
    const mode = GAME_MODES.has(message.mode) ? message.mode : 'standard';
    const opponentIndex = matchQueue.findIndex(entry =>
      entry.mode === mode && entry.peer !== peer && entry.peer.ws.readyState === WebSocket.OPEN
    );

    if (opponentIndex < 0) {
      if (matchQueue.length >= maxMatchQueue) return tellError(peer, 'Очередь поиска переполнена. Попробуйте позже.');
      const entry = { peer, player, mode, queuedAt: Date.now() };
      matchQueue.push(entry);
      peer.matchQueueEntry = entry;
      const playersWaiting = matchQueue.filter(candidate => candidate.mode === mode).length;
      send(peer, { type: 'matchWaiting', mode, playersWaiting });
      if (options.log) console.log(`[matchmaking] ${player.name} ожидает соперника (${mode})`);
      return;
    }

    const [waiting] = matchQueue.splice(opponentIndex, 1);
    waiting.peer.matchQueueEntry = null;
    let room;
    try { room = createRoomRecord(mode); } catch (error) {
      matchQueue.unshift(waiting);
      waiting.peer.matchQueueEntry = waiting;
      return tellError(peer, error.message);
    }
    attachPlayer(room, 'white', waiting.player, waiting.peer);
    attachPlayer(room, 'black', player, peer);
    send(waiting.peer, { type: 'matchFound', code: room.code, side: 'white', mode, opponent: player.name });
    send(peer, { type: 'matchFound', code: room.code, side: 'black', mode, opponent: waiting.player.name });
    if (options.log) console.log(`[matchmaking] найден матч: ${waiting.player.name} против ${player.name} (${mode})`);
    startRoom(room);
  }

  function handleMessage(peer, message) {
    if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') {
      tellError(peer, 'Неверный формат сообщения.');
      return;
    }

    if (message.type === 'createRoom') {
      removeFromMatchQueue(peer);
      if (peer.room) leaveRoom(peer, true);
      const player = makePlayer(message);
      if (player.error) return tellError(peer, player.error);
      const mode = GAME_MODES.has(message.mode) ? message.mode : 'standard';
      let room;
      try { room = createRoomRecord(mode); } catch (error) { return tellError(peer, error.message); }
      attachPlayer(room, 'white', player, peer);
      send(peer, { type: 'roomCreated', code: room.code, side: 'white', mode });
      if (options.log) console.log(`[room ${room.code}] создана игроком ${player.name}`);
      return;
    }

    if (message.type === 'joinRoom') {
      removeFromMatchQueue(peer);
      if (peer.room) leaveRoom(peer, true);
      const code = typeof message.code === 'string' ? message.code.trim().toUpperCase() : '';
      const room = rooms.get(code);
      if (!room) return tellError(peer, 'Комната не найдена. Проверьте код и адрес сервера.');
      if (room.started || room.players.black) return tellError(peer, 'В этой комнате уже идёт игра.');
      const player = makePlayer(message);
      if (player.error) return tellError(peer, player.error);
      attachPlayer(room, 'black', player, peer);
      send(peer, { type: 'roomJoined', code, side: 'black', mode: room.mode });
      startRoom(room);
      return;
    }

    if (message.type === 'quickMatch') {
      enqueueQuickMatch(peer, message);
      return;
    }

    if (message.type === 'cancelMatch') {
      const cancelled = removeFromMatchQueue(peer);
      send(peer, {
        type: 'matchCancelled',
        message: cancelled ? 'Поиск отменён.' : 'Поиск больше не активен.'
      });
      return;
    }

    if (message.type === 'leaveRoom') {
      send(peer, { type: 'roomLeft' });
      leaveRoom(peer, true);
      return;
    }

    if (message.type === 'placeRequest') {
      const room = peer.room;
      if (!room || !room.started || !['white', 'black'].includes(peer.side)) return tellError(peer, 'Вы не находитесь в активной комнате.');
      const raw = message.action;
      if (!raw || typeof raw !== 'object' || raw.side !== peer.side || !PIECES.has(raw.type) ||
          !Number.isInteger(raw.cardIndex) || raw.cardIndex < 0 || raw.cardIndex > 2 ||
          !Number.isInteger(raw.c) || raw.c < 0 || raw.c > 15 ||
          !Number.isInteger(raw.r) || raw.r < 0 || raw.r > 9 ||
          typeof raw.actionId !== 'string' || raw.actionId.length > 80) {
        return tellError(peer, 'Ход содержит неверные данные.');
      }
      const action = {
        actionId: raw.actionId,
        side: peer.side,
        type: raw.type,
        cardIndex: raw.cardIndex,
        c: raw.c,
        r: raw.r
      };
      if (room.moveQueue.length >= maxQueuedMoves) {
        send(peer, { type: 'placeRejected', actionId: action.actionId, reason: 'Слишком много ходов подряд. Подождите немного.' });
        return;
      }
      room.moveQueue.push({ peer, action });
      dispatchNextMove(room);
      return;
    }

    if (message.type === 'placeCommit' || message.type === 'placeReject') {
      const room = peer.room;
      const pending = room && room.pendingMove;
      if (!room || peer.side !== 'white' || !pending || !message.action ||
          message.action.actionId !== pending.action.actionId) {
        return tellError(peer, 'Ответ на ход устарел или недействителен.');
      }
      clearTimeout(pending.timeout);
      room.pendingMove = null;
      if (message.type === 'placeReject') {
        send(pending.peer, {
          type: 'placeRejected',
          actionId: pending.action.actionId,
          reason: typeof message.reason === 'string' ? message.reason.slice(0, 120) : 'Ход отклонён.'
        });
      } else {
        const nextCard = typeof message.action.nextCard === 'string' && PIECES.has(message.action.nextCard)
          ? message.action.nextCard
          : pending.action.type;
        const committed = { ...pending.action, nextCard };
        for (const side of ['white', 'black']) {
          const player = room.players[side];
          if (player) send(player.peer, { type: 'placeCommitted', action: committed });
        }
      }
      dispatchNextMove(room);
      return;
    }

    if (message.type === 'snapshot') {
      const room = peer.room;
      if (!room || !room.started || peer.side !== 'white') return;
      const now = Date.now();
      if (now - room.lastSnapshotAt < 70) return;
      room.lastSnapshotAt = now;
      const black = room.players.black;
      if (black && black.peer) send(black.peer, { type: 'snapshot', state: message.state });
      return;
    }

    if (message.type === 'ping') {
      send(peer, { type: 'pong', at: Date.now() });
      return;
    }

    tellError(peer, 'Неизвестная команда.');
  }

  httpServer = http.createServer((request, response) => respondStatic(request, response));
  const websocketServer = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: false });

  httpServer.on('upgrade', (request, socket, head) => {
    let pathname;
    try { pathname = new URL(request.url, 'http://localhost').pathname; } catch (_) {
      if (options.log) console.warn('[WebSocket] отклонён некорректный URL upgrade-запроса.');
      socket.destroy();
      return;
    }
    const origin = request.headers.origin;
    if (origin && !isAllowedWebSocketOrigin(origin, request.headers.host)) {
      if (options.log) console.warn(`[WebSocket] отклонён Origin ${origin}; Host запроса: ${request.headers.host}`);
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (pathname !== '/ws') {
      if (options.log) console.warn(`[WebSocket] отклонён запрос по пути ${pathname}`);
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    websocketServer.handleUpgrade(request, socket, head, ws => websocketServer.emit('connection', ws, request));
  });

  websocketServer.on('connection', (ws, request) => {
    const peer = { ws, room: null, side: null, player: null, matchQueueEntry: null };
    const clientAddress = request && request.socket && request.socket.remoteAddress || 'unknown';
    clients.add(peer);
    if (options.log) console.log(`[WebSocket] подключён ${clientAddress}`);
    ws.on('message', data => {
      let message;
      try { message = JSON.parse(data.toString('utf8')); } catch (_) { tellError(peer, 'Сообщение не является корректным JSON.'); return; }
      try { handleMessage(peer, message); } catch (error) {
        if (options.log) console.error('Ошибка обработки сообщения:', error);
        tellError(peer, 'Внутренняя ошибка сервера.');
      }
    });
    ws.on('close', code => {
      clients.delete(peer);
      if (options.log) console.log(`[WebSocket] отключён ${clientAddress}, code=${code}`);
      leaveRoom(peer, true);
    });
    ws.on('error', error => { if (options.log) console.error('Ошибка WebSocket:', error.message); });
    send(peer, { type: 'connected', protocol: 1 });
  });

  return {
    server: httpServer,
    websocketServer,
    rooms,
    listen() {
      return new Promise((resolve, reject) => {
        const onError = error => { httpServer.off('listening', onListening); reject(error); };
        const onListening = () => { httpServer.off('error', onError); resolve(httpServer.address()); };
        httpServer.once('error', onError);
        httpServer.once('listening', onListening);
        httpServer.listen(requestedPort, host);
      });
    },
    close() {
      for (const peer of [...clients]) {
        leaveRoom(peer, true);
        try { peer.ws.terminate(); } catch (_) {}
      }
      return new Promise(resolve => {
        websocketServer.close(() => {
          if (!httpServer.listening) return resolve();
          httpServer.close(() => resolve());
        });
      });
    }
  };
}

function openBrowser(url) {
  if (process.env.SLASHMATE_NO_OPEN === '1') return;
  let command;
  let args;
  if (process.platform === 'win32') {
    command = 'cmd.exe';
    args = ['/c', 'start', '', url];
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  } catch (_) {}
}

async function run() {
  const argPort = process.argv.find(argument => argument.startsWith('--port='));
  const parsedPort = argPort ? Number(argPort.slice('--port='.length)) : Number(process.env.PORT || 3000);
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 3000;
  const app = createServer({ port, host: '0.0.0.0', log: true });
  const address = await app.listen();
  const actualPort = address.port;
  const localUrl = `http://127.0.0.1:${actualPort}`;
  const allUrls = networkAddresses(actualPort);
  const radminUrls = radminAddresses(actualPort);
  const radminSet = new Set(radminUrls);
  const otherUrls = allUrls.filter(url => !radminSet.has(url));

  console.log('\n╔════════════════════════════════════════════╗');
  console.log('║       SlashMate — сервер мультиплеера      ║');
  console.log('╚════════════════════════════════════════════╝');
  console.log(`Игра на этом компьютере: ${localUrl}`);
  if (radminUrls.length) {
    console.log('Адрес Radmin VPN (для удалённого игрока в той же сети Radmin):');
    for (const url of radminUrls) console.log(`  ${url}`);
  }
  if (otherUrls.length) {
    console.log('Другие сетевые адреса:');
    for (const url of otherUrls) console.log(`  ${url}`);
  }
  if (!allUrls.length) console.log('Сетевой IPv4-адрес не найден. Проверьте сетевые адаптеры.');
  console.log(`\nЧтобы играть через Radmin VPN, подключите оба компьютера к одной сети Radmin и используйте адрес с пометкой Radmin VPN.\nОставьте это окно открытым, пока играете. Без VPN для игры через интернет потребуется пробросить TCP-порт ${actualPort}.\n`);
  openBrowser(localUrl);

  const stop = async () => {
    console.log('\nОстанавливаю сервер…');
    await app.close();
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (require.main === module || IS_SEA) {
  run().catch(error => {
    console.error('Не удалось запустить SlashMate:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { createServer, networkAddresses, networkInterfaceUrls, radminAddresses };
