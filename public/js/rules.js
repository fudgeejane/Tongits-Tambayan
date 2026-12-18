/*
 * Client-side Tongits card helpers. These are only used for UI hints (button enabled
 * states, sorting, local previews); the authoritative validation lives on the server
 * in src/game/engine.js and src/game/melds.js.
 */
(function (global) {
  'use strict';

  var SUITS = ['S', 'H', 'D', 'C'];
  var RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  var SUIT_ORDER = { S: 0, H: 1, D: 2, C: 3 };
  var RUN_ORDER = {
    A: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, 10: 10, J: 11, Q: 12, K: 13,
  };
  var SUIT_SYMBOL = { S: '\u2660', H: '\u2665', D: '\u2666', C: '\u2663' };
  var SUIT_NAME = { S: 'Spades', H: 'Hearts', D: 'Diamonds', C: 'Clubs' };
  var RANK_NAME = {
    A: 'Ace', 2: 'Two', 3: 'Three', 4: 'Four', 5: 'Five', 6: 'Six', 7: 'Seven', 8: 'Eight',
    9: 'Nine', 10: 'Ten', J: 'Jack', Q: 'Queen', K: 'King',
  };

  function rankOf(card) {
    return card.slice(0, -1);
  }
  function suitOf(card) {
    return card.slice(-1);
  }
  function rankOrder(card) {
    return RUN_ORDER[rankOf(card)];
  }
  function isRed(card) {
    return suitOf(card) === 'H' || suitOf(card) === 'D';
  }
  function cardValue(card) {
    var rank = rankOf(card);
    if (rank === 'A') return 1;
    if (rank === 'J' || rank === 'Q' || rank === 'K') return 10;
    return Number(rank);
  }
  function handValue(cards) {
    return cards.reduce(function (sum, c) {
      return sum + cardValue(c);
    }, 0);
  }
  function cardLabel(card) {
    return rankOf(card) + SUIT_SYMBOL[suitOf(card)];
  }
  function cardAria(card) {
    return RANK_NAME[rankOf(card)] + ' of ' + SUIT_NAME[suitOf(card)];
  }
  /** Short, readable card name, e.g. "2 of Spades" — used in tooltips and the discard viewer. */
  function cardName(card) {
    return rankOf(card) + ' of ' + SUIT_NAME[suitOf(card)];
  }
  function sortCards(cards, mode) {
    var copy = cards.slice();
    if (mode === 'rank') {
      copy.sort(function (a, b) {
        return rankOrder(a) - rankOrder(b) || SUIT_ORDER[suitOf(a)] - SUIT_ORDER[suitOf(b)];
      });
    } else {
      copy.sort(function (a, b) {
        return SUIT_ORDER[suitOf(a)] - SUIT_ORDER[suitOf(b)] || rankOrder(a) - rankOrder(b);
      });
    }
    return copy;
  }

  function isSet(cards) {
    if (!Array.isArray(cards) || (cards.length !== 3 && cards.length !== 4)) return false;
    if (new Set(cards).size !== cards.length) return false;
    var rank = rankOf(cards[0]);
    var suits = new Set();
    for (var i = 0; i < cards.length; i++) {
      if (rankOf(cards[i]) !== rank) return false;
      suits.add(suitOf(cards[i]));
    }
    return suits.size === cards.length;
  }

  function isRun(cards) {
    if (!Array.isArray(cards) || cards.length < 3) return false;
    if (new Set(cards).size !== cards.length) return false;
    var suit = suitOf(cards[0]);
    var orders = [];
    for (var i = 0; i < cards.length; i++) {
      if (suitOf(cards[i]) !== suit) return false;
      orders.push(rankOrder(cards[i]));
    }
    orders.sort(function (a, b) {
      return a - b;
    });
    for (var j = 1; j < orders.length; j++) {
      if (orders[j] !== orders[j - 1] + 1) return false;
    }
    return true;
  }

  function getMeldType(cards) {
    if (isSet(cards)) return 'set';
    if (isRun(cards)) return 'run';
    return null;
  }
  function isValidMeld(cards) {
    return getMeldType(cards) !== null;
  }
  function normalizeMeld(cards) {
    var type = getMeldType(cards);
    var copy = cards.slice();
    if (type === 'run') {
      copy.sort(function (a, b) {
        return rankOrder(a) - rankOrder(b);
      });
    } else {
      copy.sort(function (a, b) {
        return SUIT_ORDER[suitOf(a)] - SUIT_ORDER[suitOf(b)] || rankOrder(a) - rankOrder(b);
      });
    }
    return copy;
  }
  function canAddToMeld(meld, additions) {
    if (!meld || !Array.isArray(meld.cards) || !Array.isArray(additions) || additions.length === 0) return false;
    var baseType = meld.type || getMeldType(meld.cards);
    if (!baseType) return false;
    var combined = meld.cards.concat(additions);
    if (new Set(combined).size !== combined.length) return false;
    return getMeldType(combined) === baseType;
  }

  global.TongitsRules = {
    SUITS: SUITS,
    RANKS: RANKS,
    SUIT_SYMBOL: SUIT_SYMBOL,
    rankOf: rankOf,
    suitOf: suitOf,
    rankOrder: rankOrder,
    isRed: isRed,
    cardValue: cardValue,
    handValue: handValue,
    cardLabel: cardLabel,
    cardAria: cardAria,
    cardName: cardName,
    sortCards: sortCards,
    isSet: isSet,
    isRun: isRun,
    getMeldType: getMeldType,
    isValidMeld: isValidMeld,
    normalizeMeld: normalizeMeld,
    canAddToMeld: canAddToMeld,
  };
})(typeof window !== 'undefined' ? window : globalThis);
