/*
 * Tongits! browser client (vanilla JS, no build step).
 * The server is authoritative: every move is validated in src/game/engine.js.
 * This file only renders personalized `table:state` views and sends player intents.
 */
(function () {
  'use strict';

  var R = window.TongitsRules;

  // ---------------------------------------------------------------------------
  // Tiny DOM / storage helpers
  // ---------------------------------------------------------------------------
  function el(id) { return document.getElementById(id); }
  function esc(v) {
    return String(v === null || v === undefined ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function lsGet(key, fallback) {
    try { var v = localStorage.getItem(key); return v === null ? fallback : v; } catch (e) { return fallback; }
  }
  function lsSet(key, value) {
    try { localStorage.setItem(key, value); } catch (e) { /* private mode / quota — ignore */ }
  }
  function lsRemove(key) {
    try { localStorage.removeItem(key); } catch (e) { /* private mode / quota — ignore */ }
  }
  function randomSid() {
    try {
      if (window.crypto && typeof window.crypto.randomUUID === 'function') return 'u-' + window.crypto.randomUUID();
    } catch (e) { /* fall through */ }
    return 'u-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 8);
  }

  var LS = {
    sid: 'tongits.sid.v1',
    nickname: 'tongits.nickname',
    mute: 'tongits.mute',
    sort: 'tongits.sort',
    bots: 'tongits.bots',
    handOrder: 'tongits.handOrder.v1',
    handGroups: 'tongits.handGroups.v1',
  };
  var ANTES = [10, 50, 100];
  var DIFFICULTIES = ['easy', 'normal'];
  var SORT_MODES = ['suit', 'rank', 'custom'];

  function loadSortMode() {
    var v = lsGet(LS.sort, 'suit');
    return SORT_MODES.indexOf(v) !== -1 ? v : 'suit';
  }
  function loadHandOrder() {
    try {
      var raw = JSON.parse(lsGet(LS.handOrder, 'null'));
      if (raw && typeof raw === 'object' && Array.isArray(raw.cards)) {
        return {
          roundId: raw.roundId === undefined ? null : raw.roundId,
          roomCode: raw.roomCode === undefined ? null : raw.roomCode,
          cards: raw.cards.filter(function (c) { return typeof c === 'string'; }),
        };
      }
    } catch (e) { /* ignore corrupted value */ }
    return { roundId: null, roomCode: null, cards: [] };
  }
  function saveHandOrder() {
    lsSet(LS.handOrder, JSON.stringify(store.handOrder));
  }
  function saveHandGroups() {
    lsSet(LS.handGroups, JSON.stringify(store.handGroups));
  }
  function ensureEmptyHandGroup() {
    var groups = store.handGroups.groups;
    var occupied = groups.filter(function (group) { return group.cards.length > 0; });
    var empty = groups.filter(function (group) { return group.cards.length === 0; }).pop();
    if (!empty) {
      var maxId = groups.reduce(function (max, group) { return Math.max(max, group.id); }, 0);
      empty = { id: maxId + 1, cards: [] };
    }
    store.handGroups.groups = occupied.concat([empty]);
  }
  function loadHandGroups() {
    try {
      var raw = JSON.parse(lsGet(LS.handGroups, 'null'));
      if (raw && typeof raw === 'object' && Array.isArray(raw.groups)) {
        return {
          roundId: raw.roundId === undefined ? null : raw.roundId,
          roomCode: raw.roomCode === undefined ? null : raw.roomCode,
          groups: raw.groups.filter(function (group) {
            return group && Number.isInteger(group.id) && Array.isArray(group.cards);
          }).map(function (group) {
            return { id: group.id, cards: group.cards.filter(function (card) { return typeof card === 'string'; }) };
          }),
        };
      }
    } catch (e) { /* ignore corrupted value */ }
    return { roundId: null, roomCode: null, groups: [] };
  }

  function loadBotsConfig() {
    var fallback = { ante: 50, difficulty: 'normal' };
    try {
      var raw = JSON.parse(lsGet(LS.bots, 'null'));
      if (raw && typeof raw === 'object') {
        if (ANTES.indexOf(Number(raw.ante)) !== -1) fallback.ante = Number(raw.ante);
        if (DIFFICULTIES.indexOf(raw.difficulty) !== -1) fallback.difficulty = raw.difficulty;
      }
    } catch (e) { /* ignore corrupted value */ }
    return fallback;
  }

  // ---------------------------------------------------------------------------
  // Client state
  // ---------------------------------------------------------------------------
  var store = {
    sid: lsGet(LS.sid, '') || randomSid(),
    nickname: lsGet(LS.nickname, ''),
    soundOn: lsGet(LS.mute, '0') !== '1',
    sortMode: loadSortMode(),
    handOrder: loadHandOrder(),
    handGroups: loadHandGroups(),
    drag: null,
    suppressClick: false,
    botsConfig: loadBotsConfig(),
    view: null,
    lobbyTables: [],
    screen: 'landing',
    pendingRoomCode: null,
    joinCode: '',
    selectedCards: new Set(),
    selectedMeldId: null,
    dealAnim: false,
    newMeldIds: new Set(),
    connected: false,
    helloSent: false,
    actionInFlight: false,
  };
  lsSet(LS.sid, store.sid);

  var socket = null;
  var modalKind = null;

  // ---------------------------------------------------------------------------
  // Toast + connection banner + clipboard
  // ---------------------------------------------------------------------------
  function toast(message, kind) {
    var root = el('toast-root');
    if (!root) return;
    while (root.children.length >= 3) root.removeChild(root.firstChild);
    var node = document.createElement('div');
    node.className = 'toast' + (kind === 'error' ? ' error' : '');
    node.textContent = message;
    root.appendChild(node);
    setTimeout(function () {
      node.classList.add('leaving');
      setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 280);
    }, 3000);
  }

  function setConnectionBanner(text) {
    var banner = el('connection-banner');
    if (!banner) return;
    if (!text) { banner.classList.add('hidden'); return; }
    banner.textContent = text;
    banner.classList.remove('hidden');
  }

  function copyText(text, okMessage) {
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); toast(okMessage); } catch (e) { toast('Copy failed — please select and copy manually.', 'error'); }
      document.body.removeChild(ta);
    }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(function () { toast(okMessage); }, fallback);
    } else {
      fallback();
    }
  }

  // ---------------------------------------------------------------------------
  // Socket.IO connection + anonymous session reattach
  // ---------------------------------------------------------------------------
  function emitAck(event, payload) {
    return new Promise(function (resolve) {
      if (!socket || !socket.connected) {
        toast('Connection lost — reconnecting\u2026', 'error');
        resolve({ ok: false, error: 'offline' });
        return;
      }
      socket.timeout(9000).emit(event, payload || {}, function (err, res) {
        if (err) {
          toast('The server did not respond. Please try again.', 'error');
          resolve({ ok: false, error: 'timeout' });
          return;
        }
        if (!res || !res.ok) {
          var msg = (res && res.error) || 'Something went wrong. Please try again.';
          toast(msg, 'error');
          sfx('error');
          resolve(res || { ok: false, error: msg });
          return;
        }
        resolve(res);
      });
    });
  }

  function sendHello() {
    if (!socket || !socket.connected) return;
    socket.timeout(7000).emit('hello', { sid: store.sid, nickname: store.nickname || '' }, function (err, res) {
      if (err || !res || !res.ok) {
        setConnectionBanner('Can\u2019t reach the game server. Retrying\u2026');
        return;
      }
      store.helloSent = true;
      store.connected = true;
      if (res.seated) {
        setConnectionBanner(null);
        if (store.view) syncViewScreen();
      } else {
        setConnectionBanner(null);
        if (store.screen === 'lobby' || store.screen === 'table') {
          // The server no longer knows this seat (for example after a server restart).
          store.view = null;
          clearSelection();
          showScreen('landing');
          toast('Your table is no longer available. Please start a new game.', 'error');
        } else {
          syncInviteBanner();
        }
      }
    });
  }

  function initSocket() {
    if (typeof window.io !== 'function') {
      setConnectionBanner('Could not load the game client. Please check your connection and reload.');
      return;
    }
    socket = window.io({
      path: '/api/index/socket.io',
      transports: ['websocket'],
      autoConnect: true,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 600,
      reconnectionDelayMax: 3000,
    });

    socket.on('connect', function () {
      setConnectionBanner('Connecting\u2026');
      store.connected = true;
      sendHello();
    });
    socket.on('disconnect', function (reason) {
      store.connected = false;
      if (reason === 'io client disconnect') return;
      setConnectionBanner('Connection lost \u2014 reconnecting\u2026 your seat is held for 30 seconds.');
    });
    socket.on('connect_error', function () {
      store.connected = false;
      setConnectionBanner('Can\u2019t reach the game server. Retrying\u2026');
    });
    socket.on('lobby:tables', function (tables) {
      store.lobbyTables = Array.isArray(tables) ? tables : [];
      updatePeopleTables();
    });
    socket.on('table:state', function (state) {
      if (!state || typeof state !== 'object') return;
      onTableState(state);
    });
  }

  // ---------------------------------------------------------------------------
  // Incoming table state → animations, selection reconciliation, screen routing
  // ---------------------------------------------------------------------------
  function onTableState(state) {
    var prev = store.view;
    store.connected = true;
    store.actionInFlight = false;
    setConnectionBanner(null);
    store.view = state;

    var newRound = !prev || prev.roundId !== state.roundId || !prev.room || !state.room || prev.room.code !== state.room.code;
    var prevKey = prev && prev.lastEvent ? prev.lastEvent.seq : null;
    var newKey = state.lastEvent ? state.lastEvent.seq : null;

    // Diff animations: freshly dealt hand, newly exposed melds.
    store.newMeldIds = new Set();
    if (prev && !newRound) {
      var oldIds = new Set((prev.melds || []).map(function (m) { return m.id; }));
      (state.melds || []).forEach(function (m) { if (!oldIds.has(m.id)) store.newMeldIds.add(m.id); });
    }
    if (newRound && state.status === 'playing') store.dealAnim = true;

    reconcileHand(state);
    var incomingCards = state.status === 'playing' && Array.isArray(state.hand)
      ? (newRound ? state.hand.slice() : state.hand.filter(function (card) {
          return !prev || !Array.isArray(prev.hand) || prev.hand.indexOf(card) === -1;
        }))
      : [];
    if (incomingCards.length) groupIncomingMelds(state, incomingCards);
    reconcileSelection(state);
    syncViewScreen();
    playStateSounds(prev, state, newRound, prevKey, newKey);
  }

  function clearSelection() {
    store.selectedCards.clear();
    store.selectedMeldId = null;
  }

  function reconcileSelection(state) {
    if (!state || !Array.isArray(state.hand)) { clearSelection(); return; }
    var handSet = new Set(state.hand);
    Array.from(store.selectedCards).forEach(function (c) {
      if (!handSet.has(c)) store.selectedCards.delete(c);
    });
    if (state.status !== 'playing') { clearSelection(); return; }
    var canSelect = state.turnSeat === state.yourSeat && state.phase === 'awaiting_discard' && state.actions &&
      (state.actions.canMeld || state.actions.canSapaw || state.actions.canDiscard);
    if (!canSelect) clearSelection();
    if (store.selectedMeldId !== null && !(state.melds || []).some(function (m) { return m.id === store.selectedMeldId; })) {
      store.selectedMeldId = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Hand organization: custom drag order + a staging area for building melds
  // ---------------------------------------------------------------------------
  function roomCodeOf(state) {
    return state && state.room ? state.room.code : null;
  }

  /** Keep the saved order in sync with the authoritative hand (drawn/played cards). */
  function reconcileHand(state) {
    if (!state || !Array.isArray(state.hand)) return;
    var handSet = new Set(state.hand);
    var code = roomCodeOf(state);
    if (store.handOrder.roundId !== state.roundId || store.handOrder.roomCode !== code) {
      // New round: start from a tidy suit-sorted hand.
      store.handOrder = { roundId: state.roundId, roomCode: code, cards: R.sortCards(state.hand, 'suit') };
      saveHandOrder();
    } else {
      var next = store.handOrder.cards.filter(function (c) { return handSet.has(c); });
      state.hand.forEach(function (c) { if (next.indexOf(c) === -1) next.push(c); });
      if (next.length !== store.handOrder.cards.length) {
        store.handOrder.cards = next;
        saveHandOrder();
      }
    }
    if (store.handGroups.roundId !== state.roundId || store.handGroups.roomCode !== code) {
      store.handGroups = { roundId: state.roundId, roomCode: code, groups: [{ id: 1, cards: [] }] };
      saveHandGroups();
    } else {
      var groupsBefore = JSON.stringify(store.handGroups.groups);
      var grouped = new Set();
      store.handGroups.groups.forEach(function (group) {
        group.cards = group.cards.filter(function (card) {
          if (!handSet.has(card) || grouped.has(card)) return false;
          grouped.add(card);
          return true;
        });
      });
      ensureEmptyHandGroup();
      if (groupsBefore !== JSON.stringify(store.handGroups.groups)) saveHandGroups();
    }
  }

  /** Render order for the hand. Custom mode uses the player's dragged order. */
  function orderHand(cards, state) {
    if (store.sortMode === 'custom' && store.handOrder.cards.length) {
      var pos = new Map();
      store.handOrder.cards.forEach(function (c, i) { pos.set(c, i); });
      var known = cards.filter(function (c) { return pos.has(c); })
        .sort(function (a, b) { return pos.get(a) - pos.get(b); });
      var fresh = cards.filter(function (c) { return !pos.has(c); });
      return known.concat(fresh.sort(function (a, b) {
        return R.rankOrder(a) - R.rankOrder(b) || R.cardLabel(a).localeCompare(R.cardLabel(b));
      }));
    }
    return R.sortCards(cards, store.sortMode === 'custom' ? 'suit' : store.sortMode);
  }

  function findBestPrivateMelds(cards, requiredCard) {
    var candidates = [];
    function collect(start, chosen, mask) {
      for (var i = start; i < cards.length; i++) {
        chosen.push(cards[i]);
        var nextMask = mask | (1 << i);
        if (chosen.length >= 3 && R.isValidMeld(chosen)) {
          candidates.push({ mask: nextMask, cards: chosen.slice() });
        }
        collect(i + 1, chosen, nextMask);
        chosen.pop();
      }
    }
    collect(0, [], 0);

    var byCard = cards.map(function (_card, index) {
      return candidates.filter(function (candidate) { return (candidate.mask & (1 << index)) !== 0; });
    });
    var memo = new Map();
    function solve(mask) {
      if (mask === 0) return { deadwoodValue: 0, deadwoodCount: 0, groups: [] };
      if (memo.has(mask)) return memo.get(mask);

      var index = 0;
      while ((mask & (1 << index)) === 0) index++;
      var best = null;
      if (cards[index] !== requiredCard) {
        var deadwoodRest = solve(mask & ~(1 << index));
        if (deadwoodRest) {
          best = {
            deadwoodValue: deadwoodRest.deadwoodValue + R.cardValue(cards[index]),
            deadwoodCount: deadwoodRest.deadwoodCount + 1,
            groups: deadwoodRest.groups,
          };
        }
      }

      byCard[index].forEach(function (candidate) {
        if ((mask & candidate.mask) !== candidate.mask) return;
        var rest = solve(mask ^ candidate.mask);
        if (!rest) return;
        var arranged = {
          deadwoodValue: rest.deadwoodValue,
          deadwoodCount: rest.deadwoodCount,
          groups: [R.normalizeMeld(candidate.cards)].concat(rest.groups),
        };
        if (!best ||
          arranged.deadwoodValue < best.deadwoodValue ||
          (arranged.deadwoodValue === best.deadwoodValue && arranged.deadwoodCount < best.deadwoodCount) ||
          (arranged.deadwoodValue === best.deadwoodValue && arranged.deadwoodCount === best.deadwoodCount && arranged.groups.length > best.groups.length)) {
          best = arranged;
        }
      });

      memo.set(mask, best);
      return best;
    }

    var result = solve((1 << cards.length) - 1);
    return result ? result.groups : null;
  }

  function unmatchedPoints(cards) {
    var groups = findBestPrivateMelds(cards, null) || [];
    var melded = new Set();
    groups.forEach(function (group) {
      group.forEach(function (card) { melded.add(card); });
    });
    return cards.reduce(function (sum, card) {
      return sum + (melded.has(card) ? 0 : R.cardValue(card));
    }, 0);
  }

  function findRequiredSapaw(cards, requiredCard, melds) {
    var others = cards.filter(function (card) { return card !== requiredCard; });
    for (var size = 1; size <= cards.length; size++) {
      for (var m = 0; m < melds.length; m++) {
        var picked = [];
        var found = null;
        function choose(start, needed) {
          if (found) return;
          if (needed === 0) {
            var additions = [requiredCard].concat(picked);
            if (R.canAddToMeld(melds[m], additions)) found = additions;
            return;
          }
          for (var i = start; i <= others.length - needed; i++) {
            picked.push(others[i]);
            choose(i + 1, needed - 1);
            picked.pop();
            if (found) return;
          }
        }
        choose(0, size - 1);
        if (found) return { meldId: melds[m].id, cards: found };
      }
    }
    return null;
  }

  function getPrivateHandArrangement(s) {
    var hand = s.hand.slice();
    var requiredCard = s.mustMeldCard || null;
    var groups = findBestPrivateMelds(hand, requiredCard);
    var selectedMeldId = null;

    if (!groups && requiredCard) {
      var sapaw = findRequiredSapaw(hand, requiredCard, s.melds || []);
      if (!sapaw) return null;
      selectedMeldId = sapaw.meldId;
      groups = [sapaw.cards];
      var remaining = hand.filter(function (card) { return sapaw.cards.indexOf(card) === -1; });
      groups = groups.concat(findBestPrivateMelds(remaining, null) || []);
    }

    return { groups: groups || [], selectedMeldId: selectedMeldId };
  }

  function applyPrivateHandArrangement(s, arrangement) {
    var roomCode = roomCodeOf(s);
    var groups = arrangement.groups;
    var arrangedGroups = groups.map(function (cards, index) {
      return { id: index + 1, cards: cards };
    });
    arrangedGroups.push({ id: arrangedGroups.length + 1, cards: [] });
    store.handGroups = { roundId: s.roundId, roomCode: roomCode, groups: arrangedGroups };
    store.selectedMeldId = arrangement.selectedMeldId;
    saveHandGroups();
  }

  function groupIncomingMelds(s, incomingCards) {
    var arrangement = getPrivateHandArrangement(s);
    if (!arrangement || !arrangement.groups.some(function (group) {
      return group.some(function (card) { return incomingCards.indexOf(card) !== -1; });
    })) return;
    applyPrivateHandArrangement(s, arrangement);
  }

  function autoArrangeHand() {
    var s = store.view;
    if (!s || !Array.isArray(s.hand)) return;
    var hand = s.hand.slice();
    var arrangement = getPrivateHandArrangement(s);
    if (!arrangement) {
      toast('Could not find a private arrangement for the card you took.', 'error');
      return;
    }
    applyPrivateHandArrangement(s, arrangement);
    store.handOrder = { roundId: s.roundId, roomCode: roomCodeOf(s), cards: R.sortCards(hand, 'suit') };
    store.sortMode = 'suit';
    store.selectedCards.clear();
    lsSet(LS.sort, store.sortMode);
    saveHandOrder();
    saveHandGroups();
    renderTable();
    toast(arrangement.groups.length ? 'Cards arranged in private sets. Nothing was melded.' : 'Hand sorted by suit; no sets or runs found.');
  }

  var SCREEN_IDS = { landing: 'screen-landing', people: 'screen-people', lobby: 'screen-lobby', table: 'screen-table' };

  function showScreen(name) {
    store.screen = name;
    Object.keys(SCREEN_IDS).forEach(function (key) {
      var node = el(SCREEN_IDS[key]);
      if (node) node.classList.toggle('hidden', key !== name);
    });
    document.body.classList.toggle('no-scroll', name === 'table');
    if (name !== 'table') window.scrollTo(0, 0);
    updateSoundButtons();
  }

  function syncViewScreen() {
    var view = store.view;
    if (!view) { showScreen('landing'); syncInviteBanner(); return; }
    if (view.status === 'waiting') {
      showScreen('lobby');
      renderLobby();
    } else {
      showScreen('table');
      renderTable();
    }
    updateSoundButtons();
  }

  function soundIcon() { return store.soundOn ? '\ud83d\udd0a' : '\ud83d\udd07'; }

  function updateSoundButtons() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-action="toggle-sound"]'), function (btn) {
      btn.textContent = soundIcon();
      btn.classList.toggle('muted', !store.soundOn);
      btn.setAttribute('aria-label', store.soundOn ? 'Mute sound' : 'Unmute sound');
      btn.setAttribute('title', store.soundOn ? 'Sound on' : 'Sound off');
    });
  }

  // ---------------------------------------------------------------------------
  // Modals: How to Play + Play vs Bots setup
  // ---------------------------------------------------------------------------
  function openModal(kind, html) {
    modalKind = kind;
    var root = el('modal-root');
    root.innerHTML = html;
    root.classList.remove('hidden');
    document.body.classList.add('no-scroll');
    var closeBtn = root.querySelector('.modal-close-x');
    if (closeBtn) closeBtn.focus();
  }

  function closeModal() {
    modalKind = null;
    var root = el('modal-root');
    root.classList.add('hidden');
    root.innerHTML = '';
    if (store.screen !== 'table') document.body.classList.remove('no-scroll');
  }

  function rulesModalHtml() {
    return '' +
      '<div class="modal" role="document">' +
        '<button type="button" class="modal-close-x" data-action="close-modal" aria-label="Close">\u2715</button>' +
        '<h2>How to Play Tongits</h2>' +
        '<p class="modal-sub">3 players &middot; standard 52-card deck &middot; no jokers &middot; empty your hand first to win. Play chips only.</p>' +
        '<div class="rules-section"><h3>Setup &amp; goal</h3>' +
          '<p>Every player starts with <strong>1,000 play chips</strong>. The host picks an ante of <strong>10, 50, or 100</strong>, and everyone puts that ante into the pot. The pot carries over until the same player wins two rounds in a row; a different winner or a tie resets the streak but not the pot. Classic play uses the 52 standard cards only, with no jokers. The dealer gets 13 cards, the other two get 12, and 15 cards form the stock. The dealer opens the round by discarding one card &mdash; no drawing or melding on that opening discard.</p></div>' +
        '<div class="rules-section"><h3>On your turn</h3>' +
          '<ul><li><strong>Draw</strong> the top card of the stock, or <strong>take the top discard</strong> &mdash; but only if it completes a meld in your hand immediately. A taken discard must be melded or sapaw\u2019d before you discard.</li>' +
          '<li><strong>Meld</strong> any number of valid sets/runs, and <strong>sapaw</strong> cards onto any exposed meld on the table (your own or an opponent\u2019s).</li>' +
          '<li><strong>Discard</strong> one card to end your turn.</li></ul></div>' +
        '<div class="rules-section"><h3>Sets, runs &amp; sapaw</h3>' +
          '<ul><li><strong>Set:</strong> 3 or 4 cards of the same rank, one of each suit.</li>' +
          '<li><strong>Run:</strong> 3 or more consecutive cards of the same suit. Ace is low only (<strong>A-2-3</strong> is valid; Q-K-A is not).</li>' +
          '<li><strong>Sapaw:</strong> add one or more cards to any exposed meld while keeping it a valid meld, e.g. add 5 and 6 to 2-3-4 of the same suit, or the fourth suit to a set of three.</li></ul></div>' +
        '<div class="rules-section"><h3>Card values</h3>' +
          '<p><strong>Ace = 1 point.</strong> Cards 2 through 10 equal their printed number. <strong>J, Q, and K = 10 points each.</strong> Melded cards no longer count as unmatched points in your hand.</p></div>' +
        '<div class="rules-section"><h3>Tongits &amp; burned players</h3>' +
          '<ul><li><strong>Tongits!</strong> Empty your hand by melding, sapaw-ing, or discarding your last card. You win instantly, even if you never exposed a meld of your own.</li>' +
          '<li>A <strong>burned player</strong> is any non-winner with no exposed meld of their own. Sapaw-ing onto someone else\u2019s meld does not count. Burned players cannot win and pay the winner(s) 1&times; the ante.</li>' +
          '<li><strong>Tongits payout:</strong> every opponent pays the winner a 1&times; ante bonus each round. Burned opponents pay both the bonus and burn penalty (up to 2&times; ante). These side payments happen each round, separately from the carryover pot. Payments are capped at the chips a player holds &mdash; balances never go negative.</li></ul></div>' +
        '<div class="rules-section"><h3>Calling Draw (and Fight)</h3>' +
          '<ul><li>At the start of your turn, instead of drawing, you may <strong>call Draw</strong> if you own an exposed meld that no opponent has sapaw\u2019d.</li>' +
          '<li>Opponents who own an exposed meld choose to <strong>Fight</strong> or <strong>Fold</strong>; opponents without a meld auto-fold. If everyone folds, the caller wins the round.</li>' +
          '<li>If anyone Fights, the caller and all fighters compare unmatched points (complete sets and runs in hand do not count). The lowest total wins. A fighter beats the caller on a tie; tied fighters share the round win. No Tongits bonus is paid on a Draw, and burned non-winners still pay the burn penalty.</li></ul></div>' +
        '<div class="rules-section"><h3>When the stock runs out</h3>' +
          '<p>The player who draws the final stock card finishes their turn. When the next turn begins, the round ends: the player with the fewest <strong>unmatched points</strong> among non-burned players wins (complete sets and runs in hand do not count). A tie resets the win streak, but the pot still carries over until one player wins two rounds in a row. Burned players pay the burn penalty. <em>House fallback:</em> if everyone is burned, the lowest unmatched total among all three players wins.</p></div>' +
        '<div class="rules-section"><h3>Table controls &amp; chips</h3>' +
          '<ul><li>Tap cards to select them, then use <strong>Meld</strong>, <strong>Sapaw</strong>, or <strong>Discard</strong>. Valid sets and runs are grouped in <strong>My private sets</strong> as cards arrive; they are not exposed until you press Meld. Drag cards into groups to organize them privately, drag cards within your hand to reorder, or return grouped cards to your hand. Use <strong>Auto arrange</strong> to regroup your hand. Selected and melded cards show their rank and suit (e.g. <strong>2♠</strong> = 2 of Spades). Tap a glowing stock or discard pile to draw/take, or tap <strong>View all</strong> under the discard pile to inspect every discarded card. Tap an exposed meld to choose a sapaw target. Use the sort button to switch between suit, rank, and custom order.</li>' +
          '<li><strong>Play vs Bots:</strong> instant table versus two bots (Easy or Normal, Normal is smarter).</li>' +
          '<li><strong>Play with People:</strong> private 4-letter room, invite link, quick match at public tables, or join by code. Up to 3 humans. Empty seats can be filled by placeholder bots that friends replace when they join.</li>' +
          '<li><strong>Rebuy:</strong> if you have fewer chips than the ante between rounds, rebuy +1,000 play chips or leave. Bots auto-rebuy. At least 1,000 chips to start? No &mdash; only enough to cover the ante, or rebuy if you are short.</li>' +
          '<li><strong>Turn timer:</strong> take your turn within 1 minute. If time runs out, the game draws from stock if needed, completes any mandatory meld, then discards your highest-value card.</li>' +
          '<li><strong>Closing the tab:</strong> normally leaves the table immediately and clears your saved browser identity. If the browser crashes or cannot send the close notice, your seat is held for 30 seconds so you can reconnect; after that, a bot takes over.</li></ul></div>' +
        '<p class="rules-disclaimer">For entertainment only. Play chips have no real-money value, and there is no way to buy, cash out, or win real money.</p>' +
        '<div class="modal-close-row"><button type="button" class="btn btn-gold" data-action="close-modal">Got it!</button></div>' +
      '</div>';
  }

  function openRulesModal() { openModal('rules', rulesModalHtml()); }

  function openBotsModal() {
    var ante = store.botsConfig.ante;
    var diff = store.botsConfig.difficulty;
    var anteLabels = { 10: 'Casual', 50: 'Standard', 100: 'High stakes' };
    var anteBtns = ANTES.map(function (a) {
      return '<button type="button" data-action="set-bots-ante" data-ante="' + a + '" class="' + (a === ante ? 'active' : '') + '">' + a + '<small>' + anteLabels[a] + '</small></button>';
    }).join('');
    var diffBtns = [
      { id: 'easy', label: 'Easy', sub: 'Relaxed bots' },
      { id: 'normal', label: 'Normal', sub: 'Smarter bots' },
    ].map(function (d) {
      return '<button type="button" data-action="set-bots-difficulty" data-difficulty="' + d.id + '" class="' + (d.id === diff ? 'active' : '') + '">' + d.label + '<small>' + d.sub + '</small></button>';
    }).join('');

    openModal('bots', '' +
      '<div class="modal" role="document">' +
        '<button type="button" class="modal-close-x" data-action="close-modal" aria-label="Close">\u2715</button>' +
        '<h2>Play vs Bots</h2>' +
        '<p class="modal-sub">You + 2 bots. Everyone starts with 1,000 play chips and antes into the pot each round.</p>' +
        '<div class="setup-group"><span class="field-label">Ante per round</span><div class="setup-options">' + anteBtns + '</div></div>' +
        '<div class="setup-group"><span class="field-label">Bot difficulty</span><div class="setup-options">' + diffBtns + '</div></div>' +
        '<button type="button" class="btn btn-gold btn-xl" data-action="start-bots">Deal me in \u2660</button>' +
        '<p class="panel-note" style="text-align:center">Play chips only. For entertainment \u2014 no real-money value.</p>' +
      '</div>');
  }

  // ---------------------------------------------------------------------------
  // Discard pile viewer (all discarded cards are public information)
  // ---------------------------------------------------------------------------
  function openDiscardsModal() {
    var s = store.view;
    if (!s) return;
    sfx('click');
    var cards = Array.isArray(s.discardPile)
      ? s.discardPile
      : (Array.isArray(s.discardTop) ? s.discardTop : []);
    var count = Number(s.discardCount) || cards.length;
    var body = cards.length
      ? '<div class="discard-grid">' + cards.map(function (c, i) {
          var isTop = i === cards.length - 1;
          return '<div class="discard-item' + (isTop ? ' is-top' : '') + '">' +
            '<span class="dc-num">' + (i + 1) + '</span>' +
            cardHtml(c) +
            '<span class="dc-label"><b>' + esc(R.cardLabel(c)) + '</b> ' + esc(R.cardName(c)) + '</span>' +
            (isTop ? '<span class="dc-top-tag">Top card</span>' : '') +
          '</div>';
        }).join('') + '</div>'
      : '<p class="empty-note">No cards have been discarded yet.</p>';

    openModal('discards', '' +
      '<div class="modal" role="document">' +
        '<button type="button" class="modal-close-x" data-action="close-modal" aria-label="Close">\u2715</button>' +
        '<h2>Discard pile</h2>' +
        '<p class="modal-sub">' + count + ' ' + (count === 1 ? 'card' : 'cards') + ' discarded \u00b7 oldest first, newest last.</p>' +
        body +
        '<p class="panel-note">Only the newest discard can be taken, and only if it completes a meld in your hand right away.</p>' +
        '<div class="modal-close-row"><button type="button" class="btn btn-gold" data-action="close-modal">Back to table</button></div>' +
      '</div>');
  }

  // ---------------------------------------------------------------------------
  // Landing + invite links
  // ---------------------------------------------------------------------------
  function syncInviteBanner() {
    var banner = el('invite-banner');
    if (!banner) return;
    if (store.pendingRoomCode) {
      banner.classList.remove('hidden');
      var codeEl = el('invite-code');
      if (codeEl) codeEl.textContent = store.pendingRoomCode;
      var btn = el('btn-join-invite');
      if (btn) btn.textContent = 'Join room ' + store.pendingRoomCode;
    } else {
      banner.classList.add('hidden');
    }
  }

  function clearRoomFromUrl() {
    try {
      if (window.location.search) window.history.replaceState(null, '', window.location.pathname);
    } catch (e) { /* ignore */ }
  }

  function showNicknameError(show) {
    var hint = el('nickname-error');
    var input = el('nickname-input');
    if (hint) hint.classList.toggle('hidden', !show);
    if (input) {
      if (show) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid');
      input.style.borderColor = show ? '#ff8e84' : '';
    }
  }

  function ensureNickname() {
    var input = el('nickname-input');
    var name = (input && input.value ? input.value : '').replace(/\s+/g, ' ').trim().slice(0, 16);
    if (!name) {
      showNicknameError(true);
      if (input) input.focus();
      return null;
    }
    showNicknameError(false);
    store.nickname = name;
    lsSet(LS.nickname, name);
    if (input && input.value !== name) input.value = name;
    return name;
  }

  function enterPeopleScreen() {
    showScreen('people');
    renderPeople();
    emitAck('lobby:list', {});
  }

  function renderPeople() {
    var root = el('people-root');
    if (!root) return;
    var code = store.joinCode || store.pendingRoomCode || '';
    root.innerHTML = '' +
      '<div class="wrap">' +
        '<div class="screen-top">' +
          '<button type="button" class="back-btn" data-action="go-landing">\u2039 Home</button>' +
          '<h2 class="screen-title">Play with People</h2>' +
          '<button type="button" class="icon-btn" data-action="toggle-sound" aria-label="Toggle sound">' + soundIcon() + '</button>' +
        '</div>' +
        '<div class="panel">' +
          '<h3>\ud83d\udd12 Private room</h3>' +
          '<p class="sub">Create a table and share a 4-letter code or invite link with up to two friends. Empty seats stay open or can be filled with placeholder bots.</p>' +
          '<button type="button" class="btn btn-gold btn-xl" data-action="people-create">Create private room</button>' +
        '</div>' +
        '<div class="panel">' +
          '<h3>\ud83d\udd11 Join with a code</h3>' +
          '<div class="row">' +
            '<input id="join-code-input" class="input" type="text" maxlength="4" placeholder="ABCD" autocomplete="off" autocapitalize="characters" spellcheck="false" aria-label="4-letter room code" value="' + esc(code) + '">' +
            '<button type="button" class="btn btn-felt" data-action="people-join">Join room</button>' +
          '</div>' +
          '<p class="panel-note">Got an invite link? Opening it fills in the code for you.</p>' +
        '</div>' +
        '<div class="panel">' +
          '<h3>\u26a1 Quick match</h3>' +
          '<p class="sub">Get seated at the first open public table with other people. Empty seats are filled with placeholder bots until humans arrive.</p>' +
          '<button type="button" class="btn btn-gold btn-xl" data-action="people-quick">Find me a table</button>' +
        '</div>' +
        '<div class="panel">' +
          '<h3>\ud83c\udf10 Open tables</h3>' +
          '<div id="open-tables-body">' + openTablesHtml() + '</div>' +
        '</div>' +
        '<div class="people-links"><button type="button" class="link-btn" data-action="open-rules">How to Play &amp; House Rules</button></div>' +
        '<p class="landing-footer disclaimer" style="margin:12px auto 0">For entertainment only. Play chips have no real-money value.</p>' +
      '</div>';
    updateSoundButtons();
  }

  function openTablesHtml() {
    var tables = store.lobbyTables || [];
    if (!tables.length) {
      return '<div class="empty-note">No open public tables right now. Try Quick match or create a private room!</div>';
    }
    return '<div class="table-list">' + tables.map(function (t) {
      var meta = 'Host ' + esc(t.hostName || 'Player') + ' \u00b7 Ante ' + Number(t.ante) + ' \u00b7 ' + Number(t.humanCount) + '/3 humans \u00b7 ' + Number(t.openSeats) + ' open';
      return '<div class="table-row">' +
        '<div class="tr-main"><div class="tr-host">Room ' + esc(t.code) + '</div><div class="tr-meta">' + meta + '</div></div>' +
        '<button type="button" class="btn btn-felt btn-sm" data-action="join-table" data-code="' + esc(t.code) + '">Join</button>' +
      '</div>';
    }).join('') + '</div>';
  }

  function updatePeopleTables() {
    var body = el('open-tables-body');
    if (!body) return;
    body.innerHTML = openTablesHtml();
  }

  // ---------------------------------------------------------------------------
  // Lobby (waiting room) rendering
  // ---------------------------------------------------------------------------
  var SEAT_ICON = { human: '\ud83d\ude0e', bot: '\ud83e\udd16', empty: '\ud83e\ude91' };

  function lobbySeatHtml(seat, view, hostName) {
    var tags = [];
    if (seat.kind === 'human') {
      if (seat.isYou) tags.push('<span class="badge badge-ok">You</span>');
      if (seat.isHost) tags.push('<span class="badge badge-gold">Host</span>');
      if (!seat.connected) tags.push('<span class="badge badge-red">Offline</span>');
      if (seat.botControlled) tags.push('<span class="badge badge-bot">Bot playing</span>');
    } else if (seat.kind === 'bot') {
      tags.push('<span class="badge badge-bot">Bot</span>');
      if (seat.provisional) tags.push('<span class="badge badge-dim">Seat holder</span>');
    } else {
      tags.push('<span class="badge badge-dim">Open</span>');
    }
    var cls = 'lobby-seat is-' + seat.kind + (seat.provisional ? ' is-provisional' : '');
    var name = seat.kind === 'empty' ? 'Open seat' : esc(seat.name);
    var chips = seat.kind === 'empty' ? '' : '<div class="seat-chips">\u25c8 ' + Number(seat.chips).toLocaleString() + ' chips</div>';
    return '<div class="' + cls + '">' +
      '<div class="seat-avatar" aria-hidden="true">' + (seat.kind === 'human' && seat.isHost ? '\ud83d\udc51' : SEAT_ICON[seat.kind] || '\ud83e\udeb1') + '</div>' +
      '<div class="seat-name">' + name + '</div>' +
      '<div class="seat-tags">' + tags.join('') + '</div>' + chips +
    '</div>';
  }

  function renderLobby() {
    var root = el('lobby-root');
    var view = store.view;
    if (!root || !view || view.status !== 'waiting') return;
    var room = view.room;
    var seats = view.seats || [];
    var you = view.you || {};
    var isHost = !!room.isHost;
    var hostSeat = seats.find(function (s) { return s.seat === room.hostSeat; });
    var hostName = hostSeat ? hostSeat.name : 'the host';
    var humans = seats.filter(function (s) { return s.kind === 'human'; }).length;
    var bots = seats.filter(function (s) { return s.kind === 'bot'; });
    var provisional = bots.filter(function (s) { return s.provisional; }).length;

    var anteBtns = (room.allowedAntes || ANTES).map(function (a) {
      return '<button type="button" data-action="set-ante" data-ante="' + a + '" class="' + (a === room.ante ? 'active' : '') + '"' + (isHost ? '' : ' disabled') + '>' + a + '</button>';
    }).join('');
    var diffBtns = [['easy', 'Easy'], ['normal', 'Normal']].map(function (d) {
      return '<button type="button" data-action="set-difficulty" data-difficulty="' + d[0] + '" class="' + (room.botDifficulty === d[0] ? 'active' : '') + '"' + (isHost ? '' : ' disabled') + '>' + d[1] + '</button>';
    }).join('');

    var seatsHtml = seats.map(function (s) { return lobbySeatHtml(s, view, hostName); }).join('');
    var seatNote = provisional > 0
      ? 'Dashed bot seats are placeholders: they keep the table ready and are replaced automatically when a friend joins with your code or link.'
      : (room.fillWithBots ? 'Empty seats will be filled with bots when the host starts.' : 'Bots are off — waiting for humans to fill every seat.');

    var settingsDisabled = !isHost;
    var startHint = room.startBlockedReason || '';
    var actionsHtml = '';
    if (isHost) {
      actionsHtml += '<button type="button" class="btn btn-gold btn-lg" data-action="table-start"' + (room.canStart ? '' : ' disabled') + '>Start round \u00b7 ante ' + Number(room.ante) + '</button>';
    } else {
      actionsHtml += '<p class="lobby-blocked">Waiting for host <strong>' + esc(hostName) + '</strong> to start the round\u2026</p>';
    }
    if (startHint) actionsHtml += '<p class="lobby-blocked">' + esc(startHint) + '</p>';
    if (room.canRebuy) actionsHtml += '<button type="button" class="btn btn-felt" data-action="table-rebuy">Rebuy +' + Number(room.rebuyAmount || 1000).toLocaleString() + ' play chips</button>';
    actionsHtml += '<button type="button" class="btn btn-danger" data-action="table-leave">Leave table</button>';

    root.innerHTML = '' +
      '<div class="wrap">' +
        '<div class="screen-top">' +
          '<button type="button" class="back-btn" data-action="table-leave">\u2039 Leave</button>' +
          '<h2 class="screen-title">Waiting room</h2>' +
          '<button type="button" class="icon-btn" data-action="toggle-sound" aria-label="Toggle sound">' + soundIcon() + '</button>' +
        '</div>' +
        '<div class="panel lobby-code-card">' +
          '<h2>' + (room.isPublic ? 'Public table' : 'Private room') + '</h2>' +
          '<div class="lobby-code" id="lobby-code">' + esc(room.code) + '</div>' +
          '<div class="lobby-code-actions">' +
            '<button type="button" class="btn btn-ghost btn-sm" data-action="copy-code">\ud83d\udccb Copy code</button>' +
            '<button type="button" class="btn btn-ghost btn-sm" data-action="copy-link" data-code="' + esc(room.code) + '">\ud83d\udd17 Copy invite link</button>' +
          '</div>' +
          '<p class="lobby-code-hint">' + (room.isPublic ? 'Anyone can join this table from Quick match or Open tables.' : 'Friends join with this 4-letter code or invite link.') + '</p>' +
        '</div>' +
        '<div class="panel">' +
          '<h3>Players <span class="badge badge-dim">' + humans + '/3 humans</span></h3>' +
          '<div class="seats-grid">' + seatsHtml + '</div>' +
          '<p class="panel-note">' + esc(seatNote) + '</p>' +
        '</div>' +
        '<div class="panel">' +
          '<h3>Table settings' + (isHost ? '' : ' <span class="badge badge-dim">Host only</span>') + '</h3>' +
          '<div class="setting-row"><div class="sr-label">Ante<small>Each player pays this into the pot every round</small></div><div class="seg">' + anteBtns + '</div></div>' +
          '<div class="setting-row"><div class="sr-label">Fill empty seats with bots<small>Placeholder bots are replaced when humans join</small></div><button type="button" class="switch' + (room.fillWithBots ? ' on' : '') + '" data-action="toggle-fill-bots" role="switch" aria-checked="' + (room.fillWithBots ? 'true' : 'false') + '" aria-label="Fill empty seats with bots"' + (settingsDisabled ? ' disabled' : '') + '></button></div>' +
          '<div class="setting-row"><div class="sr-label">Bot difficulty<small>Applies to placeholder bots and bot-controlled seats</small></div><div class="seg">' + diffBtns + '</div></div>' +
          (isHost ? '' : '<p class="panel-note">Only the host can change settings and start the round.</p>') +
        '</div>' +
        '<div class="lobby-actions">' + actionsHtml + '</div>' +
        '<p class="panel-note" style="text-align:center">Everyone starts with 1,000 play chips \u00b7 For entertainment only. Play chips have no real-money value.</p>' +
      '</div>';
    updateSoundButtons();
  }

  // ---------------------------------------------------------------------------
  // Table rendering
  // ---------------------------------------------------------------------------
  function playerBySeat(s, seat) {
    return s.players.find(function (p) { return p.seat === seat; }) || null;
  }

  function ownerName(s, seat) {
    if (seat === s.yourSeat) return 'You';
    var p = playerBySeat(s, seat);
    return p ? p.name : 'Player';
  }

  function cardHtml(card, extraClass, attrs) {
    var rank = R.rankOf(card);
    var suit = R.suitOf(card);
    var sym = R.SUIT_SYMBOL[suit];
    return '<div class="card ' + (R.isRed(card) ? 'red ' : '') + (extraClass || '') + '" ' + (attrs || '') +
      ' role="img" title="' + esc(R.cardName(card)) + '" aria-label="' + esc(R.cardAria(card)) + '">' +
      '<span class="c-corner">' + rank + '<small>' + sym + '</small></span>' +
      '<span class="c-big">' + sym + '</span>' +
      '<span class="c-corner bottom">' + rank + '<small>' + sym + '</small></span>' +
    '</div>';
  }

  /** Compact, readable card list, e.g. "2♠ 3♠ 4♠" — shown for melds and selected cards. */
  function cardsLabelText(cards) {
    return (cards || []).map(function (c) { return R.cardLabel(c); }).join(' ');
  }

  function selectionUi(s) {
    var selectedArr = Array.from(store.selectedCards);
    var actions = s.actions || {};
    var ownTurn = s.status === 'playing' && s.turnSeat === s.yourSeat;
    var isOwnDiscard = ownTurn && s.phase === 'awaiting_discard' && !!(actions.canMeld || actions.canSapaw || actions.canDiscard);
    var must = s.mustMeldCard || null;
    var meldOk = false;
    var sapawOk = false;
    var discardOk = false;
    var validTargets = [];
    var targetMeld = null;
    var chosenMeld = store.selectedMeldId !== null
      ? (s.melds || []).find(function (m) { return m.id === store.selectedMeldId; }) || null
      : null;
    if (isOwnDiscard && selectedArr.length > 0) {
      var includesMust = !must || selectedArr.indexOf(must) !== -1;
      meldOk = !!actions.canMeld && includesMust && R.isValidMeld(selectedArr);
      if (actions.canSapaw) {
        validTargets = (s.melds || []).filter(function (m) {
          return includesMust && R.canAddToMeld(m, selectedArr);
        });
        if (chosenMeld) targetMeld = validTargets.find(function (m) { return m.id === chosenMeld.id; }) || null;
        if (!targetMeld && validTargets.length > 0) targetMeld = validTargets[0];
      }
      sapawOk = !!actions.canSapaw && !!targetMeld;
      discardOk = !!actions.canDiscard && selectedArr.length === 1 && !must;
    }
    return {
      selectedArr: selectedArr,
      ownTurn: ownTurn,
      isOwnDiscard: isOwnDiscard,
      must: must,
      meldOk: meldOk,
      sapawOk: sapawOk,
      discardOk: discardOk,
      validTargets: validTargets,
      targetMeld: targetMeld,
      chosenMeld: chosenMeld,
    };
  }

  function opponentThinking(s, p) {
    if (s.status !== 'playing') return '';
    if (s.phase === 'draw_response' && s.drawChallenge) {
      var dc = s.drawChallenge;
      if (dc.caller === p.seat) return 'Called Draw!';
      if (dc.pending.indexOf(p.seat) !== -1) return 'Deciding: Fight or fold\u2026';
      if (dc.responses && dc.responses[p.seat] === 'fight') return 'Fighting the Draw!';
      if (dc.responses && dc.responses[p.seat] === 'fold') return 'Folded.';
      if (dc.eligible.indexOf(p.seat) === -1) return 'Auto-folded (no meld).';
      return '';
    }
    if (s.turnSeat === p.seat && p.isTurn) {
      return s.phase === 'awaiting_draw' ? 'Bot is drawing\u2026' : 'Choosing a discard\u2026';
    }
    return '';
  }

  function opponentHtml(s, p, side) {
    if (!p) return '';
    var tags = [];
    if (p.isDealer) tags.push('<span class="badge badge-gold">Dealer</span>');
    if (p.isBot) tags.push('<span class="badge badge-bot">\ud83e\udd16 Bot</span>');
    if (p.connected === false) tags.push('<span class="badge badge-red">Offline</span>');
    if (p.botControlled) tags.push('<span class="badge badge-dim">Bot playing</span>');
    if (p.hasMelded) tags.push('<span class="badge badge-ok">Melded</span>');
    if (p.burned) tags.push('<span class="badge badge-red">Burned</span>');
    var isTurn = s.status === 'playing' && !!p.isTurn;
    var isResponding = s.status === 'playing' && s.phase === 'draw_response' && s.drawChallenge && s.drawChallenge.pending.indexOf(p.seat) !== -1;
    var think = opponentThinking(s, p);
    var backs = '';
    var shown = Math.min(Number(p.handCount) || 0, 8);
    for (var i = 0; i < shown; i++) backs += '<div class="card back"></div>';
    var avatar = p.isBot ? '\ud83e\udd16' : (p.isYou ? '\ud83d\ude0e' : '\ud83d\ude42');
    return '' +
      '<div class="opponent ' + side + (isTurn ? ' is-turn' : '') + (isResponding ? ' is-responding' : '') + '">' +
        '<div class="opp-head">' +
          '<div class="opp-avatar" aria-hidden="true">' + avatar + '</div>' +
          '<div style="min-width:0"><div class="opp-name">' + esc(p.name) + '</div><div class="opp-chips">\u25c8 ' + Number(p.chips).toLocaleString() + ' chips</div></div>' +
        '</div>' +
        '<div class="opp-tags">' + tags.join('') + '</div>' +
        '<div class="opp-cards">' + backs + '<span class="opp-count">' + Number(p.handCount) + ' ' + (Number(p.handCount) === 1 ? 'card' : 'cards') + '</span></div>' +
        (think ? '<div class="opp-think">' + esc(think) + '</div>' : '') +
      '</div>';
  }

  function meldChipHtml(s, m, ui, newIds) {
    var own = m.owner === s.yourSeat;
    var clickable = ui.isOwnDiscard && !!(s.actions && s.actions.canSapaw);
    var isValidTarget = ui.validTargets.some(function (x) { return x.id === m.id; });
    var isTarget = (ui.targetMeld && ui.targetMeld.id === m.id) ||
      (ui.selectedArr.length === 0 && store.selectedMeldId === m.id);
    var pop = newIds && newIds.has(m.id) ? ' pop' : '';
    var cls = 'meld-chip' + (own ? ' own' : '') + (clickable ? ' clickable' : '') +
      (isValidTarget ? ' sapaw-valid' : '') + (isTarget ? ' sapaw-target' : '') +
      (m.touchedByOpponent ? ' touched' : '') + pop;
    var name = own ? 'You' : (playerBySeat(s, m.owner) || { name: 'Player' }).name;
    return '' +
      '<div class="' + cls + '" data-meld-id="' + m.id + '">' +
        '<div class="meld-meta">' +
          '<span class="m-owner' + (own ? ' own' : '') + '">' + esc(name) + '</span>' +
          '<span class="m-tag">' + esc(m.type) + '</span>' +
          (m.touchedByOpponent ? '<span class="m-touch">sapaw\u2019d</span>' : '') +
        '</div>' +
        '<div class="meld-cards">' + m.cards.map(function (c) { return cardHtml(c); }).join('') + '</div>' +
        '<div class="meld-cards-label" title="' + esc(m.cards.map(R.cardName).join(', ')) + '">' +
          esc(cardsLabelText(m.cards)) +
        '</div>' +
      '</div>';
  }

  function tableStatusHtml(s) {
    var cls = 'table-status';
    var main = '';
    var sub = '';
    var timer = '';
    var dc = s.drawChallenge;
    if (s.status === 'playing' && s.phase === 'draw_response' && dc) {
      var caller = playerBySeat(s, dc.caller) || { name: 'Opponent' };
      if (dc.youPending) {
        cls += ' your-turn fight-banner';
        main = '\u2694\ufe0f ' + caller.name + ' called Draw!';
        sub = 'Fight with your hand or fold.';
      } else if (!dc.pending.length) {
        main = caller.name + ' called Draw!';
        sub = 'Resolving the challenge\u2026';
      } else {
        var pendingNames = dc.pending.map(function (seat) { return ownerName(s, seat); }).join(', ');
        main = caller.name + ' called Draw!';
        sub = 'Waiting for ' + pendingNames + ' to Fight or Fold\u2026';
      }
    } else if (s.status === 'playing') {
      var t = playerBySeat(s, s.turnSeat);
      if (s.turnDeadline && (s.phase === 'awaiting_draw' || s.phase === 'awaiting_discard')) {
        timer = '<div class="turn-countdown" id="turn-countdown" data-deadline="' + Number(s.turnDeadline) + '">Turn time: 1:00</div>';
      }
      if (s.turnSeat === s.yourSeat) {
        cls += ' your-turn';
        main = s.opening ? 'Your opening discard' : 'Your turn';
        if (s.phase === 'awaiting_draw') sub = 'Draw from stock, take the discard, or call Draw.';
        else if (s.opening) sub = 'You are the dealer: discard one card to begin.';
        else sub = 'Meld, sapaw, or discard to end your turn.';
      } else if (t) {
        main = t.name + '\u2019s turn';
        if (s.phase === 'awaiting_draw') sub = t.isBot ? 'Bot is drawing\u2026' : 'Drawing\u2026';
        else sub = t.isBot ? 'Bot is choosing a discard\u2026' : 'Choosing a discard\u2026';
      }
    } else if (s.status === 'round_over') {
      main = 'Round complete';
      sub = 'Check the results below.';
    }
    return '<div class="' + cls + '" id="table-status"><div class="ts-main">' + esc(main) + '</div><div class="ts-sub">' + esc(sub) + '</div>' + timer + '</div>';
  }

  function updateTurnCountdown() {
    var node = el('turn-countdown');
    if (!node) return;
    var secondsLeft = Math.max(0, Math.ceil((Number(node.getAttribute('data-deadline')) - Date.now()) / 1000));
    var minutes = Math.floor(secondsLeft / 60);
    var seconds = String(secondsLeft % 60).padStart(2, '0');
    node.textContent = 'Auto-discard in ' + minutes + ':' + seconds;
    node.classList.toggle('urgent', secondsLeft <= 10);
  }

  function actionAreaHtml(s, ui) {
    var prompt = '';
    var buttons = '';
    var dc = s.drawChallenge;
    var inChallenge = s.status === 'playing' && s.phase === 'draw_response' && dc;
    var me = playerBySeat(s, s.yourSeat) || { hasMelded: false };

    if (inChallenge) {
      var caller = playerBySeat(s, dc.caller) || { name: 'Opponent' };
      if (dc.youPending) {
        prompt = '<strong>' + esc(caller.name) + ' called Draw!</strong> Fight with your hand, or fold and let them take the pot.';
        buttons = '<button type="button" class="btn btn-fight" data-action="respond-fight">\u2694\ufe0f Fight</button>' +
          '<button type="button" class="btn btn-fold" data-action="respond-fold">Fold</button>';
      } else if (dc.caller === s.yourSeat) {
        prompt = '<strong>You called Draw!</strong> Waiting for opponents to Fight or Fold\u2026';
      } else {
        prompt = '<strong>' + esc(caller.name) + ' called Draw!</strong> Waiting for responses\u2026';
      }
    } else if (s.status === 'playing' && s.turnSeat === s.yourSeat && s.phase === 'awaiting_draw') {
      prompt = '<strong>Your turn.</strong> Tap the stock to draw, tap the discard to take it, or call Draw.';
      if (s.actions.canCallDraw) {
        buttons += '<button type="button" class="btn btn-call-draw" data-action="call-draw">\ud83d\udce3 Call Draw</button>';
      } else if (me.hasMelded) {
        var own = (s.melds || []).filter(function (m) { return m.owner === s.yourSeat; });
        if (own.length && own.every(function (m) { return m.touchedByOpponent; })) {
          prompt += ' Draw is blocked: an opponent sapaw\u2019d your exposed meld.';
        }
      }
    } else if (s.status === 'playing' && s.turnSeat === s.yourSeat && s.phase === 'awaiting_discard') {
      var sel = ui.selectedArr;
      var must = ui.must;
      var selText = cardsLabelText(sel);
      if (s.opening) {
        if (sel.length === 0) prompt = '<strong>You\u2019re the dealer.</strong> Tap one card, then Discard to open the round.';
        else if (sel.length === 1) prompt = 'Opening discard: <strong>' + esc(selText) + '</strong> \u2014 tap Discard to start the round.';
        else prompt = 'Select only one card to discard.';
        buttons = '<button type="button" class="btn btn-discard" data-action="do-discard"' + (ui.discardOk ? '' : ' disabled') + '>Discard</button>';
      } else if (sel.length === 0) {
        if (must) {
          prompt = '<strong>You took ' + esc(R.cardLabel(must)) + ' from the discard.</strong> Tap it together with cards that meld or sapaw immediately.';
        } else if (ui.chosenMeld) {
          prompt = '<strong>Target meld chosen.</strong> Tap cards from your hand to sapaw onto ' + esc(ownerName(s, ui.chosenMeld.owner)) + '\u2019s ' + esc(ui.chosenMeld.type) + '.';
        } else {
          prompt = '<strong>Your turn.</strong> Tap cards to select, then Meld, Sapaw, or Discard.';
        }
      } else {
        if (must && sel.indexOf(must) === -1) {
          prompt = '<strong>Meld ' + esc(R.cardLabel(must)) + ' first.</strong> Your selection (' + esc(selText) + ') must include the card you took from the discard.';
        } else if (ui.meldOk) {
          prompt = 'Valid ' + (R.isSet(sel) ? 'set' : 'run') + ' <strong>' + esc(selText) + '</strong> \u2014 tap Meld to expose it.';
        } else if (ui.sapawOk) {
          prompt = 'Tap Sapaw to add <strong>' + esc(selText) + '</strong> to ' + esc(ownerName(s, ui.targetMeld.owner)) + '\u2019s ' + esc(ui.targetMeld.type) + '.';
        } else if (ui.discardOk) {
          prompt = 'Tap Discard to end your turn with <strong>' + esc(selText) + '</strong>.';
        } else {
          prompt = 'Pick a valid set/run to Meld, a highlighted meld to Sapaw, or one card to Discard. Selection: <strong>' + esc(selText) + '</strong>.';
        }
        if (s.actions.canMeld) {
          buttons += '<button type="button" class="btn btn-meld" data-action="do-meld"' + (ui.meldOk ? '' : ' disabled') + '>Meld</button>';
        }
        if (s.actions.canSapaw) {
          var tgt = ui.targetMeld ? ' \u2192 ' + esc(ownerName(s, ui.targetMeld.owner)) : '';
          buttons += '<button type="button" class="btn btn-sapaw" data-action="do-sapaw"' + (ui.sapawOk ? '' : ' disabled') + '>Sapaw' + tgt + '</button>';
        }
        if (s.actions.canDiscard) {
          buttons += '<button type="button" class="btn btn-discard" data-action="do-discard"' + (ui.discardOk ? '' : ' disabled') + '>Discard</button>';
        }
      }
    } else if (s.status === 'playing') {
      var t = playerBySeat(s, s.turnSeat);
      if (t) prompt = 'Waiting for <strong>' + esc(t.name) + '</strong>' + (t.botControlled ? ' (bot playing)' : '') + '\u2026';
      else prompt = 'Waiting\u2026';
    } else {
      prompt = '';
    }

    return '<div class="action-prompt">' + prompt + '</div>' + (buttons ? '<div class="action-buttons">' + buttons + '</div>' : '');
  }

  /** Private hand groups organize cards locally; only their explicit action exposes a meld. */
  function buildTrayHtml(s) {
    var actions = s.actions || {};
    var must = s.mustMeldCard || null;
    var yourTurn = s.status === 'playing' && s.turnSeat === s.yourSeat && s.phase === 'awaiting_discard';
    var groups = store.handGroups.groups;
    var setNumber = 0;
    var groupHtml = groups.map(function (group) {
      var build = group.cards;
      var title = build.length ? 'Set ' + (++setNumber) : 'Drop cards to create a set';
      var includesMust = !must || build.indexOf(must) !== -1;
      var type = R.getMeldType(build);
      var meldOk = yourTurn && !!actions.canMeld && !!type && includesMust;
      var targets = (s.melds || []).filter(function (m) {
        return includesMust && R.canAddToMeld(m, build);
      });
      var sapawTarget = targets.find(function (m) { return m.id === store.selectedMeldId; }) || targets[0] || null;
      var sapawOk = yourTurn && !!actions.canSapaw && build.length > 0 && !!sapawTarget;

      var hint = !build.length
        ? 'Drop cards here to start a private set. Another space appears automatically.'
        : (type
          ? 'Private ' + esc(type) + ': ' + esc(cardsLabelText(build)) + '.'
          : 'Keep arranging: ' + esc(cardsLabelText(build)));
      if (build.length && must && !includesMust) hint += ' Include ' + esc(R.cardLabel(must)) + ' (taken from discard) before playing.';

      var buttons = '';
      if (build.length) {
        buttons += '<button type="button" class="btn btn-ghost btn-sm" data-action="build-clear" data-group-id="' + group.id + '">Return cards</button>';
        if (meldOk) {
          buttons += '<button type="button" class="btn btn-meld" data-action="build-meld" data-group-id="' + group.id + '">Meld ' + esc(cardsLabelText(build)) + '</button>';
        }
        if (sapawOk) {
          buttons += '<button type="button" class="btn btn-sapaw" data-action="build-sapaw" data-group-id="' + group.id + '">Sapaw \u2192 ' +
            esc(sapawTarget.owner === s.yourSeat ? 'You' : (playerBySeat(s, sapawTarget.owner) || { name: 'Player' }).name) + '</button>';
        }
      }

      var cardsHtml = build.map(function (c) {
        return '<div class="build-card" data-card="' + c + '" data-group-id="' + group.id + '" title="' + esc(R.cardName(c)) + '">' +
          cardHtml(c) +
          '<span class="bc-remove" aria-hidden="true">\u00d7</span>' +
        '</div>';
      }).join('');

      return '<div class="build-tray" data-group-id="' + group.id + '">' +
        '<div class="bt-head"><span class="bt-title">' + title + '</span><span class="bt-hint">' + hint + '</span></div>' +
        (build.length ? '<div class="bt-cards">' + cardsHtml + '</div>' : '') +
        (buttons ? '<div class="bt-actions">' + buttons + '</div>' : '') +
      '</div>';
    }).join('');

    return '<div class="private-sets">' +
      '<div class="private-sets-head"><strong>My private sets</strong><span>Valid sets and runs are grouped privately as cards arrive; nothing is exposed until you press Meld.</span>' +
        '<button type="button" class="btn btn-ghost btn-sm" data-action="auto-arrange">Auto arrange</button></div>' +
      groupHtml +
    '</div>';
  }

  function buildTableHtml(s, newIds, dealAnim) {
    var me = playerBySeat(s, s.yourSeat) || { name: 'You', chips: s.chips || 0 };
    var left = playerBySeat(s, (s.yourSeat + 1) % 3);
    var right = playerBySeat(s, (s.yourSeat + 2) % 3);
    var actions = s.actions || {};
    var ui = selectionUi(s);
    var room = s.room || {};
    var myTurn = s.status === 'playing' && s.turnSeat === s.yourSeat;
    var streakPlayer = Number.isInteger(room.potStreakSeat) ? playerBySeat(s, room.potStreakSeat) : null;
    var potTitle = streakPlayer
      ? streakPlayer.name + ' is on a win streak. Win this round to claim the carryover pot.'
      : 'The carryover pot is claimed after the same player wins two rounds in a row.';

    var roomLabel = room.mode === 'bots'
      ? '<strong>PRACTICE</strong> vs Bots'
      : '<strong>' + esc(room.code || '') + '</strong> ' + (room.isPublic ? 'Public' : 'Private');

    var melds = s.melds || [];
    var meldsHtml = melds.length
      ? melds.map(function (m) { return meldChipHtml(s, m, ui, newIds); }).join('')
      : '<div class="melds-empty">No exposed melds yet.<br>Meld a set (3\u20134 of a kind) or run (3+ same suit) on your turn \u2014 or sapaw onto any meld here.</div>';

    var stockCount = Number(s.stockCount) || 0;
    var stockInner = stockCount > 0
      ? '<div class="card back"></div>' + (stockCount > 1 ? '<div class="card back"></div>' : '')
      : '<div class="empty-discard">\u2715</div>';
    var stockPile = '' +
      '<button type="button" id="stock-pile" class="pile stock-pile' + (actions.canDrawStock ? ' actionable' : '') + '" aria-label="Draw from stock. ' + stockCount + ' cards left." aria-disabled="' + (actions.canDrawStock ? 'false' : 'true') + '">' +
        '<div class="pile-stack">' + stockInner + '</div>' +
        '<span class="pile-label">Stock</span>' +
        '<span class="pile-count">' + stockCount + ' left</span>' +
      '</button>';

    var top = s.topDiscard;
    var discardStack = top
      ? (actions.canTakeDiscard ? '<span class="action-hint">Take ' + R.cardLabel(top) + '</span>' : '') + cardHtml(top)
      : '<div class="empty-discard">\u2014</div>';
    var discardPile = '' +
      '<div class="pile-wrap">' +
        '<button type="button" id="discard-pile" class="pile discard-pile' + (actions.canTakeDiscard ? ' actionable' : '') + '" aria-label="Discard pile. Top card: ' + (top ? esc(R.cardAria(top)) : 'none') + '." aria-disabled="' + (actions.canTakeDiscard ? 'false' : 'true') + '">' +
          '<div class="pile-stack">' + discardStack + '</div>' +
          '<span class="pile-label">Discards</span>' +
          '<span class="pile-count">' + (Number(s.discardCount) || 0) + ' ' + ((Number(s.discardCount) || 0) === 1 ? 'card' : 'cards') + '</span>' +
        '</button>' +
        '<button type="button" class="pile-view-btn" data-action="view-discards" title="View every discarded card">View all \u2192</button>' +
      '</div>';

    // Cards staged in the build tray are shown there instead of in the hand.
    var groupedCards = new Set();
    store.handGroups.groups.forEach(function (group) {
      group.cards.forEach(function (card) { groupedCards.add(card); });
    });
    var visibleHand = (s.hand || []).filter(function (c) { return !groupedCards.has(c); });
    var sortedHand = orderHand(visibleHand, s);
    var handCards = sortedHand.map(function (card, i) {
      var cls = [];
      if (store.selectedCards.has(card)) cls.push('selected');
      if (s.mustMeldCard === card) cls.push('must-meld');
      if (dealAnim) cls.push('deal-in');
      var style = dealAnim ? 'style="animation-delay:' + Math.min(i * 26, 300) + 'ms"' : '';
      return cardHtml(card, cls.join(' '), 'data-card="' + card + '" ' + style);
    }).join('');
    var handHtml = (s.hand || []).length
      ? handCards
      : '<div class="hand-empty-hint">No cards in hand.</div>';

    return '' +
      '<div class="table-wrap">' +
        '<header class="table-topbar">' +
          '<div class="room-badge">' + roomLabel + '</div>' +
          '<div class="pot-badge" title="' + esc(potTitle) + '"><span>POT</span><strong>\u25c8 ' + Number(s.pot).toLocaleString() + '</strong></div>' +
          '<div class="top-actions">' +
            '<button type="button" class="icon-btn" data-action="toggle-sound" aria-label="Toggle sound">' + soundIcon() + '</button>' +
            '<button type="button" class="text-btn" data-action="open-rules">Rules</button>' +
            '<button type="button" class="text-btn leave-btn" data-action="table-leave">Leave</button>' +
          '</div>' +
        '</header>' +
        '<div class="opponents">' + opponentHtml(s, left, 'left') + opponentHtml(s, right, 'right') + '</div>' +
        '<section class="table-center" aria-label="Table">' +
          '<div class="melds-row" id="melds-row">' + meldsHtml + '</div>' +
          '<div class="piles-row">' + stockPile + tableStatusHtml(s) + discardPile + '</div>' +
        '</section>' +
        '<section class="self-area' + (myTurn ? ' your-turn' : '') + '">' +
          '<div class="self-header">' +
            '<div class="self-id">' +
              '<span class="me-name">' + esc(me.name) + '</span>' +
              (me.isHost ? '<span class="badge badge-gold">Host</span>' : '') +
              (me.isDealer ? '<span class="badge badge-gold">Dealer</span>' : '') +
              '<span class="me-chips">\u25c8 ' + Number(me.chips).toLocaleString() + '</span>' +
            '</div>' +
            '<div class="self-tools">' +
              '<span class="hand-points" title="Unmatched points; complete sets and runs are excluded">' + unmatchedPoints(s.hand || []) + ' pts</span>' +
              '<button type="button" class="sort-btn" data-action="toggle-sort" title="Cycle suit / rank / custom order">Sort: <strong>' + (store.sortMode === 'suit' ? 'Suit' : (store.sortMode === 'rank' ? 'Rank' : 'Custom')) + '</strong></button>' +
            '</div>' +
          '</div>' +
          '<div class="action-bar" id="action-bar">' + actionAreaHtml(s, ui) + '</div>' +
          buildTrayHtml(s) +
          '<div id="hand" class="hand' + (ui.isOwnDiscard ? '' : ' readonly') + '">' + handHtml + '</div>' +
        '</section>' +
      '</div>';
  }

  function renderTable() {
    var root = el('table-root');
    var s = store.view;
    if (!root || !s) return;
    var newIds = store.newMeldIds;
    store.newMeldIds = new Set();
    var dealAnim = store.dealAnim;
    store.dealAnim = false;
    var html = buildTableHtml(s, newIds, dealAnim);
    if (s.status === 'round_over' && s.summary) html += summaryHtml(s);
    root.innerHTML = html;
    updateSoundButtons();
    updateTurnCountdown();
  }

  // ---------------------------------------------------------------------------
  // Round summary overlay
  // ---------------------------------------------------------------------------
  function summaryHtml(s) {
    var sum = s.summary;
    if (!sum) return '';
    var yourSeat = s.yourSeat;
    var winners = sum.winners || [];
    var youWon = winners.indexOf(yourSeat) !== -1;
    function namesOf(seats) {
      return (seats || []).map(function (seat) {
        var p = playerBySeat(s, seat);
        return seat === yourSeat ? 'You' : (p ? p.name : 'Player');
      });
    }
    var winnerNames = namesOf(winners).join(' & ');
    var title = '';
    var desc = '';
    if (sum.reason === 'tongits') {
      title = youWon ? 'Tongits! You win! \ud83c\udf89' : 'Tongits! ' + winnerNames + ' wins';
      desc = (youWon ? 'You' : winnerNames) + ' emptied their hand! Every opponent pays the winner a 1\u00d7 ante bonus' +
        (sum.burned && sum.burned.length ? '; burned opponents pay an extra 1\u00d7 ante.' : '.');
    } else if (sum.reason === 'draw_fold') {
      title = 'Draw! ' + winnerNames + ' wins the round';
      desc = winnerNames + ' called Draw and nobody chose to Fight, so everyone else folded.' +
        (sum.burned && sum.burned.length ? ' Players with no exposed meld paid the burn penalty.' : '');
    } else if (sum.reason === 'draw_fight') {
      title = winners.length > 1 ? 'Draw Fight! Round tied' : 'Draw Fight! ' + winnerNames + ' wins';
      var callerName = namesOf([sum.caller])[0] || 'The caller';
      var fighterNames = namesOf(sum.challengers || []).join(', ');
      desc = callerName + ' called Draw' + (fighterNames ? ' and ' + fighterNames + ' fought back' : '') +
        '. Lowest unmatched points wins; a fighter beats the caller on a tie. No Tongits bonus on a Draw.';
    } else if (sum.reason === 'stock') {
      title = winners.length > 1 ? 'Stock exhausted \u2014 round tied' : 'Stock exhausted \u2014 ' + winnerNames + ' wins';
      var everyoneBurned = (sum.players || []).every(function (p) { return !p.melded; });
      desc = (everyoneBurned
        ? 'Everyone was burned, so the lowest unmatched points among all three players wins the round (house fallback). '
        : 'The lowest unmatched points among non-burned players wins. ') +
        'Burned players pay 1\u00d7 ante.';
    } else {
      title = 'Round complete';
      desc = 'Winners: ' + winnerNames;
    }

    desc += sum.potAwarded
      ? ' ' + winnerNames + ' claimed the \u25c8 ' + Number(sum.pot).toLocaleString() + ' carryover pot by winning two rounds in a row.'
      : ' The \u25c8 ' + Number(sum.pot).toLocaleString() + ' pot carries over; the same player must win two rounds in a row to claim it.';

    var pools = sum.pools || {};
    var poolHtml = '<span class="pool-chip">Ante <b>\u25c8 ' + Number(sum.ante) + '</b></span>' +
      '<span class="pool-chip">' + (sum.potAwarded ? 'Pot claimed' : 'Carryover pot') + ' <b>\u25c8 ' + Number(sum.pot).toLocaleString() + '</b></span>';
    if (pools.tongitsBonus) poolHtml += '<span class="pool-chip">Tongits bonus <b>\u25c8 ' + Number(pools.tongitsBonus) + '</b></span>';
    if (pools.burnPenalty) poolHtml += '<span class="pool-chip">Burn penalties <b>\u25c8 ' + Number(pools.burnPenalty) + '</b></span>';

    var sps = sum.players || [];
    var ordered = sps.filter(function (p) { return p.seat === yourSeat; }).concat(sps.filter(function (p) { return p.seat !== yourSeat; }));
    var playersHtml = ordered.map(function (sp) {
      var vp = playerBySeat(s, sp.seat) || {};
      var name = vp.name || sp.name || 'Player';
      var isYou = sp.seat === yourSeat;
      var net = Number(sp.net) || 0;
      var tags = [];
      if (isYou) tags.push('<span class="badge badge-ok">You</span>');
      if (vp.isBot) tags.push('<span class="badge badge-bot">Bot</span>');
      if (sp.winner) tags.push('<span class="badge badge-gold">\ud83c\udfc6 Winner</span>');
      if (sp.burned) tags.push('<span class="badge badge-red">Burned</span>');
      if (sp.melded) tags.push('<span class="badge badge-ok">Exposed meld</span>');
      if (sp.seat === sum.caller) tags.push('<span class="badge badge-dim">Called Draw</span>');
      if ((sum.challengers || []).indexOf(sp.seat) !== -1) tags.push('<span class="badge badge-dim">Fought Draw</span>');
      var handHtml = (sp.hand || []).length
        ? sp.hand.map(function (c) { return cardHtml(c); }).join('')
        : '<span class="no-cards">Empty hand \u2014 Tongits!</span>';
      var netCls = net > 0 ? 'pos' : (net < 0 ? 'neg' : 'zero');
      var netText = (net > 0 ? '+' : '') + Number(net).toLocaleString();
      var metaBits = ['Chips ' + Number(sp.chipsBefore).toLocaleString() + ' \u2192 ' + Number(sp.chipsAfter).toLocaleString()];
      if (sp.paid && Number(sp.paid.total) > 0) metaBits.push('Paid \u25c8 ' + Number(sp.paid.total));
      if (sp.received && Number(sp.received.sideTotal) > 0) metaBits.push('Side winnings \u25c8 ' + Number(sp.received.sideTotal));
      return '' +
        '<div class="summary-player' + (sp.winner ? ' winner' : '') + (isYou ? ' is-you' : '') + '">' +
          '<div class="sp-head">' +
            '<div class="sp-name">' + esc(name) + tags.join('') + '</div>' +
            '<div class="sp-net ' + netCls + '">' + netText + '</div>' +
          '</div>' +
          '<div class="sp-body">' +
            '<div class="sp-hand">' + handHtml + '</div>' +
            '<div class="sp-points"><b>' + Number(sp.points) + '</b>pts</div>' +
          '</div>' +
          '<div class="sp-meta">' + esc(metaBits.join(' \u00b7 ')) + '</div>' +
        '</div>';
    }).join('');

    var room = s.room || {};
    var you = s.you || {};
    var hostName = '';
    s.players.forEach(function (p) { if (p.seat === room.hostSeat) hostName = p.name; });
    var actionsHtml = '';
    if (room.canRebuy) {
      actionsHtml += '<button type="button" class="btn btn-felt" data-action="table-rebuy">Rebuy +' + Number(room.rebuyAmount || 1000).toLocaleString() + ' play chips</button>';
    }
    if (you.isHost) {
      if (room.canStart) {
        actionsHtml += '<button type="button" class="btn btn-gold btn-lg" data-action="table-play-again">Play again \u00b7 ante ' + Number(room.ante) + ' \u2660</button>';
      } else {
        actionsHtml += '<button type="button" class="btn btn-gold btn-lg" disabled>Play again</button>';
        if (room.startBlockedReason) actionsHtml += '<p class="summary-wait">' + esc(room.startBlockedReason) + '</p>';
      }
    } else {
      actionsHtml += '<p class="summary-wait">Waiting for host ' + esc(hostName || 'the host') + ' to start the next round\u2026</p>';
    }
    actionsHtml += '<button type="button" class="btn btn-danger" data-action="table-leave">Leave table</button>';

    return '' +
      '<div class="summary-overlay" role="dialog" aria-modal="true" aria-label="Round summary">' +
        '<div class="summary-sheet">' +
          '<div class="summary-head">' +
            '<div class="summary-kicker">Round ' + Number(sum.roundId) + ' complete</div>' +
            '<div class="summary-title">' + esc(title) + '</div>' +
            '<p class="summary-desc">' + esc(desc) + '</p>' +
          '</div>' +
          '<div class="summary-pools">' + poolHtml + '</div>' +
          '<div class="summary-players">' + playersHtml + '</div>' +
          '<div class="summary-actions">' + actionsHtml + '</div>' +
        '</div>' +
      '</div>';
  }

  // ---------------------------------------------------------------------------
  // Synthesized WebAudio sound effects (no audio files needed)
  // ---------------------------------------------------------------------------
  var audioCtx = null;

  function getAudio() {
    if (!store.soundOn) return null;
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended' && typeof audioCtx.resume === 'function') audioCtx.resume().catch(function () {});
      return audioCtx;
    } catch (e) { return null; }
  }

  function tone(freq, offset, dur, type, vol, endFreq) {
    var ctx = getAudio();
    if (!ctx) return;
    try {
      var t0 = ctx.currentTime + (offset || 0);
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = type || 'sine';
      osc.frequency.setValueAtTime(freq, t0);
      if (endFreq) osc.frequency.exponentialRampToValueAtTime(Math.max(1, endFreq), t0 + dur);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol || 0.04), t0 + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.03);
    } catch (e) { /* audio is optional */ }
  }

  function sfx(name) {
    if (!store.soundOn) return;
    switch (name) {
      case 'click': tone(600, 0, 0.045, 'triangle', 0.028); break;
      case 'select': tone(780, 0, 0.05, 'triangle', 0.03, 900); break;
      case 'deal':
        tone(360, 0, 0.06, 'triangle', 0.035); tone(460, 0.06, 0.06, 'triangle', 0.035); tone(560, 0.12, 0.08, 'triangle', 0.035);
        break;
      case 'draw': tone(500, 0, 0.07, 'triangle', 0.04, 720); break;
      case 'take': tone(420, 0, 0.06, 'triangle', 0.04, 620); tone(640, 0.06, 0.07, 'triangle', 0.04, 840); break;
      case 'discard': tone(270, 0, 0.09, 'sine', 0.05, 170); break;
      case 'meld': [523.25, 659.25, 783.99].forEach(function (f, i) { tone(f, i * 0.07, 0.11, 'triangle', 0.045); }); break;
      case 'sapaw': tone(587.33, 0, 0.1, 'triangle', 0.042); tone(739.99, 0.07, 0.12, 'triangle', 0.042); break;
      case 'callDraw': tone(660, 0, 0.11, 'square', 0.03); tone(880, 0.13, 0.17, 'square', 0.03); break;
      case 'fight': tone(220, 0, 0.12, 'sawtooth', 0.042, 330); tone(330, 0.12, 0.14, 'sawtooth', 0.042, 440); break;
      case 'fold': tone(330, 0, 0.13, 'sine', 0.045, 220); break;
      case 'turn': tone(783.99, 0, 0.12, 'sine', 0.05); tone(1046.5, 0.09, 0.17, 'sine', 0.045); break;
      case 'win': [523.25, 659.25, 783.99, 1046.5].forEach(function (f, i) { tone(f, i * 0.11, 0.3, 'triangle', 0.05); }); break;
      case 'lose': [392, 329.63, 261.63].forEach(function (f, i) { tone(f, i * 0.13, 0.26, 'sine', 0.045); }); break;
      case 'error': tone(180, 0, 0.14, 'square', 0.028, 120); break;
      default: break;
    }
  }

  function playStateSounds(prev, state, newRound, prevKey, newKey) {
    if (newRound && state.status === 'playing') { sfx('deal'); return; }
    if (prevKey !== newKey && state.lastEvent) {
      var type = state.lastEvent.type;
      if (type === 'drawStock') sfx('draw');
      else if (type === 'takeDiscard') sfx('take');
      else if (type === 'meld') sfx('meld');
      else if (type === 'sapaw') sfx('sapaw');
      else if (type === 'discard') sfx('discard');
      else if (type === 'callDraw') sfx('callDraw');
      else if (type === 'fight') sfx('fight');
      else if (type === 'fold') sfx('fold');
      else if (type === 'roundEnd') {
        var won = state.summary && state.summary.winners.indexOf(state.yourSeat) !== -1;
        sfx(won ? 'win' : 'lose');
      }
    }
    if (!newRound && state.status === 'playing' && prev && state.turnSeat === state.yourSeat && prev.turnSeat !== state.turnSeat) {
      sfx('turn');
    }
  }

  // ---------------------------------------------------------------------------
  // Player actions: lobby / table management requests
  // ---------------------------------------------------------------------------
  function setBtnBusy(btn, busy, busyText) {
    if (!btn) return;
    if (busy) {
      if (!btn.dataset.originalHtml) btn.dataset.originalHtml = btn.innerHTML;
      btn.disabled = true;
      btn.textContent = busyText;
    } else {
      btn.disabled = false;
      if (btn.dataset.originalHtml) { btn.innerHTML = btn.dataset.originalHtml; delete btn.dataset.originalHtml; }
    }
  }

  function doStartBots(btn) {
    var nickname = ensureNickname();
    if (!nickname) return;
    sfx('click');
    setBtnBusy(btn, true, 'Dealing\u2026');
    emitAck('bots:start', { nickname: nickname, ante: store.botsConfig.ante, difficulty: store.botsConfig.difficulty }).then(function (res) {
      if (res.ok) { closeModal(); } else { setBtnBusy(btn, false); }
    });
  }

  function doPeopleCreate(btn) {
    var nickname = ensureNickname();
    if (!nickname) return;
    sfx('click');
    setBtnBusy(btn, true, 'Creating room\u2026');
    emitAck('people:create', { nickname: nickname }).then(function (res) {
      if (!res.ok) setBtnBusy(btn, false);
    });
  }

  function doPeopleQuick(btn) {
    var nickname = ensureNickname();
    if (!nickname) return;
    sfx('click');
    setBtnBusy(btn, true, 'Finding a table\u2026');
    emitAck('people:quick', { nickname: nickname }).then(function (res) {
      if (!res.ok) setBtnBusy(btn, false);
    });
  }

  function doPeopleJoin(btn, explicitCode) {
    var input = el('join-code-input');
    var raw = explicitCode !== undefined ? explicitCode : (input ? input.value : store.joinCode);
    var code = String(raw || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    if (code.length !== 4) {
      toast('Enter the 4-letter room code.', 'error');
      if (input) input.focus();
      return;
    }
    store.joinCode = code;
    if (input) input.value = code;
    var nickname = ensureNickname();
    if (!nickname) return;
    sfx('click');
    if (btn) { btn.dataset.originalHtml = btn.innerHTML; setBtnBusy(btn, true, 'Joining\u2026'); }
    emitAck('people:join', { nickname: nickname, code: code }).then(function (res) {
      if (res.ok) {
        store.pendingRoomCode = null;
        store.joinCode = '';
        clearRoomFromUrl();
        syncInviteBanner();
      } else if (btn) {
        setBtnBusy(btn, false);
      }
    });
  }

  function doJoinTable(btn, code) {
    doPeopleJoin(btn, code);
  }

  function doTableStart(btn) {
    var s = store.view;
    if (!s || !s.room || !s.room.isHost || !s.room.canStart) return;
    sfx('click');
    setBtnBusy(btn, true, 'Starting\u2026');
    emitAck('table:start', {}).then(function (res) { if (!res.ok) setBtnBusy(btn, false); });
  }

  function doPlayAgain(btn) {
    var s = store.view;
    if (!s || !s.room || !s.room.isHost || !s.you || !s.you.isHost || !s.room.canStart) return;
    sfx('click');
    setBtnBusy(btn, true, 'Starting\u2026');
    emitAck('table:playAgain', {}).then(function (res) { if (!res.ok) setBtnBusy(btn, false); });
  }

  function doRebuy(btn) {
    var s = store.view;
    if (!s || !s.room || !s.room.canRebuy) return;
    sfx('click');
    setBtnBusy(btn, true, 'Adding chips\u2026');
    emitAck('table:rebuy', {}).then(function (res) { if (!res.ok) setBtnBusy(btn, false); });
  }

  function doLeave(btn) {
    var s = store.view;
    if (s && s.status === 'playing') {
      var ok = window.confirm('Leave this table? A bot will take over your seat for the rest of the round.');
      if (!ok) return;
    }
    sfx('click');
    if (btn) btn.disabled = true;
    emitAck('table:leave', {}).then(function (res) {
      if (res.ok) {
        store.view = null;
        clearSelection();
        store.pendingRoomCode = null;
        store.joinCode = '';
        clearRoomFromUrl();
        syncInviteBanner();
        if (Array.isArray(res.tables)) store.lobbyTables = res.tables;
        showScreen('landing');
        toast('You left the table.');
      } else if (btn) {
        btn.disabled = false;
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Game actions (sent to the authoritative server)
  // ---------------------------------------------------------------------------
  function emitAction(action) {
    if (store.actionInFlight) return;
    store.actionInFlight = true;
    emitAck('game:action', { action: action }).then(function () {
      store.actionInFlight = false;
    });
  }

  function doMeld() {
    var s = store.view;
    if (!s || s.status !== 'playing') return;
    var ui = selectionUi(s);
    if (!ui.meldOk) { toast('Select a valid set or run first.', 'error'); sfx('error'); return; }
    emitAction({ type: 'meld', cards: ui.selectedArr.slice() });
  }

  function doSapaw() {
    var s = store.view;
    if (!s || s.status !== 'playing') return;
    var ui = selectionUi(s);
    if (!ui.sapawOk || !ui.targetMeld) { toast('Select cards and a highlighted meld to sapaw.', 'error'); sfx('error'); return; }
    emitAction({ type: 'sapaw', meldId: ui.targetMeld.id, cards: ui.selectedArr.slice() });
  }

  function doBuildMeld(groupId) {
    var s = store.view;
    var group = getHandGroup(groupId);
    var build = group ? group.cards.slice() : [];
    if (!s || s.status !== 'playing' || !R.isValidMeld(build)) { toast('Build a valid set or run first.', 'error'); sfx('error'); return; }
    var must = s.mustMeldCard || null;
    if (must && build.indexOf(must) === -1) { toast('Include the card you took from the discard.', 'error'); sfx('error'); return; }
    if (s.turnSeat !== s.yourSeat || s.phase !== 'awaiting_discard' || !(s.actions || {}).canMeld) {
      toast('You can lay down a meld on your turn after drawing.', 'error'); sfx('error'); return;
    }
    emitAction({ type: 'meld', cards: build });
  }

  function doBuildSapaw(groupId) {
    var s = store.view;
    var group = getHandGroup(groupId);
    var build = group ? group.cards.slice() : [];
    if (!s || s.status !== 'playing' || !build.length) return;
    var must = s.mustMeldCard || null;
    if (must && build.indexOf(must) === -1) { toast('Include the card you took from the discard.', 'error'); sfx('error'); return; }
    var targets = (s.melds || []).filter(function (m) { return R.canAddToMeld(m, build); });
    var target = store.selectedMeldId !== null
      ? targets.find(function (m) { return m.id === store.selectedMeldId; }) || null
      : null;
    if (!target) target = targets[0] || null;
    if (!target || !actionsCanSapaw(s) || s.turnSeat !== s.yourSeat || s.phase !== 'awaiting_discard') {
      toast('Sapaw needs a compatible exposed meld on your turn.', 'error'); sfx('error'); return;
    }
    emitAction({ type: 'sapaw', meldId: target.id, cards: build });
  }

  function actionsCanSapaw(s) {
    return !!(s.actions && s.actions.canSapaw);
  }

  function doBuildClear(groupId) {
    var group = getHandGroup(groupId);
    if (!group) return;
    store.handGroups.groups = store.handGroups.groups.filter(function (item) { return item.id !== group.id; });
    ensureEmptyHandGroup();
    store.selectedMeldId = null;
    saveHandGroups();
    sfx('click');
    renderTable();
  }

  function getHandGroup(groupId) {
    return store.handGroups.groups.find(function (group) { return group.id === Number(groupId); }) || null;
  }

  function doDiscard() {
    var s = store.view;
    if (!s || s.status !== 'playing') return;
    var ui = selectionUi(s);
    if (!ui.discardOk || ui.selectedArr.length !== 1) { toast('Select exactly one card to discard.', 'error'); sfx('error'); return; }
    emitAction({ type: 'discard', card: ui.selectedArr[0] });
  }

  function doCallDraw() {
    var s = store.view;
    if (!s || s.status !== 'playing' || !s.actions || !s.actions.canCallDraw) return;
    emitAction({ type: 'callDraw' });
  }

  function doRespondDraw(accept) {
    var s = store.view;
    if (!s || s.status !== 'playing' || !s.drawChallenge || !s.drawChallenge.youPending) return;
    emitAction({ type: 'respondDraw', accept: !!accept });
  }

  function handleHandClick(card) {
    var s = store.view;
    if (!s || s.status !== 'playing') return;
    if (s.turnSeat !== s.yourSeat || s.phase !== 'awaiting_discard') return;
    var actions = s.actions || {};
    if (!(actions.canMeld || actions.canSapaw || actions.canDiscard)) return;
    if (store.selectedCards.has(card)) {
      store.selectedCards.delete(card);
      sfx('click');
    } else {
      store.selectedCards.add(card);
      sfx('select');
    }
    renderTable();
  }

  function handleMeldClick(meldId) {
    var s = store.view;
    if (!s || s.status !== 'playing' || s.turnSeat !== s.yourSeat || s.phase !== 'awaiting_discard') return;
    if (!s.actions || !s.actions.canSapaw) return;
    sfx('click');
    store.selectedMeldId = store.selectedMeldId === meldId ? null : meldId;
    renderTable();
  }

  function handlePile(kind) {
    var s = store.view;
    if (!s || s.status !== 'playing') return;
    if (s.phase === 'draw_response') return;
    if (s.turnSeat !== s.yourSeat) { toast('It\u2019s not your turn yet.'); return; }
    if (s.phase !== 'awaiting_draw') {
      toast(s.opening ? 'You\u2019re the dealer \u2014 discard one card to open the round.' : 'You\u2019ve already drawn \u2014 meld, sapaw, or discard a card.');
      return;
    }
    if (kind === 'stock') {
      if (!s.actions.canDrawStock) { toast('The stock pile is empty.', 'error'); return; }
      emitAction({ type: 'drawStock' });
    } else {
      if (!s.actions.canTakeDiscard) {
        var top = s.topDiscard;
        toast(top ? 'You can only take ' + R.cardLabel(top) + ' if it completes a meld in your hand right away.' : 'There is no discard to take yet.', 'error');
        sfx('error');
        return;
      }
      emitAction({ type: 'takeDiscard' });
    }
  }

  function handleAction(btn) {
    var act = btn.getAttribute('data-action');
    var s = store.view;
    switch (act) {
      case 'toggle-sound':
        store.soundOn = !store.soundOn;
        lsSet(LS.mute, store.soundOn ? '0' : '1');
        updateSoundButtons();
        if (store.soundOn) { getAudio(); sfx('click'); }
        break;
      case 'open-rules': sfx('click'); openRulesModal(); break;
      case 'view-discards': openDiscardsModal(); break;
      case 'close-modal': closeModal(); break;
      case 'go-landing': sfx('click'); showScreen('landing'); syncInviteBanner(); break;
      case 'go-people': sfx('click'); enterPeopleScreen(); break;
      case 'bots-setup': if (ensureNickname()) { sfx('click'); openBotsModal(); } break;
      case 'set-bots-ante': {
        var ante = Number(btn.getAttribute('data-ante'));
        if (ANTES.indexOf(ante) !== -1) {
          store.botsConfig.ante = ante;
          lsSet(LS.bots, JSON.stringify(store.botsConfig));
          sfx('click');
          openBotsModal();
        }
        break;
      }
      case 'set-bots-difficulty': {
        var diff = btn.getAttribute('data-difficulty');
        if (DIFFICULTIES.indexOf(diff) !== -1) {
          store.botsConfig.difficulty = diff;
          lsSet(LS.bots, JSON.stringify(store.botsConfig));
          sfx('click');
          openBotsModal();
        }
        break;
      }
      case 'start-bots': doStartBots(btn); break;
      case 'people-create': doPeopleCreate(btn); break;
      case 'people-quick': doPeopleQuick(btn); break;
      case 'people-join': doPeopleJoin(btn); break;
      case 'join-table': doJoinTable(btn, btn.getAttribute('data-code')); break;
      case 'copy-code':
        if (s && s.room) copyText(s.room.code, 'Room code copied: ' + s.room.code);
        break;
      case 'copy-link': {
        var code = btn.getAttribute('data-code') || (s && s.room && s.room.code);
        if (code) copyText(window.location.origin + '/r/' + code, 'Invite link copied!');
        break;
      }
      case 'set-ante': {
        if (!s || !s.room || !s.room.isHost) break;
        var a = Number(btn.getAttribute('data-ante'));
        if (ANTES.indexOf(a) !== -1 && a !== s.room.ante) {
          btn.disabled = true;
          sfx('click');
          emitAck('table:updateSettings', { ante: a });
        }
        break;
      }
      case 'toggle-fill-bots': {
        if (!s || !s.room || !s.room.isHost) break;
        btn.disabled = true;
        sfx('click');
        emitAck('table:updateSettings', { fillWithBots: !s.room.fillWithBots });
        break;
      }
      case 'set-difficulty': {
        if (!s || !s.room || !s.room.isHost) break;
        var d = btn.getAttribute('data-difficulty');
        if (DIFFICULTIES.indexOf(d) !== -1 && d !== s.room.botDifficulty) {
          btn.disabled = true;
          sfx('click');
          emitAck('table:updateSettings', { botDifficulty: d });
        }
        break;
      }
      case 'table-start': doTableStart(btn); break;
      case 'table-play-again': doPlayAgain(btn); break;
      case 'table-rebuy': doRebuy(btn); break;
      case 'table-leave': doLeave(btn); break;
      case 'toggle-sort': {
        var prevMode = store.sortMode;
        var next = SORT_MODES[(SORT_MODES.indexOf(prevMode) + 1) % SORT_MODES.length];
        if (next === 'custom' && prevMode !== 'custom' && s && Array.isArray(s.hand)) {
          // Entering custom keeps the cards exactly where they are right now.
          store.handOrder = {
            roundId: s.roundId,
            roomCode: roomCodeOf(s),
            cards: orderHand(s.hand, s),
          };
          saveHandOrder();
        }
        store.sortMode = next;
        lsSet(LS.sort, next);
        sfx('click');
        if (store.view && store.view.status !== 'waiting') renderTable();
        break;
      }
      case 'do-meld': doMeld(); break;
      case 'do-sapaw': doSapaw(); break;
      case 'do-discard': doDiscard(); break;
      case 'auto-arrange': autoArrangeHand(); break;
      case 'build-meld': doBuildMeld(btn.getAttribute('data-group-id')); break;
      case 'build-sapaw': doBuildSapaw(btn.getAttribute('data-group-id')); break;
      case 'build-clear': doBuildClear(btn.getAttribute('data-group-id')); break;
      case 'call-draw': doCallDraw(); break;
      case 'respond-fight': doRespondDraw(true); break;
      case 'respond-fold': doRespondDraw(false); break;
      default: break;
    }
  }

  // ---------------------------------------------------------------------------
  // Pointer drag: reorder the hand or stage cards in the build area.
  // Uses pointer events so the same gesture works with a mouse or a finger.
  // ---------------------------------------------------------------------------
  function clearDropMarkers() {
    Array.prototype.forEach.call(document.querySelectorAll('.build-tray.drop-active'), function (tray) {
      tray.classList.remove('drop-active');
    });
    Array.prototype.forEach.call(document.querySelectorAll('#hand .card.drop-before, #hand .card.drop-after'), function (n) {
      n.classList.remove('drop-before', 'drop-after');
    });
  }

  function onPointerDown(e) {
    if (e.button !== undefined && e.button !== 0) return;
    if (store.drag) return;
    var t = e.target;
    if (!t || !t.closest) return;
    var handCard = t.closest('#hand .card[data-card]');
    var buildCard = t.closest('.build-tray .build-card[data-card]');
    var source = handCard || buildCard;
    if (!source) return;
    var rect = source.getBoundingClientRect();
    store.drag = {
      card: source.getAttribute('data-card'),
      from: handCard ? 'hand' : 'build',
      groupId: buildCard ? Number(buildCard.getAttribute('data-group-id')) : null,
      source: source,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      offsetX: e.clientX - rect.left,
      offsetY: e.clientY - rect.top,
      active: false,
      ghost: null,
      target: null,
    };
  }

  function onPointerMove(e) {
    var d = store.drag;
    if (!d || (e.pointerId !== undefined && e.pointerId !== d.pointerId)) return;
    if (!d.active) {
      if (Math.abs(e.clientX - d.startX) + Math.abs(e.clientY - d.startY) < 7) return;
      d.active = true;
      var rect = d.source.getBoundingClientRect();
      var ghost = d.source.cloneNode(true);
      ghost.classList.remove('dragging');
      ghost.classList.add('drag-ghost');
      ghost.style.width = rect.width + 'px';
      ghost.style.height = rect.height + 'px';
      document.body.appendChild(ghost);
      d.ghost = ghost;
      d.source.classList.add('dragging');
      document.body.classList.add('drag-in-progress');
    }
    if (e.cancelable) e.preventDefault();
    d.ghost.style.left = (e.clientX - d.offsetX) + 'px';
    d.ghost.style.top = (e.clientY - d.offsetY) + 'px';
    clearDropMarkers();
    d.target = null;
    var t = document.elementFromPoint(e.clientX, e.clientY);
    if (!t || !t.closest) return;
    var tray = t.closest('.build-tray[data-group-id]');
    if (tray) {
      d.target = { kind: 'tray' };
      d.target.groupId = Number(tray.getAttribute('data-group-id'));
      tray.classList.add('drop-active');
    } else {
      var overCard = t.closest('#hand .card[data-card]');
      if (overCard && overCard.getAttribute('data-card') !== d.card) {
        var r = overCard.getBoundingClientRect();
        var after = e.clientX >= r.left + r.width / 2;
        overCard.classList.add(after ? 'drop-after' : 'drop-before');
        d.target = { kind: 'hand', card: overCard.getAttribute('data-card'), after: after };
      } else if (t.closest('#hand')) {
        d.target = { kind: 'hand', card: null, after: true };
      }
    }
  }

  function finishDrag(cancelled) {
    var d = store.drag;
    if (!d) return;
    store.drag = null;
    if (d.ghost && d.ghost.parentNode) d.ghost.parentNode.removeChild(d.ghost);
    if (d.source) d.source.classList.remove('dragging');
    document.body.classList.remove('drag-in-progress');
    clearDropMarkers();
    if (!d.active || cancelled) return;
    store.suppressClick = true;
    setTimeout(function () { store.suppressClick = false; }, 0);
    var target = d.target;
    var changed = false;
    if (target && target.kind === 'tray' && d.from === 'hand') changed = addToBuild(d.card, target.groupId);
    else if (target && target.kind === 'tray' && d.from === 'build' && d.groupId !== target.groupId) {
      changed = removeFromBuild(d.card, d.groupId) && addToBuild(d.card, target.groupId);
    }
    else if (target && target.kind === 'hand' && d.from === 'build') changed = removeFromBuild(d.card, d.groupId);
    else if (target && target.kind === 'hand' && d.from === 'hand') changed = reorderHandCard(d.card, target.card, target.after);
    if (changed) { sfx('select'); renderTable(); }
  }

  function addToBuild(card, groupId) {
    var group = getHandGroup(groupId);
    if (!group || store.handGroups.groups.some(function (item) { return item.cards.indexOf(card) !== -1; })) return false;
    group.cards.push(card);
    store.selectedCards.delete(card);
    ensureEmptyHandGroup();
    saveHandGroups();
    return true;
  }

  function removeFromBuild(card, groupId) {
    var group = getHandGroup(groupId);
    if (!group) return false;
    var i = group.cards.indexOf(card);
    if (i === -1) return false;
    group.cards.splice(i, 1);
    ensureEmptyHandGroup();
    saveHandGroups();
    return true;
  }

  function reorderHandCard(card, targetCard, after) {
    var order = store.handOrder.cards.slice();
    var from = order.indexOf(card);
    if (from === -1) return false;
    order.splice(from, 1);
    var to = targetCard === null ? order.length : order.indexOf(targetCard) + (after ? 1 : 0);
    if (to < 0) to = order.length;
    order.splice(to, 0, card);
    store.handOrder = { roundId: store.handOrder.roundId, roomCode: store.handOrder.roomCode, cards: order };
    store.sortMode = 'custom';
    lsSet(LS.sort, 'custom');
    saveHandOrder();
    return true;
  }

  // ---------------------------------------------------------------------------
  // DOM event wiring + init
  // ---------------------------------------------------------------------------
  function onDocumentClick(e) {
    if (store.suppressClick) { store.suppressClick = false; return; }
    var target = e.target;
    if (!target || !target.closest) return;
    getAudio(); // prime WebAudio inside a user gesture
    var actionEl = target.closest('[data-action]');
    if (actionEl) {
      if (actionEl.disabled) return;
      handleAction(actionEl);
      return;
    }
    if (target === el('modal-root')) { closeModal(); return; }
    var buildEl = target.closest('.build-tray .build-card');
    if (buildEl) {
      if (removeFromBuild(buildEl.getAttribute('data-card'), buildEl.getAttribute('data-group-id'))) { sfx('click'); renderTable(); }
      return;
    }
    var handEl = target.closest('#hand .card');
    if (handEl) { handleHandClick(handEl.getAttribute('data-card')); return; }
    var meldEl = target.closest('#melds-row .meld-chip');
    if (meldEl) { handleMeldClick(Number(meldEl.getAttribute('data-meld-id'))); return; }
    if (target.closest('#stock-pile')) { handlePile('stock'); return; }
    if (target.closest('#discard-pile')) { handlePile('discard'); return; }
  }

  function onDocumentInput(e) {
    var t = e.target;
    if (!t) return;
    if (t.id === 'nickname-input') {
      store.nickname = t.value;
      lsSet(LS.nickname, t.value);
      showNicknameError(false);
    } else if (t.id === 'join-code-input') {
      var cleaned = t.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
      if (t.value !== cleaned) t.value = cleaned;
      store.joinCode = cleaned;
    }
  }

  function onDocumentKeydown(e) {
    if (e.key !== 'Enter') return;
    var t = e.target;
    if (!t) return;
    if (t.id === 'nickname-input' && store.screen === 'landing') {
      var botsBtn = el('btn-bots');
      if (botsBtn) botsBtn.click();
    } else if (t.id === 'join-code-input') {
      var joinBtn = document.querySelector('[data-action="people-join"]');
      if (joinBtn) joinBtn.click();
    }
  }

  function bindClick(id, fn) {
    var node = el(id);
    if (node) node.addEventListener('click', fn);
  }

  function init() {
    try {
      var params = new URLSearchParams(window.location.search);
      var raw = (params.get('room') || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
      if (raw.length === 4) { store.pendingRoomCode = raw; store.joinCode = raw; }
    } catch (e) { /* ignore */ }

    var nickInput = el('nickname-input');
    if (nickInput && store.nickname) nickInput.value = store.nickname;

    bindClick('btn-bots', function () {
      if (!ensureNickname()) return;
      sfx('click');
      openBotsModal();
    });
    bindClick('btn-people', function () {
      if (!ensureNickname()) return;
      sfx('click');
      enterPeopleScreen();
    });
    bindClick('btn-join-invite', function () {
      if (store.pendingRoomCode) doPeopleJoin(el('btn-join-invite'), store.pendingRoomCode);
    });

    window.addEventListener('pagehide', function (event) {
      if (event.persisted) return;
      var sent = false;
      if (navigator.sendBeacon) {
        sent = navigator.sendBeacon('/session/close', new Blob([store.sid], { type: 'text/plain' }));
      }
      if (!sent && socket && socket.connected) socket.emit('table:leave', {});
      lsRemove(LS.sid);
      lsRemove(LS.nickname);
      lsRemove(LS.handOrder);
      lsRemove(LS.handGroups);
    });

    document.addEventListener('click', onDocumentClick);
    document.addEventListener('input', onDocumentInput);
    document.addEventListener('keydown', onDocumentKeydown);
    window.setInterval(updateTurnCountdown, 1000);
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('pointermove', onPointerMove);
    document.addEventListener('pointerup', function (e) { finishDrag(false); });
    document.addEventListener('pointercancel', function (e) { finishDrag(true); });

    syncInviteBanner();
    updateSoundButtons();
    showScreen('landing');
    initSocket();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
