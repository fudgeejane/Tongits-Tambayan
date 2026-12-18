'use strict';

const { io } = require('socket.io-client');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Socket.IO client wrapper for integration tests. It stores the latest table:state
 * and lobby:tables payloads and lets tests await a state matching a predicate.
 */
async function openClient(url, sid, nickname) {
  const socket = io(url, {
    path: '/api/index/socket.io',
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
  });
  const client = {
    socket,
    sid,
    nickname,
    state: null,
    lobby: null,
    tableEvents: 0,
    lastError: null,
    waiters: [],
  };

  socket.on('table:state', (state) => {
    client.state = state;
    client.tableEvents += 1;
    client.waiters = client.waiters.filter((w) => {
      if (!w.pred(state)) return true;
      clearTimeout(w.timer);
      w.resolve(state);
      return false;
    });
  });
  socket.on('lobby:tables', (tables) => {
    client.lobby = tables;
  });
  socket.on('action:error', (err) => {
    client.lastError = err;
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('socket connect timeout')), 4000);
    socket.on('connect', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.on('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  const ack = await emitAck(client, 'hello', { sid, nickname });
  if (!ack.ok) throw new Error(`hello failed: ${ack.error}`);
  client.hello = ack;
  return client;
}

function emitAck(socketOrClient, event, payload) {
  const socket = socketOrClient.socket || socketOrClient;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ack timeout for ${event}`)), 5000);
    socket.emit(event, payload, (res) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

function waitState(client, predicate = () => true, timeout = 6000) {
  if (client.state && predicate(client.state)) return Promise.resolve(client.state);
  return new Promise((resolve, reject) => {
    const waiter = { pred: predicate, resolve };
    waiter.timer = setTimeout(() => {
      client.waiters = client.waiters.filter((w) => w !== waiter);
      reject(new Error(`timed out waiting for table:state (have status=${client.state && client.state.status})`));
    }, timeout);
    client.waiters.push(waiter);
  });
}

/** Poll until predicate() returns truthy. */
async function waitFor(predicate, timeout = 6000, interval = 15) {
  const start = Date.now();
  for (;;) {
    let value;
    try {
      value = predicate();
    } catch {
      value = false;
    }
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error('waitFor timed out');
    await sleep(interval);
  }
}

/**
 * Play trivial legal moves for human clients until the round ends:
 * draw from stock, discard the first card, fold any Draw/Fight. Never takes the discard
 * pile, so no meld-completion logic is needed.
 */
function chooseSimpleAction(s) {
  if (s.phase === 'draw_response' && s.actions && s.actions.canRespondDraw) {
    return { type: 'respondDraw', accept: false };
  }
  if (s.turnSeat !== s.yourSeat) return null;
  if (s.phase === 'awaiting_draw') return { type: 'drawStock' };
  if (s.phase === 'awaiting_discard' && !s.mustMeldCard) return { type: 'discard', card: s.hand[0] };
  return null;
}

async function autoPlaySimple(clients, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const c of clients) {
      const s = c.state;
      if (!s || s.status !== 'playing') continue;
      const key = `${s.roundId}:${s.seq}`;
      if (c.lastActionKey === key) continue;
      const action = chooseSimpleAction(s);
      if (!action) continue;
      c.lastActionKey = key;
      const res = await emitAck(c, 'game:action', { action });
      if (!res.ok) throw new Error(`autoPlay action rejected: ${res.error}`);
    }
    if (clients.every((c) => c.state && c.state.status === 'round_over')) {
      return clients.map((c) => c.state);
    }
    await sleep(5);
  }
  throw new Error('autoPlay timed out');
}

module.exports = { openClient, emitAck, waitState, waitFor, autoPlaySimple, sleep };
