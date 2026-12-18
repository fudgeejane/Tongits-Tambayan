'use strict';

const crypto = require('crypto');
const { createRound, applyAction, getPlayerView } = require('./game/engine');
const { chooseBotAction } = require('./game/bot');
const { cardValue, rankOrder, suitOf, SUIT_ORDER } = require('./game/cards');
const { findMeldCombinations, findSapawAdditions } = require('./game/melds');

const ANTES = [10, 50, 100];
const BOT_DIFFICULTIES = ['easy', 'normal'];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // 4-letter codes (no I/O to avoid confusion)
const BOT_NAMES = ['Maya', 'Tito', 'Lola', 'Boy', 'Nena', 'Kiko', 'Rosa', 'Tonyo'];

class RoomError extends Error {
  constructor(message, code = 'ROOM_ERROR') {
    super(message);
    this.name = 'RoomError';
    this.code = code;
  }
}

function cleanNickname(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 16);
  return cleaned.length > 0 ? cleaned : null;
}

function isSeatBotControlled(room, seat) {
  if (!seat) return false;
  if (seat.kind === 'bot') return true;
  return seat.kind === 'human' && !!seat.botControlled;
}

function seatIdentity(seat) {
  if (!seat) return null;
  if (seat.kind === 'human') return `human:${seat.sid}`;
  if (seat.kind === 'bot') return `bot:${seat.seat}:${seat.name}`;
  return null;
}

/**
 * RoomManager owns every table, lobby entry, bot timer and disconnect timer.
 * It has no Socket.IO dependency: the server passes in `emitToSid` and `emitLobby`
 * callbacks, which also makes the manager easy to test.
 */
class RoomManager {
  constructor(options = {}) {
    this.emitToSid = options.emitToSid || (() => {});
    this.emitLobby = options.emitLobby || (() => {});
    this.disconnectGraceMs = options.disconnectGraceMs ?? 30000;
    this.turnTimeoutMs = options.turnTimeoutMs ?? 60000;
    this.botDelayMs = options.botDelayMs ?? 900;
    this.botDelayJitterMs = options.botDelayJitterMs ?? 150;
    this.initialChips = options.initialChips ?? 1000;
    this.rebuyAmount = options.rebuyAmount ?? 1000;
    this.rng = options.rng || Math.random;
    this.rooms = new Map();
    this.dispatchScheduled = options.dispatchScheduled || ((job) => {
      if (job.type === 'bot') this.performBotAction(job.code, job.seat);
      else if (job.type === 'turn') this.performTimedOutTurn(job.code, job.seat, job.roundId);
      else if (job.type === 'disconnect') this.handleDisconnectTimeout(job.code, job.seat, job.sid);
    });
  }

  // -------------------------------------------------------------------------
  // Seat and room factories
  // -------------------------------------------------------------------------

  makeEmptySeat(seat) {
    return {
      seat,
      kind: 'empty',
      sid: null,
      name: '',
      connected: false,
      botControlled: false,
      provisional: false,
      chips: 0,
      joinedAt: null,
      disconnectTimer: null,
      disconnectDeadline: null,
    };
  }

  makeHumanSeat(seat, sid, name) {
    return {
      seat,
      kind: 'human',
      sid,
      name,
      connected: true,
      botControlled: false,
      provisional: false,
      chips: this.initialChips,
      joinedAt: Date.now(),
      disconnectTimer: null,
      disconnectDeadline: null,
    };
  }

  makeBotSeat(seat, name, provisional, difficulty) {
    return {
      seat,
      kind: 'bot',
      sid: null,
      name,
      connected: true,
      botControlled: false,
      provisional: !!provisional,
      chips: this.initialChips,
      joinedAt: Date.now(),
      disconnectTimer: null,
      disconnectDeadline: null,
      difficulty: difficulty || 'normal',
    };
  }

  genCode() {
    for (let attempt = 0; attempt < 200; attempt++) {
      let code = '';
      for (let i = 0; i < 4; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
      if (!this.rooms.has(code)) return code;
    }
    throw new RoomError('Could not allocate a room code. Please try again.');
  }

  createRoom({ mode, isPublic, hostSid, ante = 50, botDifficulty = 'normal', fillWithBots = true }) {
    const code = this.genCode();
    const room = {
      code,
      mode,
      isPublic: !!isPublic,
      hostSid,
      status: 'waiting',
      ante,
      fillWithBots: !!fillWithBots,
      botDifficulty,
      seats: [0, 1, 2].map((seat) => this.makeEmptySeat(seat)),
      engine: null,
      carryoverPot: 0,
      potStreakWinnerKey: null,
      dealerSeat: null,
      roundNumber: 0,
      botTimer: null,
      botDeadline: null,
      turnTimer: null,
      turnTimerGeneration: 0,
      turnTimerSeat: null,
      turnTimerRoundId: null,
      turnDeadline: null,
      botSerial: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.rooms.set(code, room);
    return room;
  }

  findSeatBySid(sid) {
    for (const room of this.rooms.values()) {
      const seat = room.seats.find((s) => s.kind === 'human' && s.sid === sid);
      if (seat) return { room, seat };
    }
    return null;
  }

  assertNotSeated(sid) {
    const existing = this.findSeatBySid(sid);
    if (existing) {
      throw new RoomError('You are already seated at a table. Leave it before joining another.', 'ALREADY_SEATED');
    }
  }

  humanCount(room) {
    return room.seats.filter((s) => s.kind === 'human').length;
  }

  hostSeat(room) {
    const s = room.seats.find((x) => x.kind === 'human' && x.sid === room.hostSid);
    return s ? s.seat : null;
  }

  pickBotName(room) {
    const used = new Set(room.seats.filter((s) => s.name).map((s) => s.name.toLowerCase()));
    const free = BOT_NAMES.find((name) => !used.has(name.toLowerCase()));
    if (free) return free;
    let candidate;
    do {
      candidate = `Bot ${++room.botSerial}`;
    } while (used.has(candidate.toLowerCase()));
    return candidate;
  }

  clearSeatTimer(seat) {
    if (seat.disconnectTimer) {
      clearTimeout(seat.disconnectTimer);
      seat.disconnectTimer = null;
    }
    seat.disconnectDeadline = null;
  }

  clearBotTimer(room) {
    if (room.botTimer) {
      clearTimeout(room.botTimer);
      room.botTimer = null;
    }
    room.botDeadline = null;
  }

  clearTurnTimer(room) {
    if (room.turnTimer) {
      clearTimeout(room.turnTimer);
      room.turnTimer = null;
    }
    room.turnTimerGeneration += 1;
    room.turnTimerSeat = null;
    room.turnTimerRoundId = null;
    room.turnDeadline = null;
  }

  // -------------------------------------------------------------------------
  // Views and broadcasts
  // -------------------------------------------------------------------------

  canRebuy(room, seat) {
    return seat.kind === 'human' && room.status !== 'playing' && seat.chips < room.ante;
  }

  startBlockedReason(room) {
    if (room.status === 'playing') return 'A round is in progress.';
    const emptySeats = room.seats.filter((s) => s.kind === 'empty').length;
    if (emptySeats > 0 && !room.fillWithBots) return 'Waiting for all 3 seats to be filled.';
    const broke = room.seats.find((s) => s.kind === 'human' && !s.botControlled && s.chips < room.ante);
    if (broke) return `${broke.name} needs to rebuy or leave before the next round.`;
    return null;
  }

  roomMeta(room, seat) {
    const isHost = seat.kind === 'human' && seat.sid === room.hostSid;
    const blocked = this.startBlockedReason(room);
    const potStreakWinner = room.potStreakWinnerKey === null
      ? null
      : room.seats.find((player) => seatIdentity(player) === room.potStreakWinnerKey);
    return {
      code: room.code,
      isPublic: room.isPublic,
      mode: room.mode,
      status: room.status,
      hostSeat: this.hostSeat(room),
      isHost,
      ante: room.ante,
      fillWithBots: room.fillWithBots,
      botDifficulty: room.botDifficulty,
      allowedAntes: [...ANTES],
      rebuyAmount: this.rebuyAmount,
      canRebuy: this.canRebuy(room, seat),
      canStart: isHost && blocked === null && (room.status === 'waiting' || room.status === 'round_over'),
      startBlockedReason: blocked,
      roundNumber: room.roundNumber,
      potStreakSeat: potStreakWinner ? potStreakWinner.seat : null,
      maxPlayers: 3,
    };
  }

  buildView(room, seat) {
    const roomInfo = this.roomMeta(room, seat);
    if (room.status === 'waiting' || !room.engine) {
      return {
        status: 'waiting',
        room: roomInfo,
        yourSeat: seat.seat,
        seats: room.seats.map((s) => ({
          seat: s.seat,
          kind: s.kind,
          name: s.name,
          isBot: s.kind === 'bot' || !!s.botControlled,
          isHost: s.kind === 'human' && s.sid === room.hostSid,
          isYou: s.seat === seat.seat,
          connected: s.kind === 'human' ? !!s.connected : true,
          provisional: !!s.provisional,
          botControlled: !!s.botControlled,
          chips: s.chips,
        })),
        you: { seat: seat.seat, isHost: roomInfo.isHost, chips: seat.chips, canRebuy: roomInfo.canRebuy },
      };
    }

    const view = getPlayerView(room.engine, seat.seat);
    view.chips = seat.chips;
    view.turnDeadline = room.turnDeadline;
    view.room = roomInfo;
    view.yourSeat = seat.seat;
    view.you = { seat: seat.seat, isHost: roomInfo.isHost, chips: seat.chips, canRebuy: roomInfo.canRebuy };
    for (const p of view.players) {
      const rs = room.seats[p.seat];
      if (!rs) continue;
      p.name = rs.name;
      p.chips = rs.chips;
      p.isBot = isSeatBotControlled(room, rs);
      p.connected = rs.kind === 'human' ? !!rs.connected : true;
      p.botControlled = rs.kind === 'human' && !!rs.botControlled;
      p.isHost = rs.kind === 'human' && rs.sid === room.hostSid;
      p.isYou = rs.seat === seat.seat;
    }
    return view;
  }

  emitState(room) {
    if (!this.rooms.has(room.code)) return;
    room.updatedAt = Date.now();
    for (const seat of room.seats) {
      if (seat.kind !== 'human' || !seat.sid) continue;
      this.emitToSid(seat.sid, 'table:state', this.buildView(room, seat));
    }
  }

  publicTables() {
    const list = [];
    for (const room of this.rooms.values()) {
      if (!room.isPublic || room.status !== 'waiting') continue;
      const humans = this.humanCount(room);
      if (humans >= 3) continue;
      const hostSeat = room.seats.find((s) => s.kind === 'human' && s.sid === room.hostSid);
      list.push({
        code: room.code,
        hostName: hostSeat ? hostSeat.name : 'Player',
        humanCount: humans,
        openSeats: 3 - humans,
        ante: room.ante,
        fillWithBots: room.fillWithBots,
        botDifficulty: room.botDifficulty,
        createdAt: room.createdAt,
      });
    }
    list.sort((a, b) => b.humanCount - a.humanCount || a.createdAt - b.createdAt);
    return list;
  }

  broadcastLobby() {
    this.emitLobby(this.publicTables());
  }

  broadcastLobbyIfListed(room) {
    if (room.isPublic) this.broadcastLobby();
  }

  // -------------------------------------------------------------------------
  // Session attach / disconnect
  // -------------------------------------------------------------------------

  /** Reattach a browser session to its seat (used on connect / page reload). */
  attach(sid) {
    const found = this.findSeatBySid(sid);
    if (!found) return { seated: false };
    const { room, seat } = found;
    this.clearSeatTimer(seat);
    seat.connected = true;
    if (seat.botControlled) {
      // The human is back: take the seat back from the takeover bot.
      seat.botControlled = false;
      this.syncEngineSeatMeta(room, seat);
    }
    this.emitState(room);
    this.scheduleBots(room); // cancels any pending bot action for this seat
    return { seated: true, code: room.code };
  }

  handleDisconnect(sid) {
    const found = this.findSeatBySid(sid);
    if (!found) return;
    const { room, seat } = found;
    seat.connected = false;
    this.clearSeatTimer(seat);
    const code = room.code;
    const seatNum = seat.seat;
    const deadline = Date.now() + this.disconnectGraceMs;
    seat.disconnectDeadline = deadline;
    seat.disconnectTimer = setTimeout(() => {
      seat.disconnectTimer = null;
      this.dispatchScheduled({ type: 'disconnect', code, seat: seatNum, sid, deadline });
    }, Math.max(0, deadline - Date.now()));
    this.emitState(room);
    this.syncLobbyIfPublicWaiting(room);
  }

  syncLobbyIfPublicWaiting(room) {
    if (room.isPublic && room.status === 'waiting') this.broadcastLobby();
  }

  handleDisconnectTimeout(code, seatNum, sid) {
    const room = this.rooms.get(code);
    if (!room) return;
    const seat = room.seats[seatNum];
    if (!seat || seat.kind !== 'human' || seat.sid !== sid || seat.connected) return;
    seat.disconnectTimer = null;
    seat.disconnectDeadline = null;

    if (room.status === 'waiting') {
      // In the lobby, a player who never came back simply loses their seat.
      const others = room.seats.filter((s) => s.kind === 'human' && s.sid !== sid);
      if (others.length === 0) {
        this.deleteRoom(room);
        return;
      }
      room.seats[seat.seat] = room.fillWithBots
        ? this.makeBotSeat(seat.seat, this.pickBotName(room), true, room.botDifficulty)
        : this.makeEmptySeat(seat.seat);
      this.ensureHost(room);
      this.emitState(room);
      this.broadcastLobbyIfListed(room);
      return;
    }

    // In a live game or at the round summary: a bot takes over the seat after the grace period.
    seat.botControlled = true;
    this.syncEngineSeatMeta(room, seat);
    if (room.hostSid === sid) this.ensureHost(room);
    this.emitState(room);
    this.scheduleBots(room);
  }

  /** Make sure the host is a present, connected human when possible. */
  ensureHost(room) {
    const current = room.seats.find((s) => s.kind === 'human' && s.sid === room.hostSid);
    const currentValid = !!current && (room.status === 'waiting' ? current.connected : current.connected && !current.botControlled);
    if (currentValid) return;
    const others = room.seats.filter((s) => s.kind === 'human' && s.sid && s.sid !== room.hostSid);
    const pick = others.find((s) => s.connected && !s.botControlled) || others.find((s) => s.connected) || others[0];
    if (pick) room.hostSid = pick.sid;
  }

  syncEngineSeatMeta(room, seat) {
    const engine = room.engine;
    if (!engine) return;
    const ep = engine.players[seat.seat];
    if (ep) {
      ep.name = seat.name;
      ep.isBot = isSeatBotControlled(room, seat);
    }
    if (engine.roundSummary) {
      const sp = engine.roundSummary.players[seat.seat];
      if (sp) {
        sp.name = seat.name;
        sp.isBot = isSeatBotControlled(room, seat);
      }
    }
  }

  syncSeatsFromEngine(room) {
    const engine = room.engine;
    if (!engine) return;
    for (const seat of room.seats) {
      const ep = engine.players[seat.seat];
      if (!ep) continue;
      seat.chips = ep.chips;
      ep.name = seat.name;
      ep.isBot = isSeatBotControlled(room, seat);
      if (engine.roundSummary) {
        const sp = engine.roundSummary.players[seat.seat];
        if (sp) {
          sp.name = seat.name;
          sp.isBot = ep.isBot;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Lobby creation / joining / settings
  // -------------------------------------------------------------------------

  fillProvisionalBots(room) {
    for (let i = 0; i < room.seats.length; i++) {
      if (room.seats[i].kind === 'empty') {
        room.seats[i] = this.makeBotSeat(i, this.pickBotName(room), true, room.botDifficulty);
      }
    }
  }

  removeProvisionalBots(room) {
    for (let i = 0; i < room.seats.length; i++) {
      if (room.seats[i].kind === 'bot' && room.seats[i].provisional) {
        room.seats[i] = this.makeEmptySeat(i);
      }
    }
  }

  createBotGame({ sid, nickname, ante = 50, difficulty = 'normal' }) {
    this.assertNotSeated(sid);
    const name = cleanNickname(nickname);
    if (!name) throw new RoomError('Please enter a nickname (1–16 characters).', 'BAD_NICKNAME');
    if (!ANTES.includes(Number(ante))) throw new RoomError('Ante must be 10, 50 or 100.');
    if (!BOT_DIFFICULTIES.includes(difficulty)) throw new RoomError('Unknown bot difficulty.');
    const room = this.createRoom({
      mode: 'bots',
      isPublic: false,
      hostSid: sid,
      ante: Number(ante),
      botDifficulty: difficulty,
      fillWithBots: true,
    });
    room.seats[0] = this.makeHumanSeat(0, sid, name);
    for (const n of [1, 2]) {
      room.seats[n] = this.makeBotSeat(n, this.pickBotName(room), false, difficulty);
    }
    this.startRound(room, sid);
    return room;
  }

  createPeopleRoom({ sid, nickname, isPublic = false }) {
    this.assertNotSeated(sid);
    const name = cleanNickname(nickname);
    if (!name) throw new RoomError('Please enter a nickname (1–16 characters).', 'BAD_NICKNAME');
    const room = this.createRoom({
      mode: 'people',
      isPublic: !!isPublic,
      hostSid: sid,
      ante: 50,
      botDifficulty: 'normal',
      fillWithBots: true,
    });
    room.seats[0] = this.makeHumanSeat(0, sid, name);
    this.fillProvisionalBots(room);
    this.emitState(room);
    this.broadcastLobbyIfListed(room);
    return room;
  }

  inviteHuman(room, sid, name) {
    if (room.status !== 'waiting') throw new RoomError('That game is already in progress.');
    if (this.humanCount(room) >= 3) throw new RoomError('That table is full (3 players).', 'TABLE_FULL');
    const target =
      room.seats.find((s) => s.kind === 'bot' && s.provisional) ||
      room.seats.find((s) => s.kind === 'empty');
    if (!target) throw new RoomError('That table is full (3 players).', 'TABLE_FULL');
    room.seats[target.seat] = this.makeHumanSeat(target.seat, sid, name);
    if (room.fillWithBots) this.fillProvisionalBots(room);
    this.emitState(room);
    this.broadcastLobbyIfListed(room);
  }

  quickMatch({ sid, nickname }) {
    this.assertNotSeated(sid);
    const name = cleanNickname(nickname);
    if (!name) throw new RoomError('Please enter a nickname (1–16 characters).', 'BAD_NICKNAME');

    const candidates = [...this.rooms.values()].filter(
      (r) => r.isPublic && r.status === 'waiting' && this.humanCount(r) < 3,
    );
    candidates.sort((a, b) => this.humanCount(b) - this.humanCount(a) || a.createdAt - b.createdAt);
    if (candidates.length > 0) {
      const room = candidates[0];
      this.inviteHuman(room, sid, name);
      return room;
    }

    const room = this.createRoom({
      mode: 'people',
      isPublic: true,
      hostSid: sid,
      ante: 50,
      botDifficulty: 'normal',
      fillWithBots: true,
    });
    room.seats[0] = this.makeHumanSeat(0, sid, name);
    this.fillProvisionalBots(room);
    this.emitState(room);
    this.broadcastLobbyIfListed(room);
    return room;
  }

  joinByCode({ sid, nickname, code }) {
    const name = cleanNickname(nickname);
    if (!name) throw new RoomError('Please enter a nickname (1–16 characters).', 'BAD_NICKNAME');
    const normalized = String(code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    if (normalized.length !== 4) throw new RoomError('Enter a valid 4-letter room code.', 'BAD_CODE');
    const room = this.rooms.get(normalized);
    if (!room) throw new RoomError(`Room ${normalized} was not found.`, 'ROOM_NOT_FOUND');

    const existing = this.findSeatBySid(sid);
    if (existing) {
      if (existing.room === room) {
        this.emitState(room);
        return room;
      }
      throw new RoomError('You are already seated at another table.', 'ALREADY_SEATED');
    }
    this.inviteHuman(room, sid, name);
    return room;
  }

  updateSettings(sid, patch = {}) {
    const found = this.findSeatBySid(sid);
    if (!found) throw new RoomError('You are not at a table.');
    const { room } = found;
    if (room.hostSid !== sid) throw new RoomError('Only the host can change table settings.', 'NOT_HOST');
    if (room.status !== 'waiting') throw new RoomError('Settings can only be changed in the lobby.');
    if (patch.ante !== undefined) {
      const ante = Number(patch.ante);
      if (!ANTES.includes(ante)) throw new RoomError('Ante must be 10, 50 or 100.');
      room.ante = ante;
    }
    if (patch.botDifficulty !== undefined) {
      if (!BOT_DIFFICULTIES.includes(patch.botDifficulty)) throw new RoomError('Unknown bot difficulty.');
      room.botDifficulty = patch.botDifficulty;
      for (const s of room.seats) if (s.kind === 'bot') s.difficulty = patch.botDifficulty;
    }
    if (patch.fillWithBots !== undefined) {
      room.fillWithBots = !!patch.fillWithBots;
      if (room.fillWithBots) this.fillProvisionalBots(room);
      else this.removeProvisionalBots(room);
    }
    this.emitState(room);
    this.broadcastLobbyIfListed(room);
    return room;
  }

  start(sid) {
    const found = this.findSeatBySid(sid);
    if (!found) throw new RoomError('You are not at a table.');
    const { room } = found;
    if (room.hostSid !== sid) throw new RoomError('Only the host can start the round.', 'NOT_HOST');
    if (room.status !== 'waiting') throw new RoomError('The round has already started.');
    this.startRound(room, sid);
    return room;
  }

  playAgain(sid) {
    const found = this.findSeatBySid(sid);
    if (!found) throw new RoomError('You are not at a table.');
    const { room } = found;
    if (room.hostSid !== sid) throw new RoomError('Only the host can start the next round.', 'NOT_HOST');
    if (room.status !== 'round_over') throw new RoomError('There is no finished round to replay.');
    this.startRound(room, sid);
    return room;
  }

  startRound(room, bySid) {
    if (bySid !== room.hostSid) throw new RoomError('Only the host can start the round.', 'NOT_HOST');
    if (room.status === 'playing') throw new RoomError('A round is already in progress.');

    const wasWaiting = room.status === 'waiting';

    // Fill any empty seats with bots when the host allows it.
    if (room.fillWithBots) {
      for (let i = 0; i < room.seats.length; i++) {
        if (room.seats[i].kind === 'empty') {
          room.seats[i] = this.makeBotSeat(i, this.pickBotName(room), false, room.botDifficulty);
        }
      }
    }
    if (room.seats.some((s) => s.kind === 'empty')) {
      throw new RoomError('All 3 seats must be filled before starting.', 'SEATS_OPEN');
    }

    // A connected human who cannot cover the ante must rebuy or leave first.
    const broke = room.seats.find((s) => s.kind === 'human' && !s.botControlled && s.chips < room.ante);
    if (broke) {
      throw new RoomError(`${broke.name} needs to rebuy or leave before the next round.`, 'REBUY_REQUIRED');
    }

    // Bots (including bot-controlled disconnected seats) auto-rebuy +1,000 when short.
    for (const seat of room.seats) {
      if (isSeatBotControlled(room, seat)) {
        while (seat.chips < room.ante) seat.chips += this.rebuyAmount;
      }
      if (seat.kind === 'bot') seat.provisional = false;
    }

    const dealerSeat = room.dealerSeat === null ? Math.floor(this.rng() * 3) % 3 : (room.dealerSeat + 1) % 3;
    const roundNumber = room.roundNumber + 1;
    const players = room.seats.map((s) => ({
      seat: s.seat,
      name: s.name,
      isBot: isSeatBotControlled(room, s),
      chips: s.chips,
    }));
    let previousWinnerSeat = null;
    if (room.potStreakWinnerKey !== null) {
      const previousWinner = room.seats.find((seat) => seatIdentity(seat) === room.potStreakWinnerKey);
      if (previousWinner) previousWinnerSeat = previousWinner.seat;
      else room.potStreakWinnerKey = null;
    }

    // createRound validates everything before the round is committed.
    const engine = createRound({
      ante: room.ante,
      dealerSeat,
      players,
      roundId: roundNumber,
      carryoverPot: room.carryoverPot,
      previousWinnerSeat,
      rng: this.rng,
    });

    this.clearBotTimer(room);
    this.clearTurnTimer(room);
    room.dealerSeat = dealerSeat;
    room.roundNumber = roundNumber;
    room.engine = engine;
    room.status = 'playing';
    this.syncSeatsFromEngine(room); // chips are now after the ante
    this.scheduleBots(room);
    this.emitState(room);
    if (wasWaiting) this.broadcastLobby(); // the room is no longer listed as joinable
  }

  rebuy(sid) {
    const found = this.findSeatBySid(sid);
    if (!found) throw new RoomError('You are not at a table.');
    const { room, seat } = found;
    if (room.status === 'playing') throw new RoomError('You can only rebuy between rounds.');
    if (seat.chips >= room.ante) throw new RoomError('You still have enough chips to cover the ante.');
    seat.chips += this.rebuyAmount;
    if (room.engine) {
      const ep = room.engine.players[seat.seat];
      if (ep) ep.chips = seat.chips;
    }
    this.emitState(room);
    this.syncLobbyIfPublicWaiting(room);
    return room;
  }

  // -------------------------------------------------------------------------
  // Leaving, playing, bot turns
  // -------------------------------------------------------------------------

  convertSeatToNativeBot(room, seat, freshChips) {
    const botName = this.pickBotName(room);
    let chips = this.initialChips;
    if (!freshChips) {
      const ep = room.engine && room.engine.players[seat.seat];
      chips = ep ? ep.chips : (seat.chips || this.initialChips);
    }
    const newSeat = this.makeBotSeat(seat.seat, botName, false, room.botDifficulty);
    newSeat.chips = chips;
    room.seats[seat.seat] = newSeat;
    this.syncEngineSeatMeta(room, newSeat);
    return newSeat;
  }

  /** Explicit "Leave table" by a player (not a temporary disconnect). */
  leave(sid) {
    const found = this.findSeatBySid(sid);
    if (!found) return;
    const { room, seat } = found;
    this.clearSeatTimer(seat);
    const remainingHumans = room.seats.filter((s) => s.kind === 'human' && s.sid !== sid);
    if (remainingHumans.length === 0) {
      this.deleteRoom(room);
      return;
    }

    if (room.status === 'playing') {
      // Mid-round: a native bot immediately takes over the seat for the rest of the round.
      this.convertSeatToNativeBot(room, seat, false);
      this.ensureHost(room);
      this.emitState(room);
      this.scheduleBots(room);
      return;
    }

    if (room.status === 'waiting') {
      room.seats[seat.seat] = room.fillWithBots
        ? this.makeBotSeat(seat.seat, this.pickBotName(room), true, room.botDifficulty)
        : this.makeEmptySeat(seat.seat);
      this.ensureHost(room);
      this.emitState(room);
      this.broadcastLobbyIfListed(room);
      return;
    }

    // Round-over summary screen.
    if (room.fillWithBots) {
      // Replace with a fresh native bot so the host can immediately play again.
      this.convertSeatToNativeBot(room, seat, true);
      this.ensureHost(room);
      this.emitState(room);
    } else {
      // No bot fill allowed: return to the lobby so a new human can take the open seat.
      room.seats[seat.seat] = this.makeEmptySeat(seat.seat);
      room.status = 'waiting';
      room.engine = null;
      this.clearBotTimer(room);
      this.ensureHost(room);
      this.emitState(room);
      this.broadcastLobbyIfListed(room);
    }
  }

  act(sid, action) {
    const found = this.findSeatBySid(sid);
    if (!found) throw new RoomError('You are not at a table.');
    const { room, seat } = found;
    if (room.status !== 'playing' || !room.engine || room.engine.status !== 'playing') {
      throw new RoomError('The round is not in progress.');
    }
    if (seat.botControlled) throw new RoomError('Your seat is currently being played by a bot.');
    applyAction(room.engine, seat.seat, action);
    this.afterEngineAction(room);
    return room;
  }

  afterEngineAction(room) {
    if (room.engine.status === 'round_over') {
      room.status = 'round_over';
      room.carryoverPot = room.engine.pot;
      const winners = room.engine.roundSummary.winners;
      room.potStreakWinnerKey = winners.length === 1
        ? seatIdentity(room.seats[winners[0]])
        : null;
      this.clearBotTimer(room);
      this.clearTurnTimer(room);
      this.syncSeatsFromEngine(room);
      this.emitState(room);
      return;
    }
    this.scheduleBots(room);
    this.emitState(room);
  }

  scheduleBots(room) {
    this.clearBotTimer(room);
    const engine = room.engine;
    this.syncTurnTimer(room);
    if (!engine || room.status !== 'playing' || engine.status !== 'playing') return;

    let botSeat = null;
    if (engine.phase === 'draw_response' && engine.drawChallenge) {
      const pending = engine.drawChallenge.pending || [];
      botSeat = pending.find((s) => isSeatBotControlled(room, room.seats[s]));
      if (botSeat === undefined) botSeat = null;
    } else if (engine.phase === 'awaiting_draw' || engine.phase === 'awaiting_discard') {
      const t = engine.turnSeat;
      if (isSeatBotControlled(room, room.seats[t])) botSeat = t;
    }
    if (botSeat === null) return;

    const jitter = this.botDelayJitterMs > 0 ? Math.floor(this.rng() * (this.botDelayJitterMs + 1)) : 0;
    const delay = Math.max(0, this.botDelayMs + jitter);
    const code = room.code;
    const deadline = Date.now() + delay;
    room.botDeadline = deadline;
    room.botTimer = setTimeout(() => {
      room.botTimer = null;
      this.dispatchScheduled({ type: 'bot', code, seat: botSeat, deadline });
    }, Math.max(0, deadline - Date.now()));
  }

  syncTurnTimer(room) {
    const engine = room.engine;
    if (
      !engine ||
      room.status !== 'playing' ||
      engine.status !== 'playing' ||
      !['awaiting_draw', 'awaiting_discard'].includes(engine.phase)
    ) {
      this.clearTurnTimer(room);
      return;
    }
    if (room.turnTimer && room.turnTimerSeat === engine.turnSeat && room.turnTimerRoundId === engine.roundId) return;

    this.clearTurnTimer(room);
    const seat = engine.turnSeat;
    const roundId = engine.roundId;
    const code = room.code;
    const generation = room.turnTimerGeneration;
    room.turnTimerSeat = seat;
    room.turnTimerRoundId = roundId;
    room.turnDeadline = Date.now() + this.turnTimeoutMs;
    const deadline = room.turnDeadline;
    room.turnTimer = setTimeout(() => {
      if (room.turnTimerGeneration !== generation) return;
      room.turnTimer = null;
      this.dispatchScheduled({ type: 'turn', code, seat, roundId, deadline });
    }, Math.max(0, deadline - Date.now()));
  }

  exportState() {
    return {
      rooms: [...this.rooms.values()].map((room) => ({
        ...room,
        botTimer: null,
        turnTimer: null,
        seats: room.seats.map((seat) => ({ ...seat, disconnectTimer: null })),
      })),
    };
  }

  restoreState(snapshot) {
    this.destroy();
    for (const savedRoom of snapshot && Array.isArray(snapshot.rooms) ? snapshot.rooms : []) {
      const room = {
        ...savedRoom,
        botTimer: null,
        turnTimer: null,
        seats: savedRoom.seats.map((seat) => ({ ...seat, disconnectTimer: null })),
      };
      this.rooms.set(room.code, room);
    }
    this.resumeTimers();
  }

  resumeTimers() {
    for (const room of this.rooms.values()) {
      if (Number.isFinite(room.botDeadline) && !room.botTimer) {
        const engine = room.engine;
        const seat = engine && engine.phase === 'draw_response' && engine.drawChallenge
          ? (engine.drawChallenge.pending || []).find((s) => isSeatBotControlled(room, room.seats[s]))
          : engine && isSeatBotControlled(room, room.seats[engine.turnSeat])
            ? engine.turnSeat
            : null;
        if (seat !== null && seat !== undefined) {
          const code = room.code;
          const deadline = room.botDeadline;
          room.botTimer = setTimeout(() => {
            room.botTimer = null;
            this.dispatchScheduled({ type: 'bot', code, seat, deadline });
          }, Math.max(0, deadline - Date.now()));
        }
      }

      for (const seat of room.seats) {
        if (!Number.isFinite(seat.disconnectDeadline) || seat.disconnectTimer) continue;
        const code = room.code;
        const seatNum = seat.seat;
        const sid = seat.sid;
        const deadline = seat.disconnectDeadline;
        seat.disconnectTimer = setTimeout(() => {
          seat.disconnectTimer = null;
          this.dispatchScheduled({ type: 'disconnect', code, seat: seatNum, sid, deadline });
        }, Math.max(0, deadline - Date.now()));
      }

      if (Number.isFinite(room.turnDeadline) && !room.turnTimer) {
        const code = room.code;
        const seat = room.turnTimerSeat;
        const roundId = room.turnTimerRoundId;
        const deadline = room.turnDeadline;
        const generation = room.turnTimerGeneration;
        room.turnTimer = setTimeout(() => {
          if (room.turnTimerGeneration !== generation) return;
          room.turnTimer = null;
          this.dispatchScheduled({ type: 'turn', code, seat, roundId, deadline });
        }, Math.max(0, deadline - Date.now()));
      }
    }
  }

  performScheduled(job) {
    const room = this.rooms.get(job.code);
    if (!room) return;

    if (job.type === 'bot') {
      if (room.botDeadline !== job.deadline) return;
      this.clearBotTimer(room);
      this.performBotAction(job.code, job.seat);
    } else if (job.type === 'turn') {
      if (room.turnDeadline !== job.deadline || room.turnTimerSeat !== job.seat ||
          room.turnTimerRoundId !== job.roundId) return;
      this.clearTurnTimer(room);
      this.performTimedOutTurn(job.code, job.seat, job.roundId);
    } else if (job.type === 'disconnect') {
      const seat = room.seats[job.seat];
      if (!seat || seat.disconnectDeadline !== job.deadline) return;
      seat.disconnectTimer = null;
      this.handleDisconnectTimeout(job.code, job.seat, job.sid);
    }
  }

  performTimedOutTurn(code, seatNum, roundId) {
    const room = this.rooms.get(code);
    if (!room || room.status !== 'playing' || !room.engine || room.engine.status !== 'playing') return;
    const engine = room.engine;
    if (engine.roundId !== roundId || engine.turnSeat !== seatNum) return;

    try {
      if (engine.phase === 'awaiting_draw') {
        applyAction(engine, seatNum, { type: 'drawStock' });
      }
      if (engine.status !== 'playing') {
        this.afterEngineAction(room);
        return;
      }
      if (engine.phase !== 'awaiting_discard') return;

      const player = engine.players[seatNum];
      if (engine.mustMeldCard) {
        const requiredMeld = findMeldCombinations(player.hand)
          .find((cards) => cards.includes(engine.mustMeldCard));
        if (requiredMeld) {
          applyAction(engine, seatNum, { type: 'meld', cards: requiredMeld });
        } else {
          let sapaw = null;
          for (const meld of engine.melds) {
            const additions = findSapawAdditions(meld, player.hand, engine.mustMeldCard);
            if (additions.length) {
              sapaw = { type: 'sapaw', meldId: meld.id, cards: additions[0] };
              break;
            }
          }
          if (!sapaw) throw new Error('Timed-out turn could not satisfy the required discard meld.');
          applyAction(engine, seatNum, sapaw);
        }
      }
      if (engine.status !== 'playing') {
        this.afterEngineAction(room);
        return;
      }

      const currentPlayer = engine.players[seatNum];
      const highestCard = [...currentPlayer.hand].sort((a, b) =>
        cardValue(b) - cardValue(a) ||
        rankOrder(b) - rankOrder(a) ||
        SUIT_ORDER[suitOf(b)] - SUIT_ORDER[suitOf(a)],
      )[0];
      if (!highestCard) throw new Error('Timed-out turn has no card available to discard.');
      applyAction(engine, seatNum, { type: 'discard', card: highestCard });
      this.afterEngineAction(room);
    } catch (err) {
      console.error(`Timed-out turn failed in room ${code}:`, err);
      this.scheduleBots(room);
      this.emitState(room);
    }
  }

  performBotAction(code, seatNum) {
    const room = this.rooms.get(code);
    if (!room || room.status !== 'playing' || !room.engine || room.engine.status !== 'playing') return;
    const seat = room.seats[seatNum];
    if (!isSeatBotControlled(room, seat)) {
      this.scheduleBots(room); // the human reclaimed this seat before the timer fired
      return;
    }
    const engine = room.engine;
    if (engine.phase === 'draw_response') {
      if (!engine.drawChallenge || !engine.drawChallenge.pending.includes(seatNum)) {
        this.scheduleBots(room);
        return;
      }
    } else if (engine.turnSeat !== seatNum) {
      this.scheduleBots(room);
      return;
    }

    let action;
    try {
      action = chooseBotAction(engine, seatNum, room.botDifficulty);
    } catch (err) {
      console.error(`Bot decision failed in room ${code}:`, err);
      return;
    }
    if (!action) return;

    try {
      applyAction(engine, seatNum, action);
    } catch (err) {
      console.error(`Bot action failed in room ${code}:`, err, action);
      return;
    }
    this.afterEngineAction(room);
  }

  deleteRoom(room) {
    const wasListed = room.isPublic && room.status === 'waiting';
    this.clearBotTimer(room);
    this.clearTurnTimer(room);
    for (const s of room.seats) this.clearSeatTimer(s);
    this.rooms.delete(room.code);
    if (wasListed) this.broadcastLobby();
  }

  /** Cancel every timer (used on graceful shutdown and in tests). */
  destroy() {
    for (const room of this.rooms.values()) {
      this.clearBotTimer(room);
      this.clearTurnTimer(room);
      for (const s of room.seats) this.clearSeatTimer(s);
    }
    this.rooms.clear();
  }
}

module.exports = { RoomManager, RoomError, cleanNickname, ANTES, BOT_DIFFICULTIES, isSeatBotControlled };
