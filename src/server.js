'use strict';

const express = require('express');
const http = require('http');
const path = require('path');
const { randomUUID } = require('crypto');
const { Server } = require('socket.io');
const { RoomManager, RoomError, cleanNickname } = require('./rooms');
const { GameError } = require('./game/engine');

/**
 * Create the Express + Socket.IO server. Exported as a factory so tests can start it
 * on an ephemeral port with a short disconnect grace period and fast bot delays.
 */
function createTongitsServer(options = {}) {
  const app = express();
  app.disable('x-powered-by');
  const server = http.createServer(app);
  const socketOptions = {
    serveClient: true,
    pingInterval: 25000,
    pingTimeout: 20000,
    cookie: false,
    path: options.socketPath || '/api/index/socket.io',
  };
  if (options.websocketOnly) socketOptions.transports = ['websocket'];
  const io = new Server(server, socketOptions);
  let redisReady;
  function ensureRedis() {
    if (!redisReady) {
      redisReady = Promise.resolve()
        .then(() => options.initializeRedis ? options.initializeRedis(io) : undefined)
        .catch((err) => {
          redisReady = null;
          throw err;
        });
    }
    return redisReady;
  }
  if (options.redisClient) {
    io.use((_socket, next) => {
      ensureRedis().then(() => next(), next);
    });
  }

  const publicDir = path.join(__dirname, '..', 'public');
  app.use('/assets', express.static(path.join(__dirname, '..', 'assets')));
  app.use(express.static(publicDir));

  app.get('/health', async (_req, res) => {
    try {
      await withSharedState(() => res.json({ ok: true, service: 'tongits', tables: manager.rooms.size }));
    } catch (err) {
      console.error('[health]', err);
      if (!res.headersSent) res.status(503).json({ ok: false, error: 'Game service is unavailable.' });
    }
  });
  // Short share links: /r/ABCD -> /?room=ABCD (the landing page opens the join panel).
  app.get('/r/:code', (req, res) => {
    const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    res.redirect('/?room=' + encodeURIComponent(code));
  });
  app.get(['/room/:code', '/join/:code'], (req, res) => {
    const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    res.redirect('/?room=' + encodeURIComponent(code));
  });

  const redisClient = options.redisClient;
  const statePrefix = options.statePrefix || 'tongits';
  const stateKey = `${statePrefix}:rooms:v1`;
  const lockKey = `${statePrefix}:rooms:lock:v1`;

  let manager;
  let closing = false;
  async function withSharedState(action) {
    if (closing) return;
    if (!redisClient) return action();
    await ensureRedis();

    const token = randomUUID();
    const lockDeadline = Date.now() + 7500;
    let locked = false;
    while (!locked && Date.now() < lockDeadline) {
      locked = (await redisClient.set(lockKey, token, { NX: true, PX: 30000 })) === 'OK';
      if (!locked) await new Promise((resolve) => setTimeout(resolve, 30));
    }
    if (!locked) throw new Error('Game state is busy. Please retry your action.');

    let restored = false;
    try {
      const saved = await redisClient.get(stateKey);
      manager.restoreState(saved ? JSON.parse(saved) : { rooms: [] });
      restored = true;
      return await action();
    } finally {
      try {
        if (restored) {
          await redisClient.set(stateKey, JSON.stringify(manager.exportState()));
        }
      } finally {
        await redisClient.eval(
          "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
          { keys: [lockKey], arguments: [token] },
        );
      }
    }
  }

  manager = new RoomManager({
    disconnectGraceMs: options.disconnectGraceMs ?? 30000,
    turnTimeoutMs: options.turnTimeoutMs ?? 60000,
    botDelayMs: options.botDelayMs ?? 900,
    botDelayJitterMs: options.botDelayJitterMs ?? 150,
    rng: options.rng,
    dispatchScheduled: (job) => {
      withSharedState(() => manager.performScheduled(job))
        .catch((err) => console.error(`[scheduled:${job.type}]`, err));
    },
    emitToSid: (sid, event, payload) => {
      io.to(`sid:${sid}`).emit(event, payload);
    },
    emitLobby: (tables) => {
      io.emit('lobby:tables', tables);
    },
  });

  function validSid(sid) {
    return typeof sid === 'string' && sid.length >= 6 && sid.length <= 100 && /^[A-Za-z0-9_-]+$/.test(sid);
  }

  app.post('/session/close', express.text({ type: 'text/plain', limit: '128b' }), (req, res) => {
    const sid = typeof req.body === 'string' ? req.body : '';
    if (!validSid(sid)) return res.sendStatus(400);
    withSharedState(() => manager.leave(sid)).then(() => {
      res.clearCookie('io', { path: '/' });
      res.sendStatus(204);
    }).catch((err) => {
      console.error('[session:close]', err);
      if (!res.headersSent) res.sendStatus(503);
    });
  });

  io.on('connection', (socket) => {
    socket.on('hello', async (payload, ack) => {
      const respond = typeof ack === 'function' ? ack : () => {};
      const data = payload && typeof payload === 'object' ? payload : {};
      const sid = data.sid;
      if (!validSid(sid)) {
        respond({ ok: false, error: 'Invalid session id. Please reload the page.' });
        return;
      }

      socket.data.sid = sid;
      socket.data.nickname = cleanNickname(data.nickname) || null;
      const sidRoom = `sid:${sid}`;
      try {
        await socket.join(sidRoom);
        const priorSockets = await io.in(sidRoom).fetchSockets();
        for (const previous of priorSockets) {
          if (previous.id !== socket.id) previous.disconnect(true);
        }
        const { attached, tables } = await withSharedState(() => ({
          attached: manager.attach(sid),
          tables: manager.publicTables(),
        }));
        socket.emit('lobby:tables', tables);
        respond({
          ok: true,
          sid,
          nickname: socket.data.nickname,
          seated: attached.seated,
          code: attached.code || null,
        });
      } catch (err) {
        console.error('[socket:hello]', err);
        respond({ ok: false, error: 'Could not load your game session. Please retry.' });
      }
    });

    /** Register a request handler that always answers via the Socket.IO ack callback. */
    function onRequest(event, handler) {
      socket.on(event, async (payload, ack) => {
        const respond = typeof ack === 'function' ? ack : () => {};
        try {
          const result = await withSharedState(() => {
            const sid = socket.data.sid;
            if (!sid) throw new RoomError('Session not ready. Please reload the page.', 'NO_SESSION');
            const data = payload && typeof payload === 'object' ? payload : {};
            return handler(sid, data);
          });
          respond({ ok: true, ...(result || {}) });
        } catch (err) {
          const known = err instanceof RoomError || err instanceof GameError;
          if (!known) console.error(`[socket:${event}]`, err);
          respond({
            ok: false,
            error: known ? err.message : 'Something went wrong. Please try again.',
            code: known ? err.code || 'ERROR' : 'ERROR',
          });
        }
      });
    }

    const nicknameFor = (sid, data) => {
      // The nickname in the request wins; otherwise use the one supplied at hello.
      return data.nickname !== undefined ? data.nickname : socket.data.nickname;
    };

    onRequest('bots:start', (sid, data) => {
      manager.createBotGame({
        sid,
        nickname: nicknameFor(sid, data),
        ante: data.ante,
        difficulty: data.difficulty,
      });
    });

    onRequest('people:create', (sid, data) => {
      manager.createPeopleRoom({ sid, nickname: nicknameFor(sid, data), isPublic: false });
    });

    onRequest('people:quick', (sid, data) => {
      manager.quickMatch({ sid, nickname: nicknameFor(sid, data) });
    });

    onRequest('people:join', (sid, data) => {
      manager.joinByCode({ sid, nickname: nicknameFor(sid, data), code: data.code });
    });

    onRequest('lobby:list', () => {
      const tables = manager.publicTables();
      socket.emit('lobby:tables', tables);
      return { tables };
    });

    onRequest('table:updateSettings', (sid, data) => {
      manager.updateSettings(sid, {
        ante: data.ante,
        fillWithBots: data.fillWithBots,
        botDifficulty: data.botDifficulty,
      });
    });

    onRequest('table:start', (sid) => {
      manager.start(sid);
    });

    onRequest('table:playAgain', (sid) => {
      manager.playAgain(sid);
    });

    onRequest('table:rebuy', (sid) => {
      manager.rebuy(sid);
    });

    onRequest('table:leave', (sid) => {
      manager.leave(sid);
      return { tables: manager.publicTables() };
    });

    onRequest('game:action', (sid, data) => {
      const action = data.action && typeof data.action === 'object' ? data.action : data;
      manager.act(sid, action);
    });

    socket.on('disconnect', () => {
      const sid = socket.data.sid;
      if (!sid) return;
      io.in(`sid:${sid}`).fetchSockets().then((connectedSockets) => {
        if (closing || connectedSockets.length > 0) return;
        return withSharedState(() => manager.handleDisconnect(sid));
      }).catch((err) => console.error('[socket:disconnect]', err));
    });
  });

  function close() {
    closing = true;
    return new Promise((resolve) => {
      io.close(() => {
        manager.destroy();
        resolve();
      });
    });
  }

  return { app, server, io, manager, close };
}

if (require.main === module) {
  const numEnv = (name, fallback) => {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  };
  const port = numEnv('PORT', 3000);
  const instance = createTongitsServer({
    disconnectGraceMs: numEnv('DISCONNECT_GRACE_MS', 30000),
    turnTimeoutMs: numEnv('TURN_TIMEOUT_MS', 60000),
    botDelayMs: numEnv('BOT_DELAY_MS', 900),
    botDelayJitterMs: numEnv('BOT_DELAY_JITTER_MS', 150),
  });
  instance.server.listen(port, () => {
    console.log(`♠♥♦♣ Tongits is running at http://localhost:${port}`);
    console.log('For entertainment only. Play chips have no real-money value.');
  });

  const shutdown = () => {
    instance.close().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createTongitsServer };
