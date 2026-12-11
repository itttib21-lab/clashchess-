(function () {
  'use strict';

  const PUBLIC_MATCHMAKING_URL = 'https://clashchess-q5i2.onrender.com';
  const listeners = new Map();
  const intentionalClosures = new WeakSet();
  let socket = null;
  let socketAddress = '';
  let connectionAttempt = null;

  function makeSocketAddress(serverUrl) {
    const pageUrl = `${window.location.protocol}//${window.location.host}/`;
    let endpoint;
    try { endpoint = new URL(serverUrl || pageUrl, pageUrl); } catch (_) {
      throw new Error(`Некорректный адрес сервера: ${serverUrl || pageUrl}`);
    }
    if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
      throw new Error('Адрес сервера должен начинаться с http:// или https://.');
    }
    const scheme = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${scheme}//${endpoint.host}/ws`;
  }

  function delay(milliseconds) {
    return new Promise(resolve => window.setTimeout(resolve, milliseconds));
  }

  async function fetchWithTimeout(url, timeoutMs) {
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
    try { return await fetch(url, { cache: 'no-store', signal: controller.signal }); }
    finally { window.clearTimeout(timeoutId); }
  }

  async function waitForPublicMatchmakingServer(onStatus) {
    const healthUrl = new URL('/healthz', PUBLIC_MATCHMAKING_URL).href;
    const deadline = Date.now() + 120000;
    let lastStatus = 'ожидается запуск';
    while (Date.now() < deadline) {
      onStatus('Пробуждаем общий сервер поиска…');
      try {
        const response = await fetchWithTimeout(healthUrl, 8000);
        if (response.ok) {
          const health = await response.json();
          if (health && health.ok === true) return;
          lastStatus = 'сервер ответил, но ещё не готов';
        } else {
          lastStatus = `HTTP ${response.status}`;
        }
      } catch (error) {
        lastStatus = error && error.name === 'AbortError' ? 'сервер пока запускается' : 'нет ответа от сервера';
      }
      await delay(2000);
    }
    throw new Error(`Публичный сервер не запустился за 2 минуты (${lastStatus}). Попробуйте ещё раз.`);
  }

  function emit(type, payload) {
    const current = listeners.get(type);
    if (current) {
      for (const listener of [...current]) {
        try { listener(payload); } catch (error) { console.error('Network listener failed:', error); }
      }
    }
  }

  const network = {
    on(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
      return () => listeners.get(type)?.delete(listener);
    },

    connect(serverUrl) {
      let address;
      try { address = makeSocketAddress(serverUrl); } catch (error) { return Promise.reject(error); }
      if (socket && socket.readyState === WebSocket.OPEN && socketAddress === address) return Promise.resolve();
      if (connectionAttempt) {
        if (connectionAttempt.address === address) return connectionAttempt.promise;
        return Promise.reject(new Error('Уже подключаемся к другому серверу. Подождите завершения попытки и повторите.'));
      }

      if (socket && socket.readyState < WebSocket.CLOSING) {
        const previousSocket = socket;
        intentionalClosures.add(previousSocket);
        socket = null;
        socketAddress = '';
        try { previousSocket.close(); } catch (_) {}
      }

      let ws;
      try { ws = new WebSocket(address); } catch (error) {
        return Promise.reject(new Error(`Не удалось открыть соединение с ${address}: ${error.message}`));
      }
      let resolveAttempt;
      let rejectAttempt;
      const promise = new Promise((resolve, reject) => {
        resolveAttempt = resolve;
        rejectAttempt = reject;
      });
      const attempt = { address, ws, promise, opened: false, settled: false, timeoutId: null };
      connectionAttempt = attempt;
      socket = ws;

      const fail = error => {
        if (attempt.settled) return;
        attempt.settled = true;
        if (attempt.timeoutId !== null) window.clearTimeout(attempt.timeoutId);
        if (connectionAttempt === attempt) connectionAttempt = null;
        rejectAttempt(error);
      };

      attempt.timeoutId = window.setTimeout(() => {
        fail(new Error(`Сервер не ответил за 12 секунд (${address}). Проверьте интернет и доступность сервера.`));
        try { ws.close(); } catch (_) {}
      }, 12000);

      ws.addEventListener('open', () => {
        if (socket !== ws || connectionAttempt !== attempt) {
          intentionalClosures.add(ws);
          try { ws.close(); } catch (_) {}
          return;
        }
        attempt.opened = true;
        attempt.settled = true;
        socketAddress = address;
        if (attempt.timeoutId !== null) window.clearTimeout(attempt.timeoutId);
        connectionAttempt = null;
        emit('connectionOpen', { address });
        resolveAttempt();
      });

      ws.addEventListener('message', event => {
        let message;
        try { message = JSON.parse(event.data); } catch (_) { return; }
        if (message && typeof message.type === 'string') emit(message.type, message);
      });

      ws.addEventListener('error', () => {
        emit('connectionError', { address });
        fail(new Error(`Не удалось подключиться к серверу ${address}. Проверьте интернет-соединение и доступность сервера.`));
      });

      ws.addEventListener('close', event => {
        if (socket === ws) {
          socket = null;
          socketAddress = '';
        }
        if (attempt.timeoutId !== null) window.clearTimeout(attempt.timeoutId);
        if (connectionAttempt === attempt) connectionAttempt = null;
        const intentional = intentionalClosures.has(ws);
        if (intentional) intentionalClosures.delete(ws);
        if (attempt.opened && !intentional) emit('connectionClosed', { address, code: event.code, reason: event.reason });
        if (!attempt.settled) {
          attempt.settled = true;
          rejectAttempt(new Error(`Соединение с сервером не установлено (${address}, код ${event.code || 'неизвестен'}).`));
        }
      });

      return promise;
    },

    send(message) {
      if (!socket || socket.readyState !== WebSocket.OPEN) return false;
      try {
        socket.send(JSON.stringify(message));
        return true;
      } catch (error) {
        console.error('Could not send multiplayer message:', error);
        return false;
      }
    },

    get connected() {
      return !!socket && socket.readyState === WebSocket.OPEN;
    },

    disconnect() {
      const oldSocket = socket;
      socket = null;
      socketAddress = '';
      connectionAttempt = null;
      if (oldSocket && oldSocket.readyState < WebSocket.CLOSING) {
        intentionalClosures.add(oldSocket);
        oldSocket.close();
      }
    },

    async getServerInfo() {
      try {
        const response = await fetch('/api/info', { cache: 'no-store' });
        if (!response.ok) return null;
        return await response.json();
      } catch (_) {
        return null;
      }
    }
  };

  window.SlashMateNet = network;

  const overlay = document.getElementById('net-dialog');
  const content = document.getElementById('net-content');
  let currentOptions = null;
  let subscriptions = [];
  let roomCode = '';
  let previousGameInputEnabled = null;

  const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);

  function subscribe(type, callback) {
    subscriptions.push(network.on(type, callback));
  }

  function clearSubscriptions() {
    subscriptions.forEach(unsubscribe => unsubscribe());
    subscriptions = [];
  }

  // Phaser listens for some pointer events globally; pause its input manager while the DOM dialog is open.
  function pauseGameInput() {
    const input = window.SLASHMATE_GAME && window.SLASHMATE_GAME.input;
    if (!input) return;
    if (previousGameInputEnabled === null) previousGameInputEnabled = input.enabled !== false;
    input.enabled = false;
  }

  function restoreGameInput() {
    const input = window.SLASHMATE_GAME && window.SLASHMATE_GAME.input;
    if (input && previousGameInputEnabled !== null) input.enabled = previousGameInputEnabled;
    previousGameInputEnabled = null;
  }

  function show() {
    pauseGameInput();
    overlay.hidden = false;
    overlay.classList.add('is-open');
    overlay.setAttribute('aria-hidden', 'false');
  }

  function close(options = {}) {
    if (options.leave && network.connected) network.send({ type: 'leaveRoom' });
    clearSubscriptions();
    roomCode = '';
    overlay.classList.remove('is-open');
    overlay.setAttribute('aria-hidden', 'true');
    restoreGameInput();
    window.setTimeout(() => { if (!overlay.classList.contains('is-open')) overlay.hidden = true; }, 180);
    if (options.disconnect) network.disconnect();
    currentOptions = null;
  }

  function feedback(message, kind = 'error') {
    const box = content.querySelector('[data-feedback]');
    if (!box) return;
    box.textContent = message;
    box.className = `net-feedback ${kind}`;
  }

  function showHome(errorText = '') {
    const savedName = (() => {
      try { return localStorage.getItem('slashmate_name') || ''; } catch (_) { return ''; }
    })();
    content.innerHTML = `
      <div class="net-kicker">ИГРА ПО СЕТИ</div>
      <h2>Мультиплеер</h2>
      <p class="net-lead">«Найти матч» автоматически подключается к общему публичному серверу, даже если вы запустили игру через EXE. Комнаты по коду продолжают работать через сервер этого компьютера (LAN/Radmin VPN).</p>
      <label class="net-label">Ваше имя
        <input id="net-name" maxlength="20" autocomplete="nickname" placeholder="Например, Игрок" value="${escapeHtml(savedName)}">
      </label>
      <button class="net-button primary" id="net-find">Найти матч</button>
      <button class="net-button secondary" id="net-create">Создать комнату и отправить код</button>
      <div class="net-divider"><span>или подключиться по коду</span></div>
      <label class="net-label">Код комнаты
        <input id="net-code" maxlength="5" autocomplete="off" inputmode="text" placeholder="ABCDE" class="net-code-input">
      </label>
      <button class="net-button secondary" id="net-join">Подключиться</button>
      <div data-feedback class="net-feedback">${errorText ? escapeHtml(errorText) : ''}</div>
      <div class="net-help"><strong>Быстрый поиск:</strong> автоматически использует общий сервер в интернете. Для создания комнат по коду и игры по LAN/Radmin VPN по-прежнему используйте адрес компьютера-хоста.</div>
      <button class="net-close-link" id="net-cancel">Отмена</button>
    `;

    const nameInput = content.querySelector('#net-name');
    const saveName = () => {
      const value = nameInput.value.trim().slice(0, 20) || 'Игрок';
      try { localStorage.setItem('slashmate_name', value); } catch (_) {}
      return value;
    };
    const deck = Array.isArray(currentOptions?.deck) ? currentOptions.deck.slice(0, 6) : [];
    const masters = Array.isArray(currentOptions?.masters) ? currentOptions.masters.slice(0, 30) : [];

    content.querySelector('#net-find').addEventListener('click', async event => {
      const button = event.currentTarget;
      button.disabled = true;
      feedback('Пробуждаем общий сервер поиска…', 'working');
      try {
        await waitForPublicMatchmakingServer(message => feedback(message, 'working'));
        await network.connect(PUBLIC_MATCHMAKING_URL);
        const sent = network.send({
          type: 'quickMatch', name: saveName(), deck, masters,
          mode: currentOptions?.mode || 'standard'
        });
        if (!sent) throw new Error('Соединение с сервером закрыто. Попробуйте ещё раз.');
      } catch (error) {
        button.disabled = false;
        feedback(error.message || 'Не удалось начать поиск.');
      }
    });

    content.querySelector('#net-create').addEventListener('click', async event => {
      const button = event.currentTarget;
      button.disabled = true;
      feedback('Подключаемся к серверу…', 'working');
      try {
        await network.connect();
        const sent = network.send({
          type: 'createRoom', name: saveName(), deck, masters,
          mode: currentOptions?.mode || 'standard'
        });
        if (!sent) throw new Error('Соединение с сервером закрыто. Попробуйте ещё раз.');
      } catch (error) {
        button.disabled = false;
        feedback(error.message || 'Не удалось подключиться к серверу.');
      }
    });

    content.querySelector('#net-join').addEventListener('click', async event => {
      const button = event.currentTarget;
      const code = content.querySelector('#net-code').value.trim().toUpperCase();
      if (!code) {
        feedback('Введите код комнаты.');
        return;
      }
      button.disabled = true;
      feedback('Подключаемся к серверу…', 'working');
      try {
        await network.connect();
        const sent = network.send({ type: 'joinRoom', code, name: saveName(), deck, masters });
        if (!sent) throw new Error('Соединение с сервером закрыто. Попробуйте ещё раз.');
      } catch (error) {
        button.disabled = false;
        feedback(error.message || 'Не удалось подключиться к серверу.');
      }
    });

    content.querySelector('#net-code').addEventListener('input', event => {
      event.currentTarget.value = event.currentTarget.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
    });
    content.querySelector('#net-cancel').addEventListener('click', () => close({ leave: true, disconnect: true }));
  }

  function showMatchmakingWaiting(message = {}) {
    const waitingCount = Number.isInteger(message.playersWaiting) ? message.playersWaiting : 1;
    content.innerHTML = `
      <div class="net-kicker">БЫСТРЫЙ ПОИСК</div>
      <h2>Ищем соперника</h2>
      <p class="net-lead">Поиск идёт среди игроков, подключённых к этому же серверу и выбравших тот же режим. Оставьте окно открытым.</p>
      <div class="net-waiting"><span class="net-spinner"></span><span>Вы в очереди. Сейчас ожидают: ${waitingCount}</span></div>
      <div data-feedback class="net-feedback working">Как только найдётся соперник, матч начнётся автоматически.</div>
      <button class="net-close-link" id="net-cancel-match">Отменить поиск</button>
    `;
    content.querySelector('#net-cancel-match').addEventListener('click', event => {
      const button = event.currentTarget;
      button.disabled = true;
      if (!network.send({ type: 'cancelMatch' })) {
        showHome('Соединение с сервером потеряно. Откройте сервер заново и повторите поиск.');
        return;
      }
      feedback('Отменяем поиск…', 'working');
    });
  }

  async function showWaiting(message) {
    content.innerHTML = `
      <div class="net-kicker">КОМНАТА СОЗДАНА</div>
      <h2>Пригласите соперника</h2>
      <p class="net-lead">Передайте код и адрес хоста второму игроку. Игра начнётся автоматически, когда он подключится.</p>
      <div class="net-code-large" id="net-room-code">${escapeHtml(roomCode)}</div>
      <button class="net-button secondary" id="net-copy-code">Скопировать код</button>
      <div class="net-address-card">
        <strong>Адрес для второго игрока</strong>
        <div id="net-addresses" class="net-address-list">Ищем адрес компьютера…</div>
      </div>
      <div class="net-waiting"><span class="net-spinner"></span><span id="net-wait-message">${escapeHtml(message)}</span></div>
      <div data-feedback class="net-feedback"></div>
      <button class="net-close-link" id="net-cancel-room">Отменить комнату</button>
    `;
    content.querySelector('#net-copy-code').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(roomCode);
        feedback('Код скопирован.', 'success');
      } catch (_) {
        feedback(`Код комнаты: ${roomCode}`, 'success');
      }
    });
    content.querySelector('#net-cancel-room').addEventListener('click', () => close({ leave: true, disconnect: true }));

    const info = await network.getServerInfo();
    if (!overlay.classList.contains('is-open')) return;
    const target = content.querySelector('#net-addresses');
    if (!target) return;
    target.textContent = '';
    const urls = info && Array.isArray(info.lanUrls) ? [...new Set(info.lanUrls)] : [];
    const radminUrls = info && Array.isArray(info.radminUrls) ? [...new Set(info.radminUrls)] : [];
    const appendHeading = text => {
      const heading = document.createElement('div');
      heading.className = 'net-address-heading';
      heading.textContent = text;
      target.appendChild(heading);
    };
    const appendUrls = values => {
      for (const url of values) {
        const line = document.createElement('div');
        line.className = 'net-address';
        line.textContent = url;
        target.appendChild(line);
      }
    };

    if (radminUrls.length) {
      appendHeading('Radmin VPN — для игрока вне вашей Wi‑Fi сети:');
      appendUrls(radminUrls);
    }
    const otherUrls = urls.filter(url => !radminUrls.includes(url));
    if (otherUrls.length) {
      if (radminUrls.length) appendHeading('Другие сетевые адреса:');
      appendUrls(otherUrls);
    }
    if (!urls.length) {
      const line = document.createElement('div');
      line.className = 'net-address';
      line.textContent = window.location.origin;
      target.appendChild(line);
    }
    if (!radminUrls.length) {
      const note = document.createElement('div');
      note.className = 'net-address-note';
      note.textContent = 'Radmin VPN-адрес не найден. Подключите Radmin VPN на хосте и создайте комнату заново.';
      target.appendChild(note);
    }
  }

  function open(options = {}) {
    currentOptions = options;
    roomCode = '';
    clearSubscriptions();
    show();
    showHome();

    subscribe('roomCreated', message => {
      roomCode = message.code;
      showWaiting('Ожидаем второго игрока…');
    });
    subscribe('roomJoined', message => {
      roomCode = message.code;
      showWaiting('Соперник найден. Подготовка матча…');
    });
    subscribe('matchWaiting', message => showMatchmakingWaiting(message));
    subscribe('matchFound', () => feedback('Соперник найден. Подготовка матча…', 'working'));
    subscribe('matchCancelled', message => showHome(message.message || 'Поиск отменён.'));
    subscribe('gameStart', message => {
      window.SLASHMATE_NETWORK_GAME = message;
      const onStart = currentOptions?.onStart;
      close();
      if (typeof onStart === 'function') onStart(message);
    });
    subscribe('serverError', message => {
      const feedbackBox = content.querySelector('[data-feedback]');
      if (feedbackBox) feedback(message.message || 'Ошибка сервера.');
      const buttons = content.querySelectorAll('button');
      buttons.forEach(button => { button.disabled = false; });
    });
    subscribe('opponentLeft', message => {
      const feedbackBox = content.querySelector('[data-feedback]');
      if (feedbackBox) feedbackBox.textContent = message.message || 'Соперник отключился.';
    });
    subscribe('connectionClosed', message => {
      const feedbackBox = content.querySelector('[data-feedback]');
      if (overlay.classList.contains('is-open') && feedbackBox) {
        const code = Number.isInteger(message?.code) ? ` (код ${message.code})` : '';
        feedback(`Соединение с сервером потеряно${code}. Проверьте адрес хоста и что сервер всё ещё запущен.`);
        content.querySelectorAll('button').forEach(button => { button.disabled = false; });
      }
    });
    content.querySelector('#net-name')?.focus();
  }

  window.SlashMateMultiplayer = { open, close };

  overlay.querySelector('[data-net-backdrop]')?.addEventListener('click', () => close({ leave: true, disconnect: true }));
  overlay.querySelector('.net-panel')?.addEventListener('click', event => event.stopPropagation());
  overlay.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.key === 'Escape' && overlay.classList.contains('is-open')) {
      event.preventDefault();
      close({ leave: true, disconnect: true });
    }
  });
})();
