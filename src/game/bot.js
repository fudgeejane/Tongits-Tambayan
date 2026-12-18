'use strict';

const { cardValue, rankOrder, suitOf, SUIT_ORDER } = require('./cards');
const {
  findMeldCombinations,
  findSapawAdditions,
  analyzeHand,
  canAddToMeld,
  keyForCards,
} = require('./melds');
const { isDrawEligible, getLegalActions } = require('./engine');

/**
 * Bot AI — pure decision functions. Bots only use information a human player can see:
 * their own hand, all exposed melds, the top discard, stock/discard counts, their own
 * chips and the public hand COUNTS of opponents. Opponents' hidden cards are never read.
 *
 * Difficulty:
 *  - easy:   greedy meld choice, no optional sapaw, ignores dangerous discards, and only
 *            calls/fights a Draw with a very low hand.
 *  - normal: optimal meld partition, takes helpful sapaw (including opponents' melds),
 *            avoids dangerous discards, and calls/fights Draw when unmatched points are low.
 */

const BOT_DIFFICULTIES = ['easy', 'normal'];
const DRAW_CALL_THRESHOLD = { easy: 4, normal: 8 };
const FIGHT_THRESHOLD = { easy: 6, normal: 12 };

function handWithout(hand, cards) {
  const remove = new Set(cards);
  return hand.filter((c) => !remove.has(c));
}

function evaluateRemaining(remaining) {
  const info = analyzeHand(remaining);
  return { deadValue: info.deadwoodValue, deadCount: info.deadwoodCount, left: remaining.length };
}

/** Lower deadwood value is better; tie-break: fewer deadwood cards, then fewer cards left. */
function isBetterMove(candidate, best) {
  if (!best) return true;
  if (candidate.deadValue !== best.deadValue) return candidate.deadValue < best.deadValue;
  if (candidate.deadCount !== best.deadCount) return candidate.deadCount < best.deadCount;
  return candidate.left < best.left;
}

/** A card is dangerous to discard if any exposed meld could immediately take it as sapaw. */
function isDangerousDiscard(state, card) {
  for (const meld of state.melds) {
    if (canAddToMeld(meld, [card])) return true;
  }
  return false;
}

/**
 * Pick a card to discard from the current hand.
 *  - Easy: highest-value card, ignoring what opponents could use.
 *  - Normal: prefers high-value cards but strongly avoids cards an opponent could pick up
 *    and sapaw immediately; tie-breaks toward isolated, lower-utility cards.
 */
function chooseDiscard(state, seat, difficulty) {
  const me = state.players.find((p) => p.seat === seat);
  const hand = [...me.hand];
  if (hand.length === 1) return hand[0];

  if (difficulty === 'easy') {
    return [...hand].sort(
      (a, b) =>
        cardValue(b) - cardValue(a) ||
        rankOrder(b) - rankOrder(a) ||
        SUIT_ORDER[suitOf(b)] - SUIT_ORDER[suitOf(a)],
    )[0];
  }

  let bestCard = null;
  let bestScore = -Infinity;
  for (const card of hand) {
    let score = cardValue(card) * 10;
    if (isDangerousDiscard(state, card)) score -= 200;

    // Slight preference for discarding cards with fewer neighbours in our own hand
    // (less likely to become part of a future run) and lower rank ties.
    for (const other of hand) {
      if (other === card) continue;
      if (suitOf(other) === suitOf(card) && Math.abs(rankOrder(other) - rankOrder(card)) === 1) {
        score -= 3;
      }
      if (other.slice(0, -1) === card.slice(0, -1)) score -= 2;
    }
    if (score > bestScore) {
      bestScore = score;
      bestCard = card;
    }
  }
  return bestCard;
}

function legalMeldMoves(state, seat, mustCard) {
  const me = state.players.find((p) => p.seat === seat);
  const moves = [];
  for (const cards of findMeldCombinations(me.hand)) {
    if (mustCard && !cards.includes(mustCard)) continue;
    moves.push({ type: 'meld', cards });
  }
  for (const meld of state.melds) {
    for (const additions of findSapawAdditions(meld, me.hand, mustCard || null)) {
      moves.push({ type: 'sapaw', meldId: meld.id, cards: additions });
    }
  }
  return moves;
}

function pickBestMove(me, moves) {
  let best = null;
  let bestEval = null;
  for (const move of moves) {
    const remaining = handWithout(me.hand, move.cards);
    const evaluation = evaluateRemaining(remaining);
    if (isBetterMove(evaluation, bestEval)) {
      bestEval = evaluation;
      best = move;
    }
  }
  return best;
}

/** Decide the single next meld/sapaw action while in the discard phase, or null to discard. */
function chooseMeldAction(state, seat, difficulty) {
  const me = state.players.find((p) => p.seat === seat);
  const must = state.mustMeldCard;

  // 1. The card taken from the discard pile must be melded immediately.
  if (must) {
    const moves = legalMeldMoves(state, seat, must);
    if (moves.length === 0) return null; // should never happen; engine checks takeDiscard legality
    if (difficulty === 'easy') return { type: moves[0].type, cards: [...moves[0].cards], meldId: moves[0].meldId };
    const best = pickBestMove(me, moves);
    return { type: best.type, cards: [...best.cards], meldId: best.meldId };
  }

  if (difficulty === 'easy') {
    // Greedy: expose the first meld found (may be suboptimal), and never sapaw optionally.
    const melds = findMeldCombinations(me.hand);
    if (melds.length > 0) return { type: 'meld', cards: [...melds[0]] };
    return null;
  }

  // Normal: expose melds from the optimal partition, largest first.
  const analysis = analyzeHand(me.hand);
  if (analysis.melds.length > 0) {
    const meld = [...analysis.melds].sort((a, b) => b.length - a.length || keyForCards(a).localeCompare(keyForCards(b)))[0];
    return { type: 'meld', cards: [...meld] };
  }

  // Then shed any deadwood card(s) by sapaw-ing onto any exposed meld (ours or opponents').
  const sapawMoves = [];
  for (const meld of state.melds) {
    for (const additions of findSapawAdditions(meld, me.hand)) {
      sapawMoves.push({ type: 'sapaw', meldId: meld.id, cards: additions });
    }
  }
  if (sapawMoves.length > 0) {
    const best = pickBestMove(me, sapawMoves);
    return { type: 'sapaw', meldId: best.meldId, cards: [...best.cards] };
  }
  return null;
}

/**
 * Choose the next action for a bot-controlled seat.
 * Returns an action object for engine.applyAction, or null if it is not this seat's move.
 */
function chooseBotAction(state, seat, difficulty = 'normal', _rng = Math.random) {
  if (!state || state.status !== 'playing') return null;
  const level = BOT_DIFFICULTIES.includes(difficulty) ? difficulty : 'normal';
  const me = state.players.find((p) => p.seat === seat);
  if (!me) return null;

  // Responding to someone else's Draw call.
  if (
    state.phase === 'draw_response' &&
    state.drawChallenge &&
    state.drawChallenge.pending.includes(seat)
  ) {
    const points = analyzeHand(me.hand).deadwoodValue;
    return { type: 'respondDraw', accept: points <= FIGHT_THRESHOLD[level] };
  }

  if (state.turnSeat !== seat) return null;

  if (state.phase === 'awaiting_draw') {
    const actions = getLegalActions(state, seat);

    // Call Draw when holding exposed, untouched meld and a low-value hand.
    if (actions.canCallDraw && isDrawEligible(state, seat)) {
      if (analyzeHand(me.hand).deadwoodValue <= DRAW_CALL_THRESHOLD[level]) return { type: 'callDraw' };
    }

    // Prefer the discard pile whenever it completes a meld or a sapaw immediately.
    if (actions.canTakeDiscard) return { type: 'takeDiscard' };
    if (actions.canDrawStock) return { type: 'drawStock' };
    return null;
  }

  if (state.phase === 'awaiting_discard') {
    // The dealer's opening turn is discard-only.
    if (state.opening) return { type: 'discard', card: chooseDiscard(state, seat, level) };

    const move = chooseMeldAction(state, seat, level);
    if (move) return move;

    if (me.hand.length === 0) return null; // round already over
    return { type: 'discard', card: chooseDiscard(state, seat, level) };
  }

  return null;
}

module.exports = {
  BOT_DIFFICULTIES,
  DRAW_CALL_THRESHOLD,
  FIGHT_THRESHOLD,
  isDangerousDiscard,
  chooseDiscard,
  chooseMeldAction,
  chooseBotAction,
};
