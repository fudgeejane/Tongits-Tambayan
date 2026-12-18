'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { unmatchedValue } = require('../game/scoring');
const { createRound, applyAction } = require('../game/engine');
const { chooseBotAction, chooseDiscard, chooseMeldAction } = require('../game/bot');

function seededRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeRound(seed = 7) {
  return createRound({
    ante: 50,
    dealerSeat: 0,
    roundId: 1,
    players: [0, 1, 2].map((seat) => ({ seat, name: `Bot${seat}`, isBot: true, chips: 1000 })),
    rng: seededRng(seed),
  });
}

function P(state, seat) {
  return state.players.find((p) => p.seat === seat);
}

function setTurn(state, seat, phase) {
  state.turnSeat = seat;
  state.phase = phase;
  state.opening = false;
  state.drawnCard = null;
  state.drewFromDiscard = false;
  state.mustMeldCard = null;
}

function addMeld(state, owner, cards) {
  const meld = {
    id: state.nextMeldId++,
    owner,
    type: cards.every((c) => c.slice(0, -1) === cards[0].slice(0, -1)) ? 'set' : 'run',
    cards: [...cards],
    touchedByOpponent: false,
  };
  state.melds.push(meld);
  P(state, owner).hasMelded = true;
  return meld;
}

test('normal bot avoids discarding cards opponents can take; easy bot ignores danger', () => {
  const state = makeRound();
  addMeld(state, 0, ['10H', 'JH', 'QH']);
  setTurn(state, 1, 'awaiting_discard');
  P(state, 1).hand = ['KH', '6S'];

  assert.equal(chooseDiscard(state, 1, 'easy'), 'KH', 'easy bot just dumps the highest card');
  assert.equal(chooseDiscard(state, 1, 'normal'), '6S', 'normal bot avoids giving up the dangerous KH');

  // Normal bot would rather sapaw KH onto the exposed run than discard anything dangerous.
  const move = chooseMeldAction(state, 1, 'normal');
  assert.deepEqual(move, { type: 'sapaw', meldId: 1, cards: ['KH'] });
  assert.equal(chooseMeldAction(state, 1, 'easy'), null, 'easy bot never sapaows optionally');
});

test('bots prefer taking the discard pile when it completes a meld', () => {
  const state = makeRound();
  setTurn(state, 1, 'awaiting_draw');
  state.discard = ['7H'];
  P(state, 1).hand = ['7S', '7D', '2C', '4C', '6C', '9D', 'JD', 'QD', 'KD', '3S', '5S', '9S'];
  for (const level of ['easy', 'normal']) {
    const action = chooseBotAction(state, 1, level);
    assert.equal(action.type, 'takeDiscard');
  }
});

test('normal bot calls Draw when its exposed meld is untouched and hand value is low; easy needs very low', () => {
  const state = makeRound();
  addMeld(state, 1, ['AS', '2S', '3S']);
  setTurn(state, 1, 'awaiting_draw');

  P(state, 1).hand = ['6S']; // 6 points
  assert.deepEqual(chooseBotAction(state, 1, 'normal'), { type: 'callDraw' });
  assert.deepEqual(chooseBotAction(state, 1, 'easy'), { type: 'drawStock' }, 'easy threshold is 4');

  P(state, 1).hand = ['3S']; // 3 points
  assert.deepEqual(chooseBotAction(state, 1, 'easy'), { type: 'callDraw' });

  P(state, 1).hand = ['KS', 'QS']; // 20 points
  assert.deepEqual(chooseBotAction(state, 1, 'normal'), { type: 'drawStock' }, 'too risky to call Draw');

  // If an opponent sapaw'd the meld, Draw is not eligible.
  state.melds[0].touchedByOpponent = true;
  P(state, 1).hand = ['AS'];
  assert.deepEqual(chooseBotAction(state, 1, 'normal'), { type: 'drawStock' });
});

test('bot Draw responses: fight with a low hand, fold with a high hand', () => {
  const state = makeRound();
  addMeld(state, 0, ['AS', 'AH', 'AD']);
  addMeld(state, 1, ['2S', '2H', '2D']);
  setTurn(state, 0, 'awaiting_draw');
  P(state, 0).hand = ['5S'];
  state.phase = 'draw_response';
  state.drawChallenge = { caller: 0, eligible: [1, 2], pending: [1], responses: {}, autoFolded: [2] };

  P(state, 1).hand = ['6S', '6D']; // 12 points
  assert.deepEqual(chooseBotAction(state, 1, 'normal'), { type: 'respondDraw', accept: true });
  P(state, 1).hand = ['KS', '4D']; // 14 points
  assert.deepEqual(chooseBotAction(state, 1, 'normal'), { type: 'respondDraw', accept: false });

  P(state, 1).hand = ['6S']; // 6
  assert.deepEqual(chooseBotAction(state, 1, 'easy'), { type: 'respondDraw', accept: true });
  P(state, 1).hand = ['7S']; // 7
  assert.deepEqual(chooseBotAction(state, 1, 'easy'), { type: 'respondDraw', accept: false });

  P(state, 1).hand = ['7S', '7H', '7D', 'AS', 'AH']; // 2 unmatched points
  assert.deepEqual(chooseBotAction(state, 1, 'normal'), { type: 'respondDraw', accept: true });

  // A bot that is not pending does nothing.
  state.drawChallenge.pending = [2];
  assert.equal(chooseBotAction(state, 1, 'normal'), null);
});

test('normal bot exposes the optimal meld (4-of-a-kind) while easy bot is greedy', () => {
  const state = makeRound();
  P(state, 1).hand = ['7S', '7H', '7D', '7C', 'KS'];
  state.opening = false;
  const normalMove = chooseMeldAction(state, 1, 'normal');
  assert.equal(normalMove.type, 'meld');
  assert.deepEqual([...normalMove.cards].sort(), ['7C', '7D', '7H', '7S'].sort());
  const easyMove = chooseMeldAction(state, 1, 'easy');
  assert.equal(easyMove.type, 'meld');
  assert.equal(easyMove.cards.length, 3, 'greedy easy bot takes the first 3-card set it finds');
});

test('bot exposes every meld from its hand and sapaows remaining deadwood before discarding', () => {
  const state = makeRound();
  addMeld(state, 0, ['10H', 'JH', 'QH']);
  setTurn(state, 1, 'awaiting_discard');
  P(state, 1).hand = ['7S', '7H', '7D', 'KH', '2C'];

  // 1) Expose the set of sevens.
  let action = chooseBotAction(state, 1, 'normal');
  assert.equal(action.type, 'meld');
  assert.deepEqual([...action.cards].sort(), ['7D', '7H', '7S'].sort());
  applyAction(state, 1, action);

  // 2) Shed KH by sapaw onto the opponent's run (also touches their meld, blocking their Draw).
  action = chooseBotAction(state, 1, 'normal');
  assert.deepEqual(action, { type: 'sapaw', meldId: 1, cards: ['KH'] });
  applyAction(state, 1, action);
  assert.equal(state.melds[0].touchedByOpponent, true);

  // 3) With only 2C left, discard it.
  action = chooseBotAction(state, 1, 'normal');
  assert.deepEqual(action, { type: 'discard', card: '2C' });
});

test('full bot-vs-bot rounds always terminate with valid, chip-conserving settlements', () => {
  for (const level of ['normal', 'easy']) {
    for (let seed = 1; seed <= 12; seed++) {
      const state = makeRound(seed * 101);
      let steps = 0;
      while (state.status === 'playing') {
        assert.ok(++steps < 500, `round did not terminate (seed ${seed}, ${level})`);
        const seat = state.phase === 'draw_response' ? state.drawChallenge.pending[0] : state.turnSeat;
        const action = chooseBotAction(state, seat, level);
        assert.ok(action, `bot ${seat} had no action in phase ${state.phase} (seed ${seed})`);
        applyAction(state, seat, action);
      }
      const summary = state.roundSummary;
      assert.ok(summary, 'round summary exists');
      assert.equal(state.pot, 0);
      assert.ok(['tongits', 'draw_fold', 'draw_fight', 'stock'].includes(summary.reason));
      const total = state.players.reduce((sum, p) => sum + p.chips, 0);
      assert.equal(total, 3000, `chips conserved (seed ${seed}, ${level})`);
      for (const p of state.players) assert.ok(p.chips >= 0, 'chips never negative');
      for (const sp of summary.players) {
        assert.equal(sp.points, unmatchedValue(sp.hand));
        assert.equal(sp.chipsAfter, P(state, sp.seat).chips);
        assert.equal(sp.net, sp.chipsAfter - sp.chipsBefore);
        if (sp.winner) assert.equal(sp.burned, false, 'a winner is never burned');
      }
      assert.equal(summary.players.reduce((sum, p) => sum + p.net, 0), 0, 'zero-sum round');
    }
  }
});

test('multi-round bot game with auto-rebuy keeps chips consistent across rounds', () => {
  const ante = 50;
  let chips = [1000, 1000, 1000];
  let rebuys = 0;
  let dealerSeat = 0;
  for (let round = 1; round <= 5; round++) {
    for (let seat = 0; seat < 3; seat++) {
      // Bots top up +1,000 when they cannot cover the ante.
      while (chips[seat] < ante) {
        chips[seat] += 1000;
        rebuys++;
      }
    }
    const state = createRound({
      ante,
      dealerSeat,
      roundId: round,
      players: chips.map((c, seat) => ({ seat, name: `Bot${seat}`, isBot: true, chips: c })),
      rng: seededRng(round * 977 + 13),
    });
    let steps = 0;
    while (state.status === 'playing') {
      assert.ok(++steps < 500);
      const seat = state.phase === 'draw_response' ? state.drawChallenge.pending[0] : state.turnSeat;
      const action = chooseBotAction(state, seat, 'normal');
      applyAction(state, seat, action);
    }
    chips = state.players.map((p) => p.chips);
    dealerSeat = (dealerSeat + 1) % 3;
  }
  assert.equal(chips.reduce((a, b) => a + b, 0), 3000 + rebuys * 1000);
});
