'use strict';

/**
 * Card primitives for a standard 52-card deck (no jokers).
 * A card is represented as a compact string: rank + suit, e.g. "AS", "10H", "KD".
 *   ranks: A, 2..10, J, Q, K   (Ace is always low in runs)
 *   suits: S (spades), H (hearts), D (diamonds), C (clubs)
 */

const SUITS = ['S', 'H', 'D', 'C'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SUIT_ORDER = { S: 0, H: 1, D: 2, C: 3 };

// Order used for runs: Ace low = 1, ..., King = 13.
const RUN_ORDER = {
  A: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, 10: 10, J: 11, Q: 12, K: 13,
};

function createDeck() {
  const deck = [];
  for (const suit of SUITS) {
    for (const rank of RANKS) deck.push(rank + suit);
  }
  return deck;
}

function isValidCard(card) {
  if (typeof card !== 'string' || card.length < 2) return false;
  const suit = card.slice(-1);
  const rank = card.slice(0, -1);
  return SUITS.includes(suit) && RANKS.includes(rank);
}

function rankOf(card) {
  return card.slice(0, -1);
}

function suitOf(card) {
  return card.slice(-1);
}

/** Run position, Ace low: A=1 ... K=13. */
function rankOrder(card) {
  return RUN_ORDER[rankOf(card)];
}

/** Point value used for scoring: A=1, 2-10 face value, J/Q/K=10. */
function cardValue(card) {
  const rank = rankOf(card);
  if (rank === 'A') return 1;
  if (rank === 'J' || rank === 'Q' || rank === 'K') return 10;
  return Number(rank);
}

function handValue(cards) {
  return cards.reduce((sum, c) => sum + cardValue(c), 0);
}

function shuffle(cards, rng = Math.random) {
  const out = [...cards];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Sort helper for display: mode "suit" groups suits then ranks, "rank" groups ranks then suits. */
function sortCards(cards, mode = 'suit') {
  const copy = [...cards];
  if (mode === 'rank') {
    copy.sort((a, b) => rankOrder(a) - rankOrder(b) || SUIT_ORDER[suitOf(a)] - SUIT_ORDER[suitOf(b)]);
  } else {
    copy.sort((a, b) => SUIT_ORDER[suitOf(a)] - SUIT_ORDER[suitOf(b)] || rankOrder(a) - rankOrder(b));
  }
  return copy;
}

module.exports = {
  SUITS,
  RANKS,
  SUIT_ORDER,
  RUN_ORDER,
  createDeck,
  isValidCard,
  rankOf,
  suitOf,
  rankOrder,
  cardValue,
  handValue,
  shuffle,
  sortCards,
};
