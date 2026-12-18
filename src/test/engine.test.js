'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDeck, sortCards } = require('../game/cards');
const { isSet } = require('../game/melds');
const {
  createRound,
  applyAction,
  getLegalActions,
  getPlayerView,
  GameError,
} = require('../game/engine');

function seededRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const NAMES = ['Ana', 'Ben', 'Cid'];

function makeRound(overrides = {}) {
  return createRound({
    ante: 50,
    dealerSeat: 0,
    roundId: 1,
    players: [0, 1, 2].map((seat) => ({ seat, name: NAMES[seat], isBot: false, chips: 1000 })),
    rng: seededRng(42),
    ...overrides,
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
    type: cards.length === 4 || isSet(cards) ? 'set' : 'run',
    cards: [...cards],
    touchedByOpponent: false,
  };
  state.melds.push(meld);
  P(state, owner).hasMelded = true;
  return meld;
}

test('createRound: deals 13/12/12 with 15 stock, collects antes, dealer opens', () => {
  const state = makeRound();
  assert.equal(state.status, 'playing');
  assert.equal(P(state, 0).hand.length, 13, 'dealer gets 13');
  assert.equal(P(state, 1).hand.length, 12);
  assert.equal(P(state, 2).hand.length, 12);
  assert.equal(state.stock.length, 15);
  assert.equal(state.discard.length, 0);
  assert.equal(state.pot, 150);
  assert.deepEqual(state.players.map((p) => p.chips), [950, 950, 950]);
  assert.equal(state.turnSeat, 0);
  assert.equal(state.phase, 'awaiting_discard');
  assert.equal(state.opening, true);

  const all = [...P(state, 0).hand, ...P(state, 1).hand, ...P(state, 2).hand, ...state.stock];
  assert.equal(all.length, 52);
  assert.equal(new Set(all).size, 52, 'no duplicate or missing cards');
  assert.deepEqual([...all].sort(), [...createDeck()].sort());

  const actions = getLegalActions(state, 0);
  assert.equal(actions.canDiscard, true);
  assert.equal(actions.canMeld, false, 'dealer may not meld on the opening discard');
  assert.equal(actions.canSapaw, false);
  assert.equal(actions.canDrawStock, false);
  assert.equal(getLegalActions(state, 1).canDiscard, false);
});

test('dealer opening turn is discard-only, then turn passes and drawing works', () => {
  const state = makeRound();
  const openCard = P(state, 0).hand[0];

  assert.throws(
    () => applyAction(state, 0, { type: 'meld', cards: ['AS', 'AH', 'AD'] }),
    (err) => err instanceof GameError,
  );
  assert.throws(() => applyAction(state, 0, { type: 'drawStock' }), GameError);
  assert.throws(() => applyAction(state, 1, { type: 'discard', card: P(state, 1).hand[0] }), /not your turn/i);

  applyAction(state, 0, { type: 'discard', card: openCard });
  assert.equal(state.opening, false);
  assert.equal(state.turnSeat, 1);
  assert.equal(state.phase, 'awaiting_draw');
  assert.equal(state.discard[state.discard.length - 1], openCard);
  assert.equal(P(state, 0).hand.length, 12);

  // Seat 1 cannot discard before drawing, and seat 2 cannot act out of turn.
  assert.throws(() => applyAction(state, 1, { type: 'discard', card: P(state, 1).hand[0] }), GameError);
  assert.throws(() => applyAction(state, 2, { type: 'drawStock' }), GameError);

  const before = P(state, 1).hand.length;
  applyAction(state, 1, { type: 'drawStock' });
  assert.equal(P(state, 1).hand.length, before + 1);
  assert.equal(state.stock.length, 14);
  assert.equal(state.phase, 'awaiting_discard');
  assert.equal(state.lastDrawerSeat, 1);
  assert.equal(state.lastEvent.type, 'drawStock');

  // Drawing from stock does not reveal the card in the public event.
  assert.equal('card' in state.lastEvent, false);

  const discardCard = P(state, 1).hand[0];
  applyAction(state, 1, { type: 'discard', card: discardCard });
  assert.equal(state.turnSeat, 2);
  assert.equal(state.phase, 'awaiting_draw');
  assert.equal(state.discard[state.discard.length - 1], discardCard);
});

test('taking the discard requires an immediate meld and the taken card must be melded before discarding', () => {
  const state = makeRound();
  setTurn(state, 1, 'awaiting_draw');
  state.discard = ['7H'];
  P(state, 1).hand = ['7S', '7D', '2C', '3C', '4D', '5D', '6D', '8H', '9H', '10H', 'JS', 'QS'];

  const actions = getLegalActions(state, 1);
  assert.equal(actions.canTakeDiscard, true);
  assert.equal(actions.takeDiscardCard, '7H');

  applyAction(state, 1, { type: 'takeDiscard' });
  assert.equal(state.mustMeldCard, '7H');
  assert.equal(state.discard.length, 0);
  assert.equal(P(state, 1).hand.length, 13);
  assert.equal(getLegalActions(state, 1).canDiscard, false, 'must meld the taken discard first');

  // A meld that does not include the taken card is rejected.
  assert.throws(() => applyAction(state, 1, { type: 'meld', cards: ['3C', '4D', '5D'] }), /first/i);
  assert.throws(() => applyAction(state, 1, { type: 'discard', card: '2C' }), /before discarding/i);

  applyAction(state, 1, { type: 'meld', cards: ['7S', '7H', '7D'] });
  assert.equal(state.mustMeldCard, null);
  assert.equal(state.melds.length, 1);
  assert.equal(state.melds[0].owner, 1);
  assert.equal(P(state, 1).hasMelded, true);
  assert.equal(getLegalActions(state, 1).canDiscard, true);

  applyAction(state, 1, { type: 'discard', card: '2C' });
  assert.equal(state.turnSeat, 2);
});

test('cannot take the top discard unless it can be melded immediately', () => {
  const state = makeRound();
  setTurn(state, 1, 'awaiting_draw');
  state.discard = ['7H'];
  P(state, 1).hand = ['AS', '2D', '4C', '5C', '6D', '8D', '9H', '10H', 'JC', 'QC', 'KC', '3S'];
  assert.equal(getLegalActions(state, 1).canTakeDiscard, false);
  assert.throws(() => applyAction(state, 1, { type: 'takeDiscard' }), /meld it immediately/i);
});

test('taking the discard and sapaw-ing multiple cards (including chain) is allowed', () => {
  const state = makeRound();
  setTurn(state, 1, 'awaiting_draw');
  addMeld(state, 2, ['5C', '6C', '7C']);
  state.discard = ['3C'];
  P(state, 1).hand = ['4C', '8H', '9H', '10H', 'JH', 'QH', 'KH', '2D', '2S', 'AS', 'KS', '3D'];
  assert.equal(getLegalActions(state, 1).canTakeDiscard, true, '3C + 4C can chain onto 5-6-7');

  applyAction(state, 1, { type: 'takeDiscard' });
  applyAction(state, 1, { type: 'sapaw', meldId: 1, cards: ['3C', '4C'] });
  assert.deepEqual(state.melds[0].cards, ['3C', '4C', '5C', '6C', '7C']);
  assert.equal(state.melds[0].touchedByOpponent, true);
  assert.equal(state.mustMeldCard, null);
});

test('melding and sapaw validation; sapaw on an opponent meld blocks their Draw call', () => {
  const state = makeRound();
  setTurn(state, 0, 'awaiting_discard');
  const own = addMeld(state, 0, ['AS', '2S', '3S']);
  P(state, 0).hand = ['4S', '8S', '9S', 'KH', 'KD'];
  P(state, 0).hasMelded = true;

  // Own sapaw does not mark the meld as touched by an opponent.
  applyAction(state, 0, { type: 'sapaw', meldId: own.id, cards: ['4S'] });
  assert.deepEqual(state.melds[0].cards, ['AS', '2S', '3S', '4S']);
  assert.equal(state.melds[0].touchedByOpponent, false);

  // Invalid sapaw / invalid meld.
  assert.throws(() => applyAction(state, 0, { type: 'sapaw', meldId: own.id, cards: ['KH'] }), /cannot be added/i);
  assert.throws(() => applyAction(state, 0, { type: 'meld', cards: ['KH', 'KD', '8S'] }), /Invalid meld/i);
  assert.throws(() => applyAction(state, 0, { type: 'meld', cards: ['KH', 'KD', '8S', '9S'] }), /Invalid meld/i);
  assert.throws(() => applyAction(state, 0, { type: 'meld', cards: ['KH', 'KD', 'QH', 'JH', '10H'] }), GameError);

  // Opponent sapaw onto seat 0's meld marks it touched.
  setTurn(state, 1, 'awaiting_discard');
  P(state, 1).hand = ['5S', 'KC', 'QC'];
  applyAction(state, 1, { type: 'sapaw', meldId: own.id, cards: ['5S'] });
  assert.equal(state.melds[0].touchedByOpponent, true);
  assert.deepEqual(state.melds[0].cards, ['AS', '2S', '3S', '4S', '5S']);

  // Seat 0 can no longer call Draw because their only exposed meld was touched.
  setTurn(state, 0, 'awaiting_draw');
  assert.equal(getLegalActions(state, 0).canCallDraw, false);
  assert.throws(() => applyAction(state, 0, { type: 'callDraw' }), /sapaw'd/i);
});

test('calling Draw requires an exposed meld; untouched melds are eligible', () => {
  const state = makeRound();
  setTurn(state, 0, 'awaiting_draw');
  P(state, 0).hand = ['KH', 'KD'];
  assert.throws(() => applyAction(state, 0, { type: 'callDraw' }), /Expose a meld first/i);

  addMeld(state, 0, ['AS', '2S', '3S']);
  assert.equal(getLegalActions(state, 0).canCallDraw, true);
  // Calling Draw is only allowed at the start of the turn, not after drawing a card.
  setTurn(state, 0, 'awaiting_discard');
  assert.throws(() => applyAction(state, 0, { type: 'callDraw' }), GameError);
});

test('Tongits by melding the entire hand; payouts include bonus and burn penalties', () => {
  const state = makeRound();
  setTurn(state, 1, 'awaiting_discard');
  P(state, 1).hand = ['7S', '7H', '7D'];
  applyAction(state, 1, { type: 'meld', cards: ['7S', '7H', '7D'] });

  assert.equal(state.status, 'round_over');
  assert.equal(state.phase, 'round_over');
  assert.equal(state.pot, 0);
  const summary = state.roundSummary;
  assert.equal(summary.reason, 'tongits');
  assert.deepEqual(summary.winners, [1]);
  assert.deepEqual(summary.burned.sort(), [0, 2], 'opponents never exposed a meld');
  assert.equal(summary.pot, 150);
  assert.equal(summary.players[1].points, 0);
  assert.equal(summary.players[1].winner, true);
  assert.deepEqual(state.players.map((p) => p.chips), [850, 1300, 850]);
  assert.equal(summary.players[0].net, -150);
  assert.equal(summary.players[1].net, 300);
  assert.equal(summary.players[2].net, -150);
  assert.equal(state.players.reduce((sum, p) => sum + p.chips, 0), 3000, 'chips conserved');
  assert.throws(() => applyAction(state, 0, { type: 'drawStock' }), /round is over/i);
});

test('Tongits by discarding the last card; winner is never burned', () => {
  const state = makeRound();
  addMeld(state, 0, ['AS', 'AH', 'AD']); // seat 0 is safe from burn
  setTurn(state, 2, 'awaiting_discard');
  P(state, 2).hand = ['KC'];
  applyAction(state, 2, { type: 'discard', card: 'KC' });

  const summary = state.roundSummary;
  assert.equal(summary.reason, 'tongits');
  assert.deepEqual(summary.winners, [2]);
  assert.deepEqual(summary.burned, [1], 'seat 0 exposed a meld, seat 1 did not; winner seat 2 is not burned');
  // Seat 2: 950 + 150 pot + 100 bonus received + 50 burn received = 1250
  // Seat 0: 950 - 50 tongits bonus = 900; Seat 1: 950 - 50 bonus - 50 burn = 850
  assert.deepEqual(state.players.map((p) => p.chips), [900, 850, 1250]);
  assert.equal(summary.players[2].points, 0);
});

test('Tongits by sapaw-ing the last card(s) works even without owning a meld', () => {
  const state = makeRound();
  const target = addMeld(state, 1, ['5H', '6H', '7H']);
  setTurn(state, 2, 'awaiting_discard');
  P(state, 2).hand = ['8H', '9H'];
  applyAction(state, 2, { type: 'sapaw', meldId: target.id, cards: ['8H', '9H'] });
  assert.equal(state.status, 'round_over');
  assert.equal(state.roundSummary.reason, 'tongits');
  assert.deepEqual(state.roundSummary.winners, [2]);
  assert.equal(state.roundSummary.players[2].melded, false, 'sapaw alone does not count as owning a meld');
  assert.deepEqual(state.roundSummary.burned.sort(), [0], 'seat 1 owns the meld, seat 0 is burned');
});

test('Draw call with no eligible opponents: everyone auto-folds, caller takes pot + burn penalties', () => {
  const state = makeRound();
  addMeld(state, 0, ['AS', 'AH', 'AD']);
  setTurn(state, 0, 'awaiting_draw');
  P(state, 0).hand = ['KS', 'QS'];
  applyAction(state, 0, { type: 'callDraw' });

  const summary = state.roundSummary;
  assert.equal(summary.reason, 'draw_fold');
  assert.deepEqual(summary.winners, [0]);
  assert.deepEqual(summary.burned.sort(), [1, 2]);
  assert.equal(summary.pools.tongitsBonus, 0, 'no Tongits bonus on Draw');
  assert.equal(summary.pools.burnPenalty, 100);
  // 950 + 150 pot + 100 burn = 1200; opponents 950 - 50 = 900 each
  assert.deepEqual(state.players.map((p) => p.chips), [1200, 900, 900]);
  assert.equal(state.players.reduce((s, p) => s + p.chips, 0), 3000);
});

test('Draw/Fight: eligible opponents respond, challenger wins ties, burned auto-folder pays penalty', () => {
  const state = makeRound();
  addMeld(state, 0, ['AS', 'AH', 'AD']);
  addMeld(state, 1, ['2S', '2H', '2D']);
  setTurn(state, 0, 'awaiting_draw');
  P(state, 0).hand = ['KS']; // 10 points
  P(state, 1).hand = ['QS']; // 10 points — challenger wins the tie
  P(state, 2).hand = ['5C', '5D']; // 10 points, no meld -> auto-fold + burned

  applyAction(state, 0, { type: 'callDraw' });
  assert.equal(state.phase, 'draw_response');
  assert.deepEqual(state.drawChallenge.eligible, [1]);
  assert.deepEqual(state.drawChallenge.pending, [1]);
  assert.deepEqual(state.drawChallenge.autoFolded, [2]);
  assert.equal(getLegalActions(state, 1).canRespondDraw, true);
  assert.equal(getLegalActions(state, 2).canRespondDraw, false);
  assert.throws(() => applyAction(state, 2, { type: 'respondDraw', accept: true }), /cannot respond/i);
  assert.throws(() => applyAction(state, 0, { type: 'callDraw' }), GameError);

  applyAction(state, 1, { type: 'respondDraw', accept: true });
  const summary = state.roundSummary;
  assert.equal(summary.reason, 'draw_fight');
  assert.deepEqual(summary.winners, [1], 'challenger beats caller on equal points');
  assert.deepEqual(summary.challengers, [1]);
  assert.deepEqual(summary.burned, [2]);
  assert.deepEqual(summary.players.map((p) => p.points), [10, 10, 10]);
  // Winner: 950 + 150 pot + 50 burn from seat 2 = 1150. Caller 950, burned seat 2 900.
  assert.deepEqual(state.players.map((p) => p.chips), [950, 1150, 900]);
  assert.equal(state.players.reduce((s, p) => s + p.chips, 0), 3000);
});

test('Draw/Fight scores only unmatched cards when a player holds an unexposed set', () => {
  const state = makeRound();
  addMeld(state, 0, ['2S', '2H', '2D']);
  addMeld(state, 1, ['3S', '3H', '3D']);
  setTurn(state, 0, 'awaiting_draw');
  P(state, 0).hand = ['6C'];
  P(state, 1).hand = ['7S', '7H', '7D', 'AC', 'AH'];
  P(state, 2).hand = ['KS'];

  applyAction(state, 0, { type: 'callDraw' });
  applyAction(state, 1, { type: 'respondDraw', accept: true });

  assert.deepEqual(state.roundSummary.winners, [1], '2 unmatched Aces beat the caller\'s 6 points');
  assert.equal(state.roundSummary.players[1].points, 2);
});

test('Draw/Fight: folding gives the pot to the caller; callers win when their points are lower', () => {
  // Folding
  let state = makeRound();
  addMeld(state, 0, ['AS', 'AH', 'AD']);
  addMeld(state, 1, ['2S', '2H', '2D']);
  setTurn(state, 0, 'awaiting_draw');
  P(state, 0).hand = ['KS'];
  P(state, 1).hand = ['QH'];
  P(state, 2).hand = ['5C', '5D'];
  applyAction(state, 0, { type: 'callDraw' });
  applyAction(state, 1, { type: 'respondDraw', accept: false });
  assert.equal(state.roundSummary.reason, 'draw_fold');
  assert.deepEqual(state.roundSummary.winners, [0]);
  assert.deepEqual(state.roundSummary.burned, [2]);
  assert.deepEqual(state.players.map((p) => p.chips), [1150, 950, 900]);

  // Caller has fewer points than the challenger and wins the showdown.
  state = makeRound();
  addMeld(state, 0, ['AS', 'AH', 'AD']);
  addMeld(state, 1, ['2S', '2H', '2D']);
  setTurn(state, 0, 'awaiting_draw');
  P(state, 0).hand = ['5S']; // 5
  P(state, 1).hand = ['KS']; // 10
  P(state, 2).hand = ['AC', 'AD'];
  applyAction(state, 0, { type: 'callDraw' });
  applyAction(state, 1, { type: 'respondDraw', accept: true });
  assert.equal(state.roundSummary.reason, 'draw_fight');
  assert.deepEqual(state.roundSummary.winners, [0]);
  // seat 2 has no own meld -> burned, pays 50 to seat 0
  assert.deepEqual(state.players.map((p) => p.chips), [1150, 950, 900]);
});

test('stock exhaustion: last stock card finishes the turn, then tally splits pot between tied lowest', () => {
  const state = makeRound();
  addMeld(state, 0, ['AC', 'AH', 'AD']);
  addMeld(state, 1, ['2C', '2H', '2D']);
  P(state, 0).hand = ['5S', '4S']; // 9
  P(state, 1).hand = ['5H', '4H']; // 9 after discarding the drawn Ace
  P(state, 2).hand = ['KS', 'QS']; // 20, no meld -> burned
  state.stock = ['AS']; // last stock card
  setTurn(state, 1, 'awaiting_draw');

  applyAction(state, 1, { type: 'drawStock' });
  assert.equal(state.stock.length, 0);
  assert.equal(state.status, 'playing', 'the drawer still gets to finish their turn');
  applyAction(state, 1, { type: 'discard', card: 'AS' });

  const summary = state.roundSummary;
  assert.equal(state.status, 'round_over');
  assert.equal(summary.reason, 'stock');
  assert.deepEqual(summary.winners, [0, 1], 'tied on 9; priority after last drawer (seat 1) is seat 2, then 0, then 1');
  assert.deepEqual(summary.burned, [2]);
  assert.equal(summary.lastDrawerSeat, 1);
  assert.equal(summary.players[0].points, 9);
  assert.equal(summary.players[1].points, 9);
  assert.equal(summary.players[2].points, 20);
  // 150 pot split 75/75; seat 2's 50 burn penalty split 25/25 -> 950+100=1050 each, seat 2=900
  assert.deepEqual(state.players.map((p) => p.chips), [1050, 1050, 900]);
  assert.equal(state.players.reduce((s, p) => s + p.chips, 0), 3000);
});

test('view hides opponents\' hands during play and reveals them only in the round summary', () => {
  const state = makeRound();
  const view = getPlayerView(state, 0);
  const serialized = JSON.stringify(view);

  assert.deepEqual(view.hand, P(state, 0).hand);
  assert.equal(view.hand.length, 13);
  for (const p of view.players) {
    assert.equal('hand' in p, false, 'player summaries must not include hand cards');
    assert.equal(p.handCount, P(state, p.seat).hand.length);
  }
  for (const seat of [1, 2]) {
    for (const card of P(state, seat).hand) {
      assert.equal(serialized.includes(`"${card}"`), false, `opponent card ${card} leaked in view`);
    }
  }
  assert.equal(view.summary, null);

  // End the round and check that the summary reveals all hands and points.
  setTurn(state, 0, 'awaiting_discard');
  P(state, 0).hand = ['KC'];
  const hiddenHand2 = [...P(state, 2).hand];
  applyAction(state, 0, { type: 'discard', card: 'KC' });
  const viewSeat2 = getPlayerView(state, 2);
  assert.equal(viewSeat2.status, 'round_over');
  assert.ok(viewSeat2.summary);
  assert.deepEqual(viewSeat2.summary.players[2].hand, sortCards(hiddenHand2, 'suit'));
  assert.deepEqual(viewSeat2.summary.players[0].hand, [], 'the discarded last card is no longer in hand');
  assert.equal(viewSeat2.summary.players[0].points, 0);
  assert.equal(viewSeat2.summary.players[0].winner, true);
});

test('invalid actions are rejected without mutating chips or state', () => {
  const state = makeRound();
  const snapshot = JSON.stringify(state);
  const badActions = [
    { type: 'discard', card: 'ZZ' },
    { type: 'meld', cards: ['AS'] },
    { type: 'sapaw', meldId: 999, cards: ['AS'] },
    { type: 'respondDraw', accept: true },
    { type: 'teleport' },
  ];
  for (const action of badActions) {
    assert.throws(() => applyAction(state, 0, action), GameError);
  }
  assert.equal(JSON.stringify(state), snapshot, 'failed actions must not mutate the state');
  assert.throws(() => applyAction(state, 9, { type: 'discard', card: 'AS' }), /not seated/i);
});
