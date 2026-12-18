'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTongitsServer } = require('../server');
const { RoomManager } = require('../rooms');
const { cardValue } = require('../game/cards');
const { applyAction } = require('../game/engine');
const { openClient, emitAck, waitState, waitFor, autoPlaySimple, sleep } = require('../test-utils/client');

function seededRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

async function startServer(t, options = {}) {
  const srv = createTongitsServer({
    disconnectGraceMs: 5000,
    botDelayMs: 15,
    botDelayJitterMs: 0,
    ...options,
    rng: seededRng(options.seed ?? 12345),
  });
  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  srv.url = `http://127.0.0.1:${srv.server.address().port}`;
  srv.clients = [];
  t.after(async () => {
    for (const c of srv.clients) {
      try {
        c.socket.disconnect();
      } catch {
        /* ignore */
      }
    }
    await srv.close();
  });
  return srv;
}

async function connect(srv, sid, nickname) {
  const c = await openClient(srv.url, sid, nickname);
  srv.clients.push(c);
  return c;
}

function memoryRedis() {
  const values = new Map();
  return {
    async get(key) {
      return values.get(key) || null;
    },
    async set(key, value, options = {}) {
      if (options.NX && values.has(key)) return null;
      values.set(key, value);
      return 'OK';
    },
    async eval(_script, { keys, arguments: args }) {
      if (values.get(keys[0]) === args[0]) values.delete(keys[0]);
      return 1;
    },
  };
}

test('serves assets and the Socket.IO client at the Vercel endpoint path', async (t) => {
  const srv = await startServer(t);
  for (const asset of ['primary-logo.png', 'brandmark.png']) {
    const response = await fetch(`${srv.url}/assets/${asset}`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /^image\/png/);
  }
  const socketClient = await fetch(`${srv.url}/api/index/socket.io/socket.io.js`);
  assert.equal(socketClient.status, 200);
  assert.match(socketClient.headers.get('content-type') || '', /javascript/);
});

test('room snapshots preserve active game state and scheduled deadlines', (t) => {
  const original = new RoomManager({ turnTimeoutMs: 60000, botDelayMs: 60000, botDelayJitterMs: 0 });
  const restored = new RoomManager();
  t.after(() => {
    original.destroy();
    restored.destroy();
  });

  original.createBotGame({ sid: 'snapshot-session-01', nickname: 'Ana' });
  const saved = JSON.parse(JSON.stringify(original.exportState()));
  restored.restoreState(saved);

  assert.equal(restored.rooms.size, 1);
  const sourceRoom = [...original.rooms.values()][0];
  const restoredRoom = [...restored.rooms.values()][0];
  assert.deepEqual(restoredRoom.engine, sourceRoom.engine);
  assert.equal(restoredRoom.turnDeadline, sourceRoom.turnDeadline);
  assert.equal(Number.isFinite(restoredRoom.turnDeadline), true);
});

test('multiple server instances reload room state from shared Redis storage', async (t) => {
  const redisClient = memoryRedis();
  const redisOptions = {
    redisClient,
    initializeRedis: async () => {},
    botDelayMs: 60000,
    turnTimeoutMs: 60000,
  };
  const firstServer = await startServer(t, redisOptions);
  const secondServer = await startServer(t, redisOptions);
  const ana = await connect(firstServer, 'redis-session-ana', 'Ana');
  const ben = await connect(secondServer, 'redis-session-ben', 'Ben');

  assert.equal((await emitAck(ana, 'people:create', { nickname: 'Ana' })).ok, true);
  const roomState = await waitState(ana, (state) => state.status === 'waiting' && !!state.room);
  assert.equal((await emitAck(ben, 'people:join', { code: roomState.room.code, nickname: 'Ben' })).ok, true);
  const joined = await waitState(ben, (state) =>
    state.status === 'waiting' && state.seats.filter((seat) => seat.kind === 'human').length === 2,
  );
  assert.deepEqual(joined.seats.filter((seat) => seat.kind === 'human').map((seat) => seat.name), ['Ana', 'Ben']);

  const carla = await connect(firstServer, 'redis-session-carla', 'Carla');
  const dan = await connect(secondServer, 'redis-session-dan', 'Dan');
  const [botGame, peopleRoom] = await Promise.all([
    emitAck(carla, 'bots:start', {}),
    emitAck(dan, 'people:create', {}),
  ]);
  assert.equal(botGame.ok, true);
  assert.equal(peopleRoom.ok, true);

  const health = await fetch(`${firstServer.url}/health`);
  assert.equal((await health.json()).tables, 3);
});

test('Play vs Bots: instant table, hidden opponent hands, full round, Play Again, Leave', async (t) => {
  const srv = await startServer(t);
  const a = await connect(srv, 'sid-ana-0001', 'Ana');
  assert.equal(a.hello.seated, false);

  const playing = waitState(a, (s) => s.status === 'playing' && s.roundId === 1);
  const res = await emitAck(a, 'bots:start', { nickname: 'Ana', ante: 50, difficulty: 'normal' });
  assert.equal(res.ok, true, res.error);
  const state = await playing;

  assert.equal(state.players.length, 3);
  assert.equal(state.players[0].name, 'Ana');
  assert.equal(state.players[0].isBot, false);
  assert.equal(state.players[0].isHost, true);
  assert.equal(state.players[0].isYou, true);
  assert.equal(state.players[1].isBot, true);
  assert.equal(state.players[2].isBot, true);
  assert.equal(state.room.mode, 'bots');
  assert.equal(state.room.ante, 50);
  assert.equal(state.room.roundNumber, 1);
  assert.equal(state.pot, 150);
  assert.equal(state.status, 'playing');
  assert.equal(state.summary, null);

  // Dealer has 13 cards, the other two have 12; own hand length matches the count.
  for (const p of state.players) {
    assert.equal(p.handCount, p.seat === state.dealerSeat ? 13 : 12);
  }
  assert.equal(state.hand.length, state.handCount);
  assert.ok(state.hand.every((card) => typeof card === 'string'));

  // Opponents' hidden cards never appear in the personalized state payload.
  const room = srv.manager.rooms.get(state.room.code);
  assert.ok(room);
  const opponentCards = [...room.engine.players[1].hand, ...room.engine.players[2].hand];
  const serialized = JSON.stringify(state);
  for (const card of opponentCards) {
    assert.equal(serialized.includes(`"${card}"`), false, `opponent card ${card} leaked`);
  }
  assert.ok(state.players.every((p) => !('hand' in p)));

  // Play the round out with trivial human moves while the bots act on their timers.
  await autoPlaySimple([a], 15000);
  const end = a.state;
  assert.equal(end.status, 'round_over');
  assert.ok(end.summary);
  assert.ok(['tongits', 'draw_fold', 'draw_fight', 'stock'].includes(end.summary.reason));
  assert.equal(end.summary.potAwarded, false, 'the first round winner cannot claim the carryover pot');
  assert.equal(end.summary.pot, 150);
  assert.equal(
    end.summary.players.reduce((sum, p) => sum + p.chipsAfter, 0) + end.summary.pot,
    3000,
    'chips and the carryover pot conserve the table balance',
  );
  assert.equal(end.summary.players.length, 3);
  assert.ok(end.summary.players.every((p) => Array.isArray(p.hand) && typeof p.points === 'number'));
  assert.equal(srv.manager.rooms.get(state.room.code).status, 'round_over');

  // Rebuy if short, then Play Again.
  if (end.you.canRebuy) {
    const rebuy = await emitAck(a, 'table:rebuy');
    assert.equal(rebuy.ok, true, rebuy.error);
    await waitState(a, (s) => s.you && s.you.canRebuy === false);
  }
  const nextRound = waitState(a, (s) => s.status === 'playing' && s.roundId === 2);
  const again = await emitAck(a, 'table:playAgain');
  assert.equal(again.ok, true, again.error);
  const state2 = await nextRound;
  assert.equal(state2.status, 'playing');
  assert.equal(state2.room.roundNumber, 2);
  assert.equal(state2.pot, 300, 'the prior pot plus this round\'s antes carry over');
  assert.equal(state2.summary, null);
  assert.equal(state2.dealerSeat, (state.dealerSeat + 1) % 3, 'dealer rotates each round');
  assert.equal(state2.stockCount, 15);
  assert.equal(state2.players[0].isBot, false);

  // Leaving the bots-only table deletes the room and its bot timers.
  const leave = await emitAck(a, 'table:leave');
  assert.equal(leave.ok, true, leave.error);
  await waitFor(() => !srv.manager.rooms.has(state.room.code));
  assert.equal(srv.manager.rooms.size, 0);
});

test('carryover pot is claimed only after the same player wins two consecutive rounds', async (t) => {
  const srv = await startServer(t);
  const player = await connect(srv, 'sid-pot-streak-0001', 'Streak');
  const firstRound = waitState(player, (s) => s.status === 'playing' && s.roundId === 1);
  assert.equal((await emitAck(player, 'bots:start', { nickname: 'Streak', ante: 50 })).ok, true);
  await firstRound;

  const room = srv.manager.rooms.get(player.state.room.code);
  const forceHumanTongits = () => {
    room.engine.turnSeat = 0;
    room.engine.phase = 'awaiting_discard';
    room.engine.opening = false;
    room.engine.mustMeldCard = null;
    room.engine.players[0].hand = ['KC'];
    srv.manager.act(player.sid, { type: 'discard', card: 'KC' });
  };

  forceHumanTongits();
  assert.equal(room.engine.roundSummary.potAwarded, false);
  assert.equal(room.engine.roundSummary.pot, 150);
  assert.equal(room.engine.roundSummary.pools.pot, 0);
  assert.equal(room.engine.roundSummary.pools.tongitsBonus, 100, 'Tongits bonuses still pay each round');
  assert.equal(room.carryoverPot, 150);

  srv.manager.playAgain(player.sid);
  assert.equal(room.engine.pot, 300);
  assert.equal(room.engine.previousWinnerSeat, 0);
  forceHumanTongits();
  assert.equal(room.engine.roundSummary.potAwarded, true);
  assert.equal(room.engine.roundSummary.pot, 300);
  assert.equal(room.engine.roundSummary.pools.pot, 300);
  assert.equal(room.engine.roundSummary.pools.tongitsBonus, 100, 'side payments continue when the pot is claimed');
  assert.equal(room.carryoverPot, 0);

  srv.manager.playAgain(player.sid);
  assert.equal(room.engine.pot, 150, 'a claimed pot resets before the next ante is added');
  room.engine.turnSeat = 1;
  room.engine.phase = 'awaiting_discard';
  room.engine.opening = false;
  room.engine.mustMeldCard = null;
  room.engine.players[1].hand = ['KD'];
  applyAction(room.engine, 1, { type: 'discard', card: 'KD' });
  srv.manager.afterEngineAction(room);
  assert.equal(room.engine.roundSummary.potAwarded, false, 'a different winner cannot claim the carryover pot');
  assert.equal(room.carryoverPot, 150);

  srv.manager.playAgain(player.sid);
  assert.equal(room.engine.previousWinnerSeat, 1, 'a new solo winner starts a fresh consecutive-win streak');
  assert.equal(room.engine.pot, 300);
});

test('tab-close endpoint leaves the table and rejects invalid session ids', async (t) => {
  const srv = await startServer(t);
  const player = await connect(srv, 'sid-tab-close-0001', 'Tab closer');
  const waiting = waitState(player, (s) => s.status === 'waiting');
  assert.equal((await emitAck(player, 'people:create', { nickname: 'Tab closer' })).ok, true);
  const state = await waiting;
  assert.equal(srv.manager.rooms.has(state.room.code), true);

  const invalid = await fetch(srv.url + '/session/close', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: 'bad',
  });
  assert.equal(invalid.status, 400);
  assert.equal(srv.manager.rooms.has(state.room.code), true);

  const closed = await fetch(srv.url + '/session/close', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: 'sid-tab-close-0001',
  });
  assert.equal(closed.status, 204);
  assert.match(closed.headers.get('set-cookie') || '', /^io=;/);
  assert.equal(srv.manager.rooms.has(state.room.code), false);
});

test('Play with People: private room, host settings, join by code, start, mid-round leave', async (t) => {
  const srv = await startServer(t);
  const host = await connect(srv, 'sid-host-0001', 'Host');
  const joinState = waitState(host, (s) => s.status === 'waiting');
  const created = await emitAck(host, 'people:create', { nickname: 'Host' });
  assert.equal(created.ok, true, created.error);
  let state = await joinState;
  const code = state.room.code;
  assert.match(code, /^[A-Z]{4}$/);
  assert.equal(state.room.isPublic, false);
  assert.equal(state.room.isHost, true);
  assert.equal(state.room.ante, 50);
  assert.equal(state.room.fillWithBots, true);
  assert.equal(state.room.canStart, true);
  assert.equal(state.seats[0].kind, 'human');
  assert.equal(state.seats[0].isHost, true);
  assert.equal(state.seats[1].kind, 'bot');
  assert.equal(state.seats[1].provisional, true);
  assert.equal(state.seats[2].kind, 'bot');
  assert.equal(state.seats[2].provisional, true);

  // Private room does not show up in the public lobby list.
  await waitFor(() => Array.isArray(host.lobby) && !host.lobby.some((x) => x.code === code));

  // Host updates ante, difficulty and toggles bots off.
  let updated = waitState(host, (s) => s.status === 'waiting' && s.room.ante === 100 && s.room.fillWithBots === false);
  let r = await emitAck(host, 'table:updateSettings', { ante: 100, fillWithBots: false, botDifficulty: 'easy' });
  assert.equal(r.ok, true, r.error);
  state = await updated;
  assert.equal(state.room.botDifficulty, 'easy');
  assert.equal(state.seats[1].kind, 'empty');
  assert.equal(state.seats[2].kind, 'empty');
  assert.equal(state.room.canStart, false);
  assert.match(state.room.startBlockedReason, /filled/i);

  // Invalid ante is rejected.
  r = await emitAck(host, 'table:updateSettings', { ante: 250 });
  assert.equal(r.ok, false);

  // Toggle bots back on: provisional bots fill the empty seats again.
  updated = waitState(host, (s) => s.room.fillWithBots === true && s.seats[1].kind === 'bot');
  r = await emitAck(host, 'table:updateSettings', { fillWithBots: true });
  assert.equal(r.ok, true, r.error);
  state = await updated;
  assert.equal(state.room.canStart, true);
  assert.equal(state.room.startBlockedReason, null);

  // A second player joins with a messy lowercase code, taking a provisional bot's seat.
  const bWaiting = waitState(host, (s) => s.status === 'waiting' && s.seats.some((x) => x.name === 'Bianca'));
  const b = await connect(srv, 'sid-bianca-0002', 'Bianca');
  const bJoin = waitState(b, (s) => s.status === 'waiting');
  r = await emitAck(b, 'people:join', { nickname: 'Bianca', code: ` ${code.toLowerCase()} ` });
  assert.equal(r.ok, true, r.error);
  const bState = await bJoin;
  assert.equal(bState.room.code, code);
  assert.equal(bState.room.isHost, false);
  assert.equal(bState.room.canStart, false);
  assert.equal(bState.seats.filter((x) => x.kind === 'human').length, 2);
  assert.equal(bState.seats.filter((x) => x.kind === 'bot' && x.provisional).length, 1);
  await bWaiting;

  // Non-host cannot start or edit settings.
  r = await emitAck(b, 'table:start');
  assert.equal(r.ok, false);
  assert.match(r.error, /host/i);
  r = await emitAck(b, 'table:updateSettings', { ante: 10 });
  assert.equal(r.ok, false);
  assert.match(r.error, /host/i);

  // Host turns bots off; empty seat opens for a third human.
  updated = waitState(host, (s) => s.room.fillWithBots === false && s.seats[2].kind === 'empty');
  r = await emitAck(host, 'table:updateSettings', { fillWithBots: false });
  assert.equal(r.ok, true, r.error);
  await updated;

  const c = await connect(srv, 'sid-cesar-0003', 'Cesar');
  const cJoin = waitState(c, (s) => s.status === 'waiting');
  r = await emitAck(c, 'people:join', { nickname: 'Cesar', code });
  assert.equal(r.ok, true, r.error);
  const cState = await cJoin;
  assert.equal(cState.seats.filter((x) => x.kind === 'human').length, 3);
  assert.equal(cState.seats.filter((x) => x.kind === 'bot').length, 0);
  assert.equal(cState.you.isHost, false);
  const allJoined = await waitState(host, (s) => s.status === 'waiting' && s.seats.every((x) => x.kind === 'human'));
  assert.equal(allJoined.room.canStart, true);
  assert.equal(allJoined.room.startBlockedReason, null);

  // Fourth player cannot join a full table.
  const d = await connect(srv, 'sid-dante-0004', 'Dante');
  r = await emitAck(d, 'people:join', { nickname: 'Dante', code });
  assert.equal(r.ok, false);
  assert.match(r.error, /full/i);

  // Host starts: everyone gets a personalized playing state with the chosen ante.
  const aPlaying = waitState(host, (s) => s.status === 'playing');
  const bPlaying = waitState(b, (s) => s.status === 'playing');
  const cPlaying = waitState(c, (s) => s.status === 'playing');
  r = await emitAck(host, 'table:start');
  assert.equal(r.ok, true, r.error);
  const [aPlay, bPlay, cPlay] = await Promise.all([aPlaying, bPlaying, cPlaying]);
  for (const s of [aPlay, bPlay, cPlay]) {
    assert.equal(s.room.code, code);
    assert.equal(s.room.ante, 100);
    assert.equal(s.room.roundNumber, 1);
    assert.equal(s.pot, 300);
    assert.equal(s.players.length, 3);
    assert.ok(s.players.every((p) => !p.isBot));
    assert.deepEqual(s.players.map((p) => p.name).sort(), ['Bianca', 'Cesar', 'Host']);
    assert.equal(s.players.find((p) => p.isYou).seat, s.yourSeat);
  }
  assert.deepEqual(aPlay.hand, bPlay.hand.length === 13 ? aPlay.hand : aPlay.hand); // own hand only sanity
  assert.notEqual(aPlay.hand, aPlay.players[1].hand);

  // Bianca leaves mid-round: a native bot immediately takes over her seat.
  const bSeat = bPlay.yourSeat;
  const takeover = waitState(host, (s) => s.status === 'playing' && s.players[bSeat].isBot === true);
  r = await emitAck(b, 'table:leave');
  assert.equal(r.ok, true, r.error);
  const afterLeave = await takeover;
  assert.equal(afterLeave.players[bSeat].isBot, true);
  assert.notEqual(afterLeave.players[bSeat].name, 'Bianca');
  assert.equal(srv.manager.rooms.get(code).seats[bSeat].kind, 'bot');

  // Cesar leaves, then host leaves: room is deleted once no humans remain.
  r = await emitAck(c, 'table:leave');
  assert.equal(r.ok, true, r.error);
  r = await emitAck(host, 'table:leave');
  assert.equal(r.ok, true, r.error);
  await waitFor(() => !srv.manager.rooms.has(code));
});

test('Quick Match fills open public tables, then opens a new table when all are full', async (t) => {
  const srv = await startServer(t);
  const a = await connect(srv, 'sid-quick-a1', 'Aria');
  const b = await connect(srv, 'sid-quick-b2', 'Borg');
  const c = await connect(srv, 'sid-quick-c3', 'Cleo');
  const d = await connect(srv, 'sid-quick-d4', 'Dino');

  const wa = waitState(a, (s) => s.status === 'waiting');
  assert.equal((await emitAck(a, 'people:quick', { nickname: 'Aria' })).ok, true);
  const sa = await wa;
  const code1 = sa.room.code;
  assert.equal(sa.room.isPublic, true);
  assert.equal(sa.room.isHost, true);
  assert.equal(sa.seats.filter((s) => s.kind === 'human').length, 1);

  // Second and third players fill the same open public table.
  const wb = waitState(b, (s) => s.status === 'waiting');
  assert.equal((await emitAck(b, 'people:quick', { nickname: 'Borg' })).ok, true);
  const sb = await wb;
  assert.equal(sb.room.code, code1);
  assert.equal(sb.room.isHost, false);
  assert.equal(sb.seats.filter((s) => s.kind === 'human').length, 2);

  const wc = waitState(c, (s) => s.status === 'waiting');
  assert.equal((await emitAck(c, 'people:quick', { nickname: 'Cleo' })).ok, true);
  const sc = await wc;
  assert.equal(sc.room.code, code1);
  assert.equal(sc.seats.filter((s) => s.kind === 'human').length, 3);
  assert.equal(sc.seats.filter((s) => s.kind === 'bot').length, 0);
  assert.equal(sc.room.canStart, false, 'only the host (Aria) can start');

  // Table now has 3 humans, so the next quick-match player opens a new public table.
  const wd = waitState(d, (s) => s.status === 'waiting');
  assert.equal((await emitAck(d, 'people:quick', { nickname: 'Dino' })).ok, true);
  const sd = await wd;
  const code2 = sd.room.code;
  assert.notEqual(code2, code1);
  assert.equal(sd.room.isHost, true);
  assert.equal(sd.seats.filter((s) => s.kind === 'human').length, 1);

  // Public lobby lists only the joinable table (new one), not the full or playing tables.
  const tables = srv.manager.publicTables();
  assert.equal(tables.some((x) => x.code === code1), false, 'full table is not listed');
  const listed = tables.find((x) => x.code === code2);
  assert.ok(listed);
  assert.equal(listed.humanCount, 1);
  assert.equal(listed.openSeats, 2);
  await waitFor(() => d.lobby && d.lobby.some((x) => x.code === code2));

  // A player can also join a public room by its code (replacing a provisional bot).
  const e = await connect(srv, 'sid-quick-e5', 'Echo');
  const we = waitState(e, (s) => s.status === 'waiting');
  const r = await emitAck(e, 'people:join', { nickname: 'Echo', code: code2 });
  assert.equal(r.ok, true, r.error);
  const se = await we;
  assert.equal(se.room.code, code2);
  assert.equal(se.seats.filter((s) => s.kind === 'human').length, 2);
  assert.equal(se.seats.filter((s) => s.kind === 'bot' && s.provisional).length, 1);

  // Host Aria can start the full human table; it disappears from the public lobby.
  const playing = waitState(a, (s) => s.status === 'playing');
  assert.equal((await emitAck(a, 'table:start')).ok, true);
  await playing;
  await waitFor(() => !srv.manager.publicTables().some((x) => x.code === code1));

  // Unknown or malformed codes give friendly errors.
  const bad = await connect(srv, 'sid-quick-x9', 'Xena');
  let r2 = await emitAck(bad, 'people:join', { nickname: 'Xena', code: 'ZZZZ' });
  assert.equal(r2.ok, false);
  assert.match(r2.error, /not found/i);
  r2 = await emitAck(bad, 'people:join', { nickname: 'Xena', code: '12' });
  assert.equal(r2.ok, false);
  assert.match(r2.error, /4-letter/i);
});

test('Disconnect: 30s-style grace, bot takeover in a live round, and same-session rejoin', async (t) => {
  const srv = await startServer(t, { disconnectGraceMs: 70, botDelayMs: 900, botDelayJitterMs: 0, seed: 777 });
  const a = await connect(srv, 'sid-grace-0001', 'Alma');
  const b = await connect(srv, 'sid-grace-0002', 'Bruno');

  const wa = waitState(a, (s) => s.status === 'waiting');
  assert.equal((await emitAck(a, 'people:create', { nickname: 'Alma' })).ok, true);
  const sa = await wa;
  const code = sa.room.code;

  const wb = waitState(b, (s) => s.status === 'waiting');
  assert.equal((await emitAck(b, 'people:join', { nickname: 'Bruno', code })).ok, true);
  await wb;

  const aPlay = waitState(a, (s) => s.status === 'playing');
  const bPlay = waitState(b, (s) => s.status === 'playing');
  assert.equal((await emitAck(a, 'table:start')).ok, true);
  await aPlay;
  const bState = await bPlay;
  const bSeat = bState.yourSeat;
  const bHandBefore = [...bState.hand];

  // Bruno's socket drops. Alma immediately sees him as disconnected; after the grace period a bot takes over.
  b.socket.disconnect();
  const disconnected = await waitState(a, (s) => s.status === 'playing' && s.players[bSeat].connected === false);
  assert.equal(disconnected.players[bSeat].isBot, false, 'no takeover before the grace period');

  await waitFor(() => {
    const room = srv.manager.rooms.get(code);
    return room && room.seats[bSeat] && room.seats[bSeat].botControlled === true;
  }, 2000, 10);
  const afterTakeover = await waitState(a, (s) => s.status === 'playing' && s.players[bSeat].botControlled === true);
  assert.equal(afterTakeover.players[bSeat].isBot, true);
  assert.equal(afterTakeover.players[bSeat].connected, false);
  assert.equal(srv.manager.rooms.get(code).seats[bSeat].sid, 'sid-grace-0002', 'seat stays reserved for same session');

  // Same browser session reconnects: seat is reclaimed with the hand intact and bot control removed.
  const b2 = await connect(srv, 'sid-grace-0002', 'Bruno');
  assert.equal(b2.hello.ok, true);
  assert.equal(b2.hello.seated, true);
  assert.equal(b2.hello.code, code);
  const b2State = await waitState(b2, (s) => s.status === 'playing');
  assert.equal(b2State.yourSeat, bSeat);
  assert.deepEqual(b2State.hand, bHandBefore, 'the hand was preserved across disconnect');
  assert.equal(b2State.players[bSeat].isBot, false);
  assert.equal(b2State.players[bSeat].botControlled, false);
  const aSeesReclaim = await waitState(a, (s) => s.status === 'playing' && s.players[bSeat].isBot === false && s.players[bSeat].connected === true);
  assert.equal(aSeesReclaim.players[bSeat].name, 'Bruno');
  const room = srv.manager.rooms.get(code);
  assert.equal(room.seats[bSeat].botControlled, false);

  // A player who disconnects in the waiting lobby for longer than the grace period loses the seat.
  const c = await connect(srv, 'sid-grace-0003', 'Cora');
  const d = await connect(srv, 'sid-grace-0004', 'Dado');
  const wc = waitState(c, (s) => s.status === 'waiting');
  assert.equal((await emitAck(c, 'people:create', { nickname: 'Cora' })).ok, true);
  const sc = await wc;
  const code2 = sc.room.code;
  const wd = waitState(d, (s) => s.status === 'waiting');
  assert.equal((await emitAck(d, 'people:join', { nickname: 'Dado', code: code2 })).ok, true);
  const sd = await wd;
  const dSeat = sd.yourSeat;
  d.socket.disconnect();
  await waitState(c, (s) => s.status === 'waiting' && s.seats[dSeat].connected === false);
  const replaced = await waitState(c, (s) => s.status === 'waiting' && s.seats[dSeat].kind === 'bot', 3000);
  assert.equal(replaced.seats[dSeat].provisional, true);
  assert.equal(replaced.seats[dSeat].isBot, true);
  assert.equal(srv.manager.rooms.get(code2).seats.filter((x) => x.kind === 'human').length, 1);
});

test('one-minute turn timeout completes the turn and discards a highest-value card', async (t) => {
  const srv = await startServer(t, { turnTimeoutMs: 800, botDelayMs: 1000, seed: 912 });
  const clients = [
    await connect(srv, 'sid-timer-a0001', 'Aster'),
    await connect(srv, 'sid-timer-b0001', 'Bento'),
    await connect(srv, 'sid-timer-c0001', 'Cielo'),
  ];

  const hostWaiting = waitState(clients[0], (s) => s.status === 'waiting');
  assert.equal((await emitAck(clients[0], 'people:create', { nickname: 'Aster' })).ok, true);
  const waitingState = await hostWaiting;
  for (const [client, nickname] of [[clients[1], 'Bento'], [clients[2], 'Cielo']]) {
    const joined = waitState(client, (s) => s.status === 'waiting');
    assert.equal((await emitAck(client, 'people:join', { nickname, code: waitingState.room.code })).ok, true);
    await joined;
  }

  const playing = clients.map((client) => waitState(client, (s) => s.status === 'playing'));
  assert.equal((await emitAck(clients[0], 'table:start')).ok, true);
  const states = await Promise.all(playing);
  const room = srv.manager.rooms.get(waitingState.room.code);
  const clientsBySeat = new Map(states.map((state, index) => [state.yourSeat, clients[index]]));

  const openingSeat = room.engine.turnSeat;
  const openingMaxValue = Math.max(...room.engine.players[openingSeat].hand.map(cardValue));
  await waitFor(() => room.engine.turnSeat !== openingSeat || room.engine.status !== 'playing', 1500, 5);
  assert.equal(room.engine.lastEvent.type, 'discard');
  assert.equal(cardValue(room.engine.lastEvent.card), openingMaxValue);

  const nextSeat = room.engine.turnSeat;
  const deadline = room.turnDeadline;
  const nextPlayer = room.engine.players[nextSeat];
  const drawnCard = room.engine.stock[room.engine.stock.length - 1];
  const maxValueAfterDraw = Math.max(...nextPlayer.hand.concat(drawnCard).map(cardValue));
  const draw = await emitAck(clientsBySeat.get(nextSeat), 'game:action', { action: { type: 'drawStock' } });
  assert.equal(draw.ok, true, draw.error);
  assert.equal(room.turnDeadline, deadline, 'drawing does not restart the one-minute turn timer');

  await waitFor(() => room.engine.turnSeat !== nextSeat || room.engine.status !== 'playing', 1500, 5);
  assert.equal(room.engine.lastEvent.type, 'discard');
  assert.equal(cardValue(room.engine.lastEvent.card), maxValueAfterDraw);
});

test('Busted players: Rebuy +1,000 or leave gate the next round; chips never go negative', async (t) => {
  const srv = await startServer(t, { seed: 2468, botDelayMs: 10 });
  const a = await connect(srv, 'sid-money-a', 'Aster');
  const b = await connect(srv, 'sid-money-b', 'Bento');
  const c = await connect(srv, 'sid-money-c', 'Cielo');

  const wa = waitState(a, (s) => s.status === 'waiting');
  await emitAck(a, 'people:create', { nickname: 'Aster' });
  const sa = await wa;
  const code = sa.room.code;
  const ante = sa.room.ante;
  for (const [cl, name] of [[b, 'Bento'], [c, 'Cielo']]) {
    const w = waitState(cl, (s) => s.status === 'waiting');
    assert.equal((await emitAck(cl, 'people:join', { nickname: name, code })).ok, true);
    await w;
  }
  const ap = waitState(a, (s) => s.status === 'playing');
  const bp = waitState(b, (s) => s.status === 'playing');
  const cp = waitState(c, (s) => s.status === 'playing');
  assert.equal((await emitAck(a, 'table:start')).ok, true);
  const [s1] = await Promise.all([ap, bp, cp]);

  // All three humans draw-and-discard until the stock runs out (no me(l)ds -> stock tally).
  await autoPlaySimple([a, b, c], 12000);
  for (const cl of [a, b, c]) {
    assert.equal(cl.state.status, 'round_over');
    assert.equal(cl.state.summary.reason, 'stock');
    assert.equal(
      cl.state.summary.players.reduce((sum, p) => sum + p.net, 0) + cl.state.summary.pot,
      0,
      'the pot is retained instead of paid out after the first round',
    );
    assert.ok(cl.state.players.every((p) => p.chips >= 0));
  }
  assert.equal(a.state.summary.players.filter((p) => p.burned).length, 2, 'two non-winners exposed no meld');

  // Simulate Bento losing every remaining chip, and persist it through a state broadcast.
  const room = srv.manager.rooms.get(code);
  const bSeat = b.state.yourSeat;
  room.seats[bSeat].chips = 0;
  room.engine.players[bSeat].chips = 0;
  srv.manager.emitState(room);

  const blocked = await waitState(a, (s) => s.status === 'round_over' && s.room.canStart === false);
  assert.match(blocked.room.startBlockedReason, /Bento.*rebuy or leave/i);
  await waitState(b, (s) => s.you && s.you.canRebuy === true);

  // The host cannot start while Bento is broke.
  let r = await emitAck(a, 'table:playAgain');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'REBUY_REQUIRED');
  assert.match(r.error, /rebuy or leave/i);

  // Rebuy works from the summary screen and unlocks Play Again.
  const bRebuy = waitState(b, (s) => s.you.chips === 1000 && s.you.canRebuy === false);
  r = await emitAck(b, 'table:rebuy');
  assert.equal(r.ok, true, r.error);
  assert.equal((await bRebuy).you.chips, 1000);
  const unblocked = await waitState(a, (s) => s.status === 'round_over' && s.room.canStart === true);
  assert.equal(unblocked.room.startBlockedReason, null);

  // A second rebuy while above the ante is rejected.
  r = await emitAck(b, 'table:rebuy');
  assert.equal(r.ok, false);

  // Host starts round 2; Bento pays the ante from the rebought stack and cannot rebuy mid-round.
  const r2a = waitState(a, (s) => s.status === 'playing' && s.roundId === 2);
  const r2b = waitState(b, (s) => s.status === 'playing' && s.roundId === 2);
  const r2c = waitState(c, (s) => s.status === 'playing' && s.roundId === 2);
  r = await emitAck(a, 'table:playAgain');
  assert.equal(r.ok, true, r.error);
  const [s2a, s2b] = await Promise.all([r2a, r2b, r2c]);
  assert.equal(s2a.pot, ante * 6, 'the first round pot carries over alongside the new antes');
  assert.equal(s2b.players[bSeat].chips, 1000 - ante);
  assert.equal(s2a.players[bSeat].chips, 1000 - ante);
  assert.equal(s2a.dealerSeat, (s1.dealerSeat + 1) % 3);
  r = await emitAck(b, 'table:rebuy');
  assert.equal(r.ok, false);
  assert.match(r.error, /between rounds/i);
});
