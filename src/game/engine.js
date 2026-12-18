'use strict';

const { createDeck, shuffle, sortCards, rankOf, suitOf } = require('./cards');
const {
  getMeldType,
  isValidMeld,
  normalizeMeld,
  canAddToMeld,
  findMeldCombinations,
  findSapawAdditions,
} = require('./melds');
const { computeSettlement, resolveStockWinners, resolveDrawWinners, unmatchedValue } = require('./scoring');

/**
 * Tongits round engine — the server-side source of truth.
 *
 * Rules implemented (confirmed house rules):
 *  - 3 players, 52-card deck. Dealer gets 13, the other two get 12, stock gets 15.
 *  - Antes are fixed (10 / 50 / 100), collected into a carryover pot at round start.
 *  - In table play, a solo winner claims the pot after winning two consecutive rounds;
 *    otherwise the pot rolls over. Tongits bonuses and burn penalties are paid each round.
 *  - The dealer opens by discarding without drawing (no melding on that first discard).
 *  - Every later turn: draw from stock OR take the top discard (only if it can be melded
 *    immediately) → optionally meld/sapaw → discard one card.
 *  - Emptying your hand (by melding/sapaw or by discarding your last card) wins Tongits at once.
 *  - Draw/Fight: on your turn, before drawing, you may call Draw if you own an exposed meld
 *    that no opponent has sapaw'd. Only opponents who own an exposed meld may Fight; the
 *    rest auto-fold. If everyone folds, the caller wins the round. Otherwise the caller and
 *    all challengers compare unmatched points: lowest wins, a challenger beats the caller on a
 *    tie, and tied challengers share the round win.
 *  - Stock empty at the start of a turn (after the last stock card was drawn and that turn
 *    finished without a Tongits): round ends. Lowest unmatched points among non-burned players
 *    wins; a tie creates multiple round winners in priority order.
 *  - Burned: a non-winner with no exposed meld of their own at round end. Sapaw alone does
 *    not count as owning an exposed meld.
 *  - Payouts are handled by scoring.computeSettlement (pot split, Tongits bonus, burn penalty,
 *    capped so no player ever pays more than they have).
 */

class GameError extends Error {
  constructor(message, code = 'INVALID_ACTION') {
    super(message);
    this.name = 'GameError';
    this.code = code;
  }
}

const SUIT_SYMBOLS = { S: '♠', H: '♥', D: '♦', C: '♣' };

function cardLabel(card) {
  return rankOf(card) + SUIT_SYMBOLS[suitOf(card)];
}

function getPlayer(state, seat) {
  const player = state.players.find((p) => p.seat === seat);
  if (!player) throw new GameError('You are not seated at this table.', 'NOT_SEATED');
  return player;
}

function topDiscard(state) {
  return state.discard.length > 0 ? state.discard[state.discard.length - 1] : null;
}

function ownMelds(state, seat) {
  return state.melds.filter((m) => m.owner === seat);
}

/** Owning at least one exposed meld is what separates a "live" player from a burned one. */
function hasOwnMeld(state, seat) {
  return state.melds.some((m) => m.owner === seat);
}

/** A player may call Draw if they own an exposed meld that no opponent has sapaw'd. */
function isDrawEligible(state, seat) {
  return state.melds.some((m) => m.owner === seat && !m.touchedByOpponent);
}

/** Can `card` (top discard) be melded immediately using cards in `hand` and the table? */
function takeDiscardPossible(hand, card, melds) {
  if (!card) return false;
  const withCard = [...hand, card];
  if (findMeldCombinations(withCard).some((meld) => meld.includes(card))) return true;
  for (const meld of melds) {
    if (findSapawAdditions(meld, withCard, card).length > 0) return true;
  }
  return false;
}

function bump(state, event) {
  state.seq += 1;
  state.lastEvent = { ...event, seq: state.seq };
}

function log(state, message) {
  state.log.push(message);
  if (state.log.length > 40) state.log.splice(0, state.log.length - 40);
}

function nextSeat(seat, count = 3) {
  return (seat + 1) % count;
}

/**
 * Start a new round.
 * @param {object} opts
 * @param {number} opts.ante                  chips each player puts in the pot
 * @param {number} [opts.carryoverPot]        pot carried from previous rounds; enables streak rule
 * @param {number|null} [opts.previousWinnerSeat] prior solo winner's seat, if any
 * @param {number} opts.dealerSeat            0 | 1 | 2
 * @param {Array<{seat:number,name:string,isBot:boolean,chips:number}>} opts.players
 * @param {function} [opts.rng]               injectable RNG for deterministic tests
 * @param {number} [opts.roundId]
 */
function createRound({
  ante,
  dealerSeat,
  players,
  rng = Math.random,
  roundId = 1,
  carryoverPot,
  previousWinnerSeat = null,
}) {
  if (!Number.isInteger(ante) || ante <= 0) throw new GameError('Ante must be a positive whole number.');
  if (![0, 1, 2].includes(dealerSeat)) throw new GameError('Dealer seat must be 0, 1 or 2.');
  if (!Array.isArray(players) || players.length !== 3) throw new GameError('Tongits needs exactly 3 players.');
  if (carryoverPot !== undefined && (!Number.isSafeInteger(carryoverPot) || carryoverPot < 0)) {
    throw new GameError('Carryover pot must be a non-negative whole number.');
  }
  if (
    carryoverPot !== undefined &&
    previousWinnerSeat !== null &&
    ![0, 1, 2].includes(previousWinnerSeat)
  ) {
    throw new GameError('Previous winner seat must be 0, 1, 2 or null.');
  }
  const seats = new Set(players.map((p) => p.seat));
  if (seats.size !== 3 || ![0, 1, 2].every((s) => seats.has(s))) {
    throw new GameError('Players must occupy seats 0, 1 and 2.');
  }
  for (const p of players) {
    if (!Number.isFinite(p.chips) || p.chips < ante) {
      throw new GameError(`${p.name} does not have enough chips for the ${ante} ante.`, 'INSUFFICIENT_CHIPS');
    }
  }

  const ordered = [...players].sort((a, b) => a.seat - b.seat);
  const state = {
    roundId,
    status: 'playing',
    ante,
    pot: carryoverPot || 0,
    consecutivePot: carryoverPot !== undefined,
    previousWinnerSeat,
    players: ordered.map((p) => ({
      seat: p.seat,
      name: p.name,
      isBot: !!p.isBot,
      chips: p.chips,
      chipsBeforeAnte: p.chips,
      hand: [],
      hasMelded: false,
    })),
    dealerSeat,
    turnSeat: dealerSeat,
    phase: 'awaiting_discard', // dealer's opening discard, or draw → discard after that
    opening: true,
    stock: [],
    discard: [],
    melds: [],
    nextMeldId: 1,
    drawnCard: null,
    drewFromDiscard: false,
    mustMeldCard: null,
    lastDrawerSeat: null,
    drawChallenge: null,
    roundSummary: null,
    seq: 0,
    lastEvent: { type: 'deal', seq: 0, dealerSeat, ante },
    log: [],
  };

  // Collect antes.
  for (const p of state.players) {
    p.chips -= ante;
    state.pot += ante;
  }

  // Deal 12 each round-robin starting from the dealer's left, then one extra to the dealer.
  const deck = shuffle(createDeck(), rng);
  for (let round = 0; round < 12; round++) {
    for (let offset = 1; offset <= 3; offset++) {
      const seat = (dealerSeat + offset) % 3;
      getPlayer(state, seat).hand.push(deck.pop());
    }
  }
  getPlayer(state, dealerSeat).hand.push(deck.pop());
  state.stock = deck; // 15 cards remain. Top of stock = last element.

  log(state, `Round ${roundId} started. ${getPlayer(state, dealerSeat).name} deals and discards first.`);
  if (carryoverPot) log(state, `${carryoverPot} chips carried over from previous rounds.`);
  log(state, `Everyone antes ${ante} — pot is ${state.pot}.`);
  return state;
}

function getLegalActions(state, seat) {
  const actions = {
    canDrawStock: false,
    canTakeDiscard: false,
    takeDiscardCard: null,
    canCallDraw: false,
    canMeld: false,
    canSapaw: false,
    sapawTargets: [],
    canDiscard: false,
    canRespondDraw: false,
  };
  if (!state || state.status !== 'playing') return actions;
  const player = state.players.find((p) => p.seat === seat);
  if (!player) return actions;
  const isTurn = state.turnSeat === seat;

  if (isTurn && state.phase === 'awaiting_draw') {
    actions.canDrawStock = state.stock.length > 0;
    const top = topDiscard(state);
    if (top && takeDiscardPossible(player.hand, top, state.melds)) {
      actions.canTakeDiscard = true;
      actions.takeDiscardCard = top;
    }
    actions.canCallDraw = state.stock.length > 0 && isDrawEligible(state, seat);
  }

  if (isTurn && state.phase === 'awaiting_discard') {
    actions.canDiscard = !state.mustMeldCard && player.hand.length > 0;
    if (!state.opening) {
      const must = state.mustMeldCard;
      actions.canMeld = findMeldCombinations(player.hand).some((m) => !must || m.includes(must));
      for (const meld of state.melds) {
        if (findSapawAdditions(meld, player.hand, must || null).length > 0) {
          actions.sapawTargets.push(meld.id);
        }
      }
      actions.canSapaw = actions.sapawTargets.length > 0;
    }
  }

  if (
    state.phase === 'draw_response' &&
    state.drawChallenge &&
    state.drawChallenge.pending.includes(seat)
  ) {
    actions.canRespondDraw = true;
  }

  return actions;
}

// ---------------------------------------------------------------------------
// Turn actions
// ---------------------------------------------------------------------------

function drawStock(state, seat) {
  if (state.phase !== 'awaiting_draw' || state.turnSeat !== seat) {
    throw new GameError("It's not your turn to draw.");
  }
  if (state.stock.length === 0) throw new GameError('The stock pile is empty.');
  const player = getPlayer(state, seat);
  const card = state.stock.pop();
  player.hand.push(card);
  state.drawnCard = card;
  state.drewFromDiscard = false;
  state.lastDrawerSeat = seat;
  state.phase = 'awaiting_discard';
  bump(state, { type: 'drawStock', seat });
  log(state, `${player.name} drew from the stock.`);
}

function takeDiscard(state, seat) {
  if (state.phase !== 'awaiting_draw' || state.turnSeat !== seat) {
    throw new GameError("It's not your turn to draw.");
  }
  const player = getPlayer(state, seat);
  const card = topDiscard(state);
  if (!card) throw new GameError('The discard pile is empty.');
  if (!takeDiscardPossible(player.hand, card, state.melds)) {
    throw new GameError(`You can only take ${cardLabel(card)} if you can meld it immediately.`);
  }
  state.discard.pop();
  player.hand.push(card);
  state.mustMeldCard = card;
  state.drawnCard = card;
  state.drewFromDiscard = true;
  state.phase = 'awaiting_discard';
  bump(state, { type: 'takeDiscard', seat, card });
  log(state, `${player.name} took ${cardLabel(card)} from the discard pile.`);
}

function ensureDiscardPhase(state, seat, verb) {
  if (state.phase !== 'awaiting_discard' || state.turnSeat !== seat) {
    throw new GameError(`It's not your turn to ${verb}.`);
  }
  if (state.opening) {
    throw new GameError('The dealer must discard one card to open the round before anyone may meld.');
  }
}

function meldCards(state, seat, cards) {
  ensureDiscardPhase(state, seat, 'meld');
  const player = getPlayer(state, seat);
  if (!Array.isArray(cards) || cards.length === 0) throw new GameError('Choose cards to meld.');
  if (new Set(cards).size !== cards.length) throw new GameError('Duplicate cards in the selection.');
  for (const card of cards) {
    if (!player.hand.includes(card)) throw new GameError('Those cards are not in your hand.');
  }
  if (state.mustMeldCard && !cards.includes(state.mustMeldCard)) {
    throw new GameError(`Meld the ${cardLabel(state.mustMeldCard)} you took from the discard pile first.`);
  }
  if (!isValidMeld(cards)) {
    throw new GameError('Invalid meld: use a set of 3–4 of a kind or a run of 3+ in the same suit (Ace low only).');
  }

  const type = getMeldType(cards);
  const normalized = normalizeMeld(cards);
  player.hand = player.hand.filter((c) => !cards.includes(c));
  const meld = {
    id: state.nextMeldId++,
    owner: seat,
    type,
    cards: normalized,
    touchedByOpponent: false,
  };
  state.melds.push(meld);
  player.hasMelded = true;
  if (state.mustMeldCard && cards.includes(state.mustMeldCard)) state.mustMeldCard = null;

  bump(state, { type: 'meld', seat, meldId: meld.id, meldType: type, cards: normalized });
  log(state, `${player.name} exposed a ${type === 'set' ? 'set' : 'run'}: ${normalized.map(cardLabel).join(' ')}.`);

  if (player.hand.length === 0) settleTongits(state, seat);
}

function sapaw(state, seat, meldId, cards) {
  ensureDiscardPhase(state, seat, 'sapaw');
  const player = getPlayer(state, seat);
  const target = state.melds.find((m) => m.id === meldId);
  if (!target) throw new GameError('That meld is not on the table.');
  if (!Array.isArray(cards) || cards.length === 0) throw new GameError('Choose cards to sapaw.');
  if (new Set(cards).size !== cards.length) throw new GameError('Duplicate cards in the selection.');
  for (const card of cards) {
    if (!player.hand.includes(card)) throw new GameError('Those cards are not in your hand.');
  }
  if (state.mustMeldCard && !cards.includes(state.mustMeldCard)) {
    throw new GameError(`Meld the ${cardLabel(state.mustMeldCard)} you took from the discard pile first.`);
  }
  if (!canAddToMeld(target, cards)) {
    throw new GameError('Those cards cannot be added to that meld.');
  }

  player.hand = player.hand.filter((c) => !cards.includes(c));
  target.cards = normalizeMeld([...target.cards, ...cards]);
  if (target.owner !== seat) target.touchedByOpponent = true;
  if (state.mustMeldCard && cards.includes(state.mustMeldCard)) state.mustMeldCard = null;

  bump(state, { type: 'sapaw', seat, meldId: target.id, cards: normalizeMeld(cards) });
  log(state, `${player.name} sapaw'd ${normalizeMeld(cards).map(cardLabel).join(' ')} onto ${getPlayer(state, target.owner).name}'s meld.`);

  // Sapaw empties the hand too — Tongits!
  if (player.hand.length === 0) settleTongits(state, seat);
}

function discard(state, seat, card) {
  if (state.phase !== 'awaiting_discard' || state.turnSeat !== seat) {
    throw new GameError("It's not your turn to discard.");
  }
  const player = getPlayer(state, seat);
  if (typeof card !== 'string' || !player.hand.includes(card)) {
    throw new GameError('That card is not in your hand.');
  }
  if (state.mustMeldCard) {
    throw new GameError(`Meld the ${cardLabel(state.mustMeldCard)} you took from the discard pile before discarding.`);
  }

  player.hand = player.hand.filter((c) => c !== card);
  state.discard.push(card);
  bump(state, { type: 'discard', seat, card });
  log(state, `${player.name} discarded ${cardLabel(card)}.`);

  // Discarding the last card wins by Tongits immediately.
  if (player.hand.length === 0) {
    settleTongits(state, seat);
    return;
  }

  advanceTurn(state);
  beginTurn(state);
}

function callDraw(state, seat) {
  if (state.phase !== 'awaiting_draw' || state.turnSeat !== seat) {
    throw new GameError('You can only call Draw at the start of your turn.');
  }
  const player = getPlayer(state, seat);
  const own = ownMelds(state, seat);
  if (own.length === 0) throw new GameError('Expose a meld first — only players with an exposed meld can call Draw.');
  if (own.every((m) => m.touchedByOpponent)) {
    throw new GameError("An opponent has sapaw'd your exposed meld, so you cannot call Draw.");
  }

  const opponents = state.players.filter((p) => p.seat !== seat);
  const eligible = opponents.filter((p) => hasOwnMeld(state, p.seat)).map((p) => p.seat);
  const autoFolded = opponents.filter((p) => !eligible.includes(p.seat)).map((p) => p.seat);
  state.drawChallenge = {
    caller: seat,
    eligible,
    pending: [...eligible],
    responses: {},
    autoFolded,
  };
  state.phase = 'draw_response';
  state.drawnCard = null;
  state.drewFromDiscard = false;
  state.mustMeldCard = null;
  bump(state, { type: 'callDraw', seat });
  log(state, `${player.name} called Draw!`);

  if (eligible.length === 0) {
    log(state, 'No opponent has an exposed meld to fight — everyone folds.');
    settleDrawFold(state, seat);
  }
}

function respondDraw(state, seat, accept) {
  if (state.phase !== 'draw_response' || !state.drawChallenge) {
    throw new GameError('There is no Draw to respond to.');
  }
  const challenge = state.drawChallenge;
  if (!challenge.pending.includes(seat)) {
    throw new GameError('You cannot respond to this Draw.');
  }
  const fight = accept === true || accept === 'fight';
  const player = getPlayer(state, seat);
  challenge.pending = challenge.pending.filter((s) => s !== seat);
  challenge.responses[seat] = fight ? 'fight' : 'fold';
  bump(state, { type: fight ? 'fight' : 'fold', seat });
  log(state, `${player.name} ${fight ? 'accepted the Fight!' : 'folded.'}`);

  if (challenge.pending.length === 0) {
    const challengers = challenge.eligible.filter((s) => challenge.responses[s] === 'fight');
    if (challengers.length === 0) settleDrawFold(state, challenge.caller);
    else settleDrawFight(state, challenge.caller, challengers);
  }
}

// ---------------------------------------------------------------------------
// Turn flow
// ---------------------------------------------------------------------------

function advanceTurn(state) {
  state.turnSeat = nextSeat(state.turnSeat, state.players.length);
  state.opening = false;
}

function beginTurn(state) {
  if (state.status !== 'playing') return;
  // The stock is checked at the start of a turn. The player who drew the final stock card
  // still got to finish their turn; the next player's turn begins the stock-exhaustion tally.
  if (state.stock.length === 0) {
    settleStock(state);
    return;
  }
  state.phase = 'awaiting_draw';
  state.opening = false;
  state.drawnCard = null;
  state.drewFromDiscard = false;
  state.mustMeldCard = null;
}

// ---------------------------------------------------------------------------
// Round endings and settlement
// ---------------------------------------------------------------------------

function stockPriorityOrder(state) {
  const seats = state.players.map((p) => p.seat);
  if (state.lastDrawerSeat === null || state.lastDrawerSeat === undefined) {
    return seats; // should not happen with a 52-card deal, kept as a safe fallback
  }
  // Odd chips / tie priority: closest to the last drawer's left, then continuing clockwise.
  const out = [];
  for (let step = 1; step <= seats.length; step++) {
    out.push((state.lastDrawerSeat + step) % seats.length);
  }
  return out;
}

function settleTongits(state, seat) {
  finishRound(state, { reason: 'tongits', winners: [seat] });
}

function settleDrawFold(state, caller) {
  finishRound(state, { reason: 'draw_fold', winners: [caller], caller, challengers: [], responses: {} });
}

function settleDrawFight(state, caller, challengers) {
  const winners = resolveDrawWinners(state.players, caller, challengers);
  const responses = state.drawChallenge ? { ...state.drawChallenge.responses } : {};
  finishRound(state, { reason: 'draw_fight', winners, caller, challengers: [...challengers], responses });
}

function settleStock(state) {
  const noMeld = state.players.filter((p) => !hasOwnMeld(state, p.seat)).map((p) => p.seat);
  const priority = stockPriorityOrder(state);
  const winners = resolveStockWinners(state.players, noMeld, priority);
  finishRound(state, { reason: 'stock', winners, extra: { priority } });
}

function finishRound(state, { reason, winners, caller = null, challengers = [], responses = {}, extra = {} }) {
  const winnerSet = new Set(winners);
  const potAwarded =
    !state.consecutivePot ||
    (winners.length === 1 && winners[0] === state.previousWinnerSeat);
  const potAmount = state.pot;
  const potPayout = potAwarded ? potAmount : 0;
  const burned = state.players
    .filter((p) => !winnerSet.has(p.seat) && !hasOwnMeld(state, p.seat))
    .map((p) => p.seat);

  const settlement = computeSettlement({
    reason,
    ante: state.ante,
    pot: potPayout,
    players: state.players.map((p) => ({ seat: p.seat, chips: p.chips, hand: [...p.hand] })),
    winners,
    burned,
  });

  for (const p of state.players) p.chips = settlement.chips[p.seat];

  const summaryPlayers = state.players.map((p) => {
    const winner = winnerSet.has(p.seat);
    const hand = sortCards(p.hand, 'suit');
    return {
      seat: p.seat,
      name: p.name,
      isBot: p.isBot,
      hand,
      handCount: hand.length,
      points: unmatchedValue(hand),
      melded: hasOwnMeld(state, p.seat),
      burned: settlement.burned.includes(p.seat),
      winner,
      chipsBefore: p.chipsBeforeAnte,
      chipsAfter: p.chips,
      net: p.chips - p.chipsBeforeAnte,
      antePaid: state.ante,
      received: settlement.received[p.seat],
      paid: settlement.charges[p.seat],
    };
  });

  state.roundSummary = {
    roundId: state.roundId,
    reason,
    ante: state.ante,
    pot: potAmount,
    potAwarded,
    consecutiveWins: winners.length === 1 ? (potAwarded && state.consecutivePot ? 2 : 1) : 0,
    carryoverPot: potAwarded ? 0 : potAmount,
    winners: [...winners],
    burned: settlement.burned,
    caller,
    challengers,
    responses,
    dealerSeat: state.dealerSeat,
    lastDrawerSeat: state.lastDrawerSeat,
    players: summaryPlayers,
    pools: settlement.pools,
  };

  state.pot = potAwarded ? 0 : potAmount;
  state.status = 'round_over';
  state.phase = 'round_over';
  state.drawChallenge = null;
  state.opening = false;
  state.drawnCard = null;
  state.mustMeldCard = null;

  const winnerNames = winners.map((s) => getPlayer(state, s).name).join(' & ');
  bump(state, { type: 'roundEnd', reason, winners: [...winners] });
  log(state, `Round over (${reason}). Winner${winners.length > 1 ? 's' : ''}: ${winnerNames}.`);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function applyAction(state, seat, action) {
  if (!action || typeof action !== 'object') throw new GameError('Invalid action.');
  if (state.status !== 'playing') throw new GameError('The round is over.');
  getPlayer(state, seat);
  switch (action.type) {
    case 'drawStock':
      drawStock(state, seat);
      break;
    case 'takeDiscard':
      takeDiscard(state, seat);
      break;
    case 'meld':
      meldCards(state, seat, action.cards);
      break;
    case 'sapaw':
      sapaw(state, seat, action.meldId, action.cards);
      break;
    case 'discard':
      discard(state, seat, action.card);
      break;
    case 'callDraw':
      callDraw(state, seat);
      break;
    case 'respondDraw':
      respondDraw(state, seat, action.accept);
      break;
    default:
      throw new GameError('Unknown action type.');
  }
  return state;
}

/**
 * Build the personalized view sent to one player. Opponents' hands are never included
 * while the round is live; they are revealed only in `summary` once the round is over.
 */
function getPlayerView(state, seat) {
  const viewer = getPlayer(state, seat);
  const over = state.status === 'round_over';
  const summary = over ? state.roundSummary : null;
  const challenge = state.drawChallenge;

  return {
    roundId: state.roundId,
    status: state.status,
    phase: state.phase,
    ante: state.ante,
    pot: over && summary ? summary.pot : state.pot,
    yourSeat: seat,
    turnSeat: state.turnSeat,
    dealerSeat: state.dealerSeat,
    opening: state.opening,
    stockCount: state.stock.length,
    topDiscard: topDiscard(state),
    discardCount: state.discard.length,
    discardTop: state.discard.slice(-5),
    // Every discarded card is public information — send the whole pile so clients
    // can let players inspect it. A card taken from discard is popped from the pile.
    discardPile: [...state.discard],
    hand: [...viewer.hand],
    handCount: viewer.hand.length,
    chips: viewer.chips,
    players: state.players.map((p) => ({
      seat: p.seat,
      name: p.name,
      isBot: !!p.isBot,
      chips: p.chips,
      handCount: p.hand.length,
      hasMelded: hasOwnMeld(state, p.seat),
      isDealer: p.seat === state.dealerSeat,
      isTurn: !over && state.turnSeat === p.seat,
      burned: over && summary ? summary.burned.includes(p.seat) : false,
      winner: over && summary ? summary.winners.includes(p.seat) : false,
    })),
    melds: state.melds.map((m) => ({
      id: m.id,
      owner: m.owner,
      ownerName: getPlayer(state, m.owner).name,
      type: m.type,
      cards: [...m.cards],
      touchedByOpponent: m.touchedByOpponent,
    })),
    mustMeldCard: over ? null : state.mustMeldCard || null,
    drawnCard: over ? null : state.drawnCard || null,
    drewFromDiscard: over ? false : !!state.drewFromDiscard,
    actions: getLegalActions(state, seat),
    drawChallenge: challenge
      ? {
          caller: challenge.caller,
          eligible: [...challenge.eligible],
          pending: [...challenge.pending],
          responses: { ...challenge.responses },
          youPending: challenge.pending.includes(seat),
        }
      : null,
    summary,
    lastEvent: state.lastEvent,
    seq: state.seq,
    log: state.log.slice(-6),
  };
}

module.exports = {
  GameError,
  cardLabel,
  topDiscard,
  ownMelds,
  hasOwnMeld,
  isDrawEligible,
  takeDiscardPossible,
  createRound,
  applyAction,
  getLegalActions,
  getPlayerView,
};
