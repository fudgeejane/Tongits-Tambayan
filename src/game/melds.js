'use strict';

const {
  rankOf,
  suitOf,
  rankOrder,
  SUIT_ORDER,
  cardValue,
} = require('./cards');

/**
 * Meld rules for Tongits:
 *  - Set: 3 or 4 cards of the same rank (one of each suit).
 *  - Run: 3+ consecutive cards of the same suit. Ace is LOW only (A-2-3 is valid, Q-K-A is not).
 *  - Sapaw: add one or more cards to ANY exposed meld (including an opponent's).
 */

function keyForCards(cards) {
  return [...cards].sort().join('|');
}

function isSet(cards) {
  if (!Array.isArray(cards) || (cards.length !== 3 && cards.length !== 4)) return false;
  if (new Set(cards).size !== cards.length) return false;
  const rank = rankOf(cards[0]);
  const suits = new Set();
  for (const card of cards) {
    if (rankOf(card) !== rank) return false;
    suits.add(suitOf(card));
  }
  return suits.size === cards.length;
}

function isRun(cards) {
  if (!Array.isArray(cards) || cards.length < 3) return false;
  if (new Set(cards).size !== cards.length) return false;
  const suit = suitOf(cards[0]);
  const orders = [];
  for (const card of cards) {
    if (suitOf(card) !== suit) return false;
    orders.push(rankOrder(card));
  }
  orders.sort((a, b) => a - b);
  // Numeric order has Ace=1 and King=13, so Q-K-A (12,13,1) is rejected and A-2-3 (1,2,3) accepted.
  for (let i = 1; i < orders.length; i++) {
    if (orders[i] !== orders[i - 1] + 1) return false;
  }
  return true;
}

/** Returns 'set', 'run', or null. */
function getMeldType(cards) {
  if (isSet(cards)) return 'set';
  if (isRun(cards)) return 'run';
  return null;
}

function isValidMeld(cards) {
  return getMeldType(cards) !== null;
}

/** Canonical display order for a meld (not required for validity). */
function normalizeMeld(cards) {
  const type = getMeldType(cards);
  const copy = [...cards];
  if (type === 'run') {
    copy.sort((a, b) => rankOrder(a) - rankOrder(b));
  } else {
    copy.sort((a, b) => SUIT_ORDER[suitOf(a)] - SUIT_ORDER[suitOf(b)] || rankOrder(a) - rankOrder(b));
  }
  return copy;
}

/** True if every card in `additions` can be appended to `meld` while keeping a valid meld of the same type. */
function canAddToMeld(meld, additions) {
  if (!meld || !Array.isArray(meld.cards) || !Array.isArray(additions) || additions.length === 0) return false;
  const baseType = meld.type || getMeldType(meld.cards);
  if (!baseType) return false;
  const combined = [...meld.cards, ...additions];
  if (new Set(combined).size !== combined.length) return false; // no overlaps or duplicates
  return getMeldType(combined) === baseType;
}

/** Combinations of `arr` with size `k`. */
function combinations(arr, k) {
  const out = [];
  const pick = (start, chosen) => {
    if (chosen.length === k) {
      out.push([...chosen]);
      return;
    }
    for (let i = start; i <= arr.length - (k - chosen.length); i++) {
      chosen.push(arr[i]);
      pick(i + 1, chosen);
      chosen.pop();
    }
  };
  pick(0, []);
  return out;
}

/**
 * Find every distinct valid meld that can be formed entirely from `hand`.
 * Returns normalized card arrays. Used for move validation and bot analysis.
 */
function findMeldCombinations(hand) {
  const cards = [...new Set(hand)];
  const found = new Map();
  const add = (meld) => {
    const key = keyForCards(meld);
    if (!found.has(key)) found.set(key, normalizeMeld(meld));
  };

  // Sets
  const byRank = new Map();
  for (const card of cards) {
    const rank = rankOf(card);
    if (!byRank.has(rank)) byRank.set(rank, []);
    byRank.get(rank).push(card);
  }
  for (const group of byRank.values()) {
    if (group.length >= 3) {
      for (const combo of combinations(group, 3)) add(combo);
      if (group.length >= 4) {
        for (const combo of combinations(group, 4)) add(combo);
      }
    }
  }

  // Runs
  const bySuit = new Map();
  for (const card of cards) {
    const suit = suitOf(card);
    if (!bySuit.has(suit)) bySuit.set(suit, []);
    bySuit.get(suit).push(card);
  }
  for (const group of bySuit.values()) {
    const sorted = [...group].sort((a, b) => rankOrder(a) - rankOrder(b));
    // Split into maximal consecutive stretches, then take every sub-window of length >= 3.
    let start = 0;
    for (let i = 1; i <= sorted.length; i++) {
      const continues = i < sorted.length && rankOrder(sorted[i]) === rankOrder(sorted[i - 1]) + 1;
      if (!continues) {
        for (let a = start; a < i; a++) {
          for (let b = a + 2; b < i; b++) add(sorted.slice(a, b + 1));
        }
        start = i;
      }
    }
  }

  return [...found.values()];
}

/**
 * Enumerate every non-empty set of cards from `hand` that can be added to `meld`.
 * If `mustCard` is supplied, only addition sets that include that card are returned.
 *
 * Exposed melds are always valid, so every valid extension can be built one card at a time
 * from a valid shorter extension (nearest card first for runs), which keeps this search small.
 */
function findSapawAdditions(meld, hand, mustCard = null) {
  const available = [...new Set(hand)].filter((c) => !meld.cards.includes(c));
  const found = new Map();
  const queue = [[]];
  const seen = new Set(['']);
  while (queue.length > 0) {
    const added = queue.shift();
    for (const card of available) {
      if (added.includes(card)) continue;
      const next = [...added, card];
      const key = keyForCards(next);
      if (seen.has(key)) continue;
      if (canAddToMeld(meld, next)) {
        seen.add(key);
        found.set(key, normalizeMeld(next));
        queue.push(next);
      }
    }
  }
  const options = [...found.values()];
  return mustCard ? options.filter((opt) => opt.includes(mustCard)) : options;
}

/**
 * Choose a disjoint set of melds from `hand` that minimizes deadwood points
 * (tie-break: fewer deadwood cards). Hand sizes are at most 14, so a bitmask DP is tiny.
 *
 * Returns { melds: [[card]], deadwood: [card], deadwoodValue, deadwoodCount }.
 */
function analyzeHand(hand) {
  const cards = [...new Set(hand)];
  const n = cards.length;
  const index = new Map(cards.map((c, i) => [c, i]));
  const candidates = findMeldCombinations(cards)
    .map((meld) => {
      const mask = meld.reduce((acc, c) => acc | (1 << index.get(c)), 0);
      return { mask, cards: meld };
    })
    .filter((c) => (c.mask.toString(2).match(/1/g) || []).length === c.cards.length);

  // For each card position, candidate melds whose lowest set card is that position.
  const meldsByLowestBit = Array.from({ length: n }, () => []);
  for (const cand of candidates) {
    const lowest = cand.mask & -cand.mask;
    const bit = Math.round(Math.log2(lowest));
    meldsByLowestBit[bit].push(cand);
  }

  const memo = new Map();
  const fullMask = (1 << n) - 1;

  function solve(mask) {
    if (mask === 0) return { value: 0, deadCount: 0, melds: [] };
    if (memo.has(mask)) return memo.get(mask);
    const lowest = mask & -mask;
    const bit = Math.round(Math.log2(lowest));
    const without = mask ^ lowest;

    // Option 1: lowest remaining card is deadwood.
    const skip = solve(without);
    let best = {
      value: skip.value + cardValue(cards[bit]),
      deadCount: skip.deadCount + 1,
      melds: skip.melds,
    };

    // Option 2: use a meld containing the lowest remaining card.
    for (const cand of meldsByLowestBit[bit]) {
      if ((cand.mask & mask) !== cand.mask) continue;
      const rest = solve(mask ^ cand.mask);
      const option = { value: rest.value, deadCount: rest.deadCount, melds: [cand.cards, ...rest.melds] };
      if (option.value < best.value || (option.value === best.value && option.deadCount < best.deadCount)) {
        best = option;
      }
    }
    if (best.melds === skip.melds) best = { ...best, melds: [...skip.melds] };
    memo.set(mask, best);
    return best;
  }

  const result = solve(fullMask);
  const melded = new Set(result.melds.flat());
  const deadwood = cards.filter((c) => !melded.has(c));
  return {
    melds: result.melds,
    deadwood,
    deadwoodValue: result.value,
    deadwoodCount: deadwood.length,
  };
}

module.exports = {
  keyForCards,
  isSet,
  isRun,
  getMeldType,
  isValidMeld,
  normalizeMeld,
  canAddToMeld,
  combinations,
  findMeldCombinations,
  findSapawAdditions,
  analyzeHand,
};
