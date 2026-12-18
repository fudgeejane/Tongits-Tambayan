'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isSet,
  isRun,
  isValidMeld,
  getMeldType,
  canAddToMeld,
  findMeldCombinations,
  findSapawAdditions,
  analyzeHand,
  normalizeMeld,
} = require('../game/melds');

test('valid sets: 3 or 4 cards of the same rank with distinct suits', () => {
  assert.equal(isSet(['7S', '7H', '7D']), true);
  assert.equal(isSet(['7S', '7H', '7D', '7C']), true);
  assert.equal(getMeldType(['7S', '7H', '7D']), 'set');
  assert.equal(isSet(['7S', '7H']), false, 'two cards is not enough');
  assert.equal(isSet(['7S', '7S', '7H']), false, 'duplicate card');
  assert.equal(isSet(['7S', '7H', '8D']), false, 'mixed ranks');
  assert.equal(isSet(['7S', '7H', '7D', '7C', '7S']), false);
});

test('valid runs: 3+ consecutive same suit, Ace low only', () => {
  assert.equal(isRun(['AS', '2S', '3S']), true, 'A-2-3 is a valid low run');
  assert.equal(isRun(['3S', 'AS', '2S']), true, 'order does not matter');
  assert.equal(isRun(['10H', 'JH', 'QH', 'KH']), true, '10-J-Q-K is valid');
  assert.equal(isRun(['QH', 'KH', 'AH']), false, 'Q-K-A is NOT valid (Ace low only)');
  assert.equal(isRun(['KH', 'AH', '2H']), false, 'no wrap-around runs');
  assert.equal(isRun(['2H', '3H']), false, 'needs 3 cards');
  assert.equal(isRun(['2H', '3H', '4D']), false, 'mixed suits');
  assert.equal(isRun(['2H', '4H', '5H']), false, 'gap in run');
  assert.equal(isRun(['2H', '2H', '3H']), false, 'duplicate card');
  assert.equal(getMeldType(['JD', 'QD', 'KD']), 'run');
  assert.equal(isValidMeld(['AS', 'AH', 'AD']), true);
  assert.equal(isValidMeld(['AS', '2S', '4S']), false);
});

test('sapaw: can add to sets and runs, including multiple cards, but not break rules', () => {
  const ownSet = { type: 'set', cards: ['7S', '7H', '7D'] };
  assert.equal(canAddToMeld(ownSet, ['7C']), true);
  assert.equal(canAddToMeld(ownSet, ['8C']), false, 'wrong rank');
  const fullSet = { type: 'set', cards: ['7S', '7H', '7D', '7C'] };
  assert.equal(canAddToMeld(fullSet, ['8S']), false, 'set of 4 is full');

  const run = { type: 'run', cards: ['5H', '6H', '7H'] };
  assert.equal(canAddToMeld(run, ['4H']), true, 'extend low end');
  assert.equal(canAddToMeld(run, ['8H']), true, 'extend high end');
  assert.equal(canAddToMeld(run, ['8H', '9H']), true, 'multi-card extension');
  assert.equal(canAddToMeld(run, ['9H']), false, 'cannot skip 8');
  assert.equal(canAddToMeld(run, ['4D']), false, 'wrong suit');
  assert.equal(canAddToMeld(run, ['6H']), false, 'duplicate existing card');
  assert.equal(canAddToMeld(run, []), false, 'must add at least one card');
  const aceRun = { type: 'run', cards: ['AS', '2S', '3S'] };
  assert.equal(canAddToMeld(aceRun, ['4S']), true);
  assert.equal(canAddToMeld(aceRun, ['KS']), false, 'Ace cannot be used as high');
  const brook = { type: 'run', cards: ['QS', 'KS'] };
  assert.equal(canAddToMeld(brook, ['AS']), false, 'Q-K-A is never a run');
});

test('findSapawAdditions finds single and chained additions and filters by mustCard', () => {
  const meld = { id: 1, type: 'run', cards: ['5H', '6H', '7H'] };
  const options = findSapawAdditions(meld, ['4H', '3H', '8H', '9D', '2H'], '3H');
  const keys = options.map((o) => [...o].sort().join(','));
  // mustCard 3H requires 4H too, and may optionally include 8H.
  assert.ok(keys.includes('3H,4H'));
  assert.ok(keys.includes('3H,4H,8H'));
  assert.ok(!keys.includes('3H'), '3H alone cannot extend 5-6-7');
  assert.ok(options.every((o) => o.includes('3H')));
  const all = findSapawAdditions(meld, ['4H', '3H', '8H', '2H']);
  const allKeys = all.map((o) => [...o].sort().join(','));
  assert.ok(allKeys.includes('2H,3H,4H'));
  assert.ok(allKeys.includes('8H'));
  assert.ok(!allKeys.some((k) => k.includes('9D')));
});

test('findMeldCombinations enumerates sets and runs present in a hand', () => {
  const hand = ['7S', '7H', '7D', '7C', '5H', '6H', '7H', '8H', 'AS', '2S', '3S', 'KD'];
  const combos = findMeldCombinations(hand);
  const keys = new Set(combos.map((c) => [...c].sort().join(',')));
  assert.ok(keys.has('7D,7H,7S'), '3-card set from four 7s');
  assert.ok(keys.has('7C,7D,7H,7S'), '4-card set');
  assert.ok(keys.has('5H,6H,7H'));
  assert.ok(keys.has('6H,7H,8H'));
  assert.ok(keys.has('5H,6H,7H,8H'));
  assert.ok(keys.has('2S,3S,AS'), 'Ace-low run');
  assert.ok(!keys.has('5H,6H,7S'), 'mixed suit is not a run');
  assert.ok(![...keys].some((k) => k.includes('KD')), 'a lone King cannot form a meld');
  // every returned combo is valid
  assert.ok(combos.every((c) => isValidMeld(c)));
  // combos never contain a card twice
  assert.ok(combos.every((c) => new Set(c).size === c.length));
});

test('analyzeHand minimizes deadwood points and returns melds + deadwood', () => {
  const hand = ['7S', '7H', '7D', '4H', '5H', '6H', 'KS', 'QH', '2C'];
  const result = analyzeHand(hand);
  // Set of 7s (7S 7H 7D) + run 4H 5H 6H, leaving KS (10), QH (10), 2C (2) = 22
  assert.equal(result.deadwoodValue, 22);
  assert.deepEqual([...result.deadwood].sort(), ['2C', 'KS', 'QH'].sort());
  assert.equal(result.melds.length, 2);
  assert.ok(result.melds.every((m) => isValidMeld(m)));

  // Ace low run + 4 of a kind
  const hand2 = ['AS', '2S', '3S', 'KC', 'KH', 'KD', 'KS', '9D'];
  const result2 = analyzeHand(hand2);
  assert.equal(result2.deadwoodValue, 9);
  assert.deepEqual(result2.deadwood, ['9D']);

  // Greedy trap: choosing 6-7-8 vs 5-6-7-8 with a low card remaining.
  const hand3 = ['5C', '6C', '7C', '8C', 'AS', 'AD', 'KH'];
  const result3 = analyzeHand(hand3);
  assert.equal(result3.deadwoodValue, 12, '4-card run (0) + A (1) + K (10) + A (1) = 12');
});

test('normalizeMeld orders runs by rank and sets by suit', () => {
  assert.deepEqual(normalizeMeld(['3H', 'AH', '2H']), ['AH', '2H', '3H']);
  assert.deepEqual(normalizeMeld(['7C', '7S', '7H']), ['7S', '7H', '7C']);
});
