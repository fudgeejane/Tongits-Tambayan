'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { cardValue, handValue } = require('../game/cards');
const {
  splitAmount,
  unmatchedValue,
  resolveStockWinners,
  resolveDrawWinners,
  computeSettlement,
} = require('../game/scoring');

test('card values and hand value: A=1, 2-10 face, J/Q/K=10', () => {
  assert.equal(cardValue('AS'), 1);
  assert.equal(cardValue('10D'), 10);
  assert.equal(cardValue('2C'), 2);
  assert.equal(cardValue('JH'), 10);
  assert.equal(cardValue('QS'), 10);
  assert.equal(cardValue('KC'), 10);
  assert.equal(handValue(['AS', '5S', '5H', 'KD']), 1 + 5 + 5 + 10);
  assert.equal(handValue([]), 0);
});

test('splitAmount gives the remainder to the earliest recipients', () => {
  assert.deepEqual(Object.fromEntries(splitAmount(10, [0, 1, 2])), { 0: 4, 1: 3, 2: 3 });
  assert.deepEqual(Object.fromEntries(splitAmount(30, [2, 0])), { 2: 15, 0: 15 });
  assert.deepEqual(Object.fromEntries(splitAmount(31, [2, 0])), { 2: 16, 0: 15 });
  assert.equal(splitAmount(10, []).size, 0);
});

test('resolveStockWinners: lowest non-burned wins, ties ordered by priority, burned ignored', () => {
  const players = [
    { seat: 0, hand: ['AS', '2S'] }, // 3, but burned
    { seat: 1, hand: ['3S', '4S'] }, // 7
    { seat: 2, hand: ['2D', '5D'] }, // 7
  ];
  assert.deepEqual(resolveStockWinners(players, [0], [2, 1, 0]), [2, 1], 'tied on 7, priority [2,1,0]');
  assert.deepEqual(resolveStockWinners(players, [0], [1, 2, 0]), [1, 2], 'priority decides order');
  assert.deepEqual(resolveStockWinners(players, [0, 2], [1, 2, 0]), [1], 'burned low hand cannot win');
});

test('resolveStockWinners: all-burned fallback awards the pot to the lowest hand', () => {
  const players = [
    { seat: 0, hand: ['3S'] }, // 3
    { seat: 1, hand: ['KS', 'QS'] }, // 20
    { seat: 2, hand: ['2S'] }, // 2
  ];
  assert.deepEqual(resolveStockWinners(players, [0, 1, 2], [0, 1, 2]), [2]);
});

test('showdown compares unmatched points, excluding valid unexposed melds', () => {
  const players = [
    { seat: 0, hand: ['6S'] }, // 6 unmatched points
    { seat: 1, hand: ['7S', '7H', '7D', 'AS', 'AH'] }, // set of sevens; 2 unmatched points
    { seat: 2, hand: ['KS'] }, // 10 unmatched points
  ];

  assert.equal(unmatchedValue(players[1].hand), 2);
  assert.deepEqual(resolveDrawWinners(players, 0, [1]), [1]);
  assert.deepEqual(resolveStockWinners(players, [], [0, 1, 2]), [1]);
});

test('resolveDrawWinners: challengers beat the caller on ties; tied challengers split', () => {
  const players = [
    { seat: 0, hand: ['5S', '5H'] }, // 10 (caller)
    { seat: 1, hand: ['10S'] }, // 10 (challenger)
    { seat: 2, hand: ['KS', '4D'] }, // 14
  ];
  assert.deepEqual(resolveDrawWinners(players, 0, [1]), [1], 'challenger wins tie');
  assert.deepEqual(resolveDrawWinners(players, 0, [2]), [0], 'caller beats higher challenger');
  assert.deepEqual(resolveDrawWinners(players, 0, []), [0], 'everyone folded');
  assert.deepEqual(resolveDrawWinners(players, 0, [1, 2]), [1]);

  const tiedChallengers = [
    { seat: 0, hand: ['6S', '5H'] }, // 11 caller
    { seat: 1, hand: ['4S', '4H'] }, // 8
    { seat: 2, hand: ['3S', '5D'] }, // 8
  ];
  assert.deepEqual(resolveDrawWinners(tiedChallengers, 0, [1, 2]), [1, 2], 'tied challengers both win');
});

test('settlement: Tongits win takes pot + 1x ante bonus from each opponent (no burn)', () => {
  const ante = 50;
  const players = [
    { seat: 0, chips: 950, hand: [] },
    { seat: 1, chips: 950, hand: ['KS'] },
    { seat: 2, chips: 950, hand: ['QD'] },
  ];
  const s = computeSettlement({ reason: 'tongits', ante, pot: 150, players, winners: [0], burned: [] });
  assert.deepEqual(s.chips, { 0: 1200, 1: 900, 2: 900 });
  assert.deepEqual(s.charges[1], { tongitsBonus: 50, burnPenalty: 0, total: 50 });
  assert.equal(s.received[0].pot, 150);
  assert.equal(s.received[0].tongitsBonus, 100);
  assert.equal(s.received[0].burnPenalty, 0);
  assert.equal(s.received[0].total, 250);
  // zero-sum: pot + all balances unchanged
  assert.equal(s.chips[0] + s.chips[1] + s.chips[2], 950 * 3 + 150);
});

test('settlement: burned opponents pay Tongits bonus AND burn penalty (max 2x ante)', () => {
  const ante = 50;
  const players = [
    { seat: 0, chips: 950, hand: [] }, // winner
    { seat: 1, chips: 950, hand: ['KS'] }, // exposed a meld, not burned
    { seat: 2, chips: 950, hand: ['QS', 'JH'] }, // no exposed meld -> burned
  ];
  const s = computeSettlement({ reason: 'tongits', ante, pot: 150, players, winners: [0], burned: [2] });
  assert.deepEqual(s.chips, { 0: 1250, 1: 900, 2: 850 });
  assert.deepEqual(s.charges[2], { tongitsBonus: 50, burnPenalty: 50, total: 100 });
  assert.deepEqual(s.burned, [2]);
  assert.equal(s.pools.tongitsBonus, 100);
  assert.equal(s.pools.burnPenalty, 50);
  assert.equal(s.chips[0] + s.chips[1] + s.chips[2], 3000);
});

test('settlement: payments are capped by a player\'s chips, never negative', () => {
  const ante = 100;
  const players = [
    { seat: 0, chips: 900, hand: [] }, // winner
    { seat: 1, chips: 0, hand: ['KS'] }, // started with exactly 100, ante left 0
    { seat: 2, chips: 40, hand: ['QS'] }, // only 40 left, burned -> bonus 40, burn 0
  ];
  const s = computeSettlement({ reason: 'tongits', ante, pot: 300, players, winners: [0], burned: [2] });
  assert.deepEqual(s.charges[1], { tongitsBonus: 0, burnPenalty: 0, total: 0 });
  assert.deepEqual(s.charges[2], { tongitsBonus: 40, burnPenalty: 0, total: 40 });
  assert.deepEqual(s.chips, { 0: 1240, 1: 0, 2: 0 });
  assert.ok(s.chips[0] >= 0 && s.chips[1] >= 0 && s.chips[2] >= 0);
});

test('settlement: Draw fold — caller takes pot, only burned players pay burn penalty', () => {
  const ante = 10;
  const players = [
    { seat: 0, chips: 990, hand: ['5S'] }, // caller, exposed meld
    { seat: 1, chips: 990, hand: ['KS'] }, // folded with a meld -> not burned
    { seat: 2, chips: 990, hand: ['QS'] }, // auto-folded, no meld -> burned
  ];
  const s = computeSettlement({ reason: 'draw_fold', ante, pot: 30, players, winners: [0], burned: [2] });
  assert.deepEqual(s.chips, { 0: 1030, 1: 990, 2: 980 });
  assert.equal(s.charges[1].tongitsBonus, 0, 'no Tongits bonus on a Draw call');
  assert.equal(s.charges[1].total, 0, 'voluntary folder with a meld pays nothing extra');
  assert.deepEqual(s.charges[2], { tongitsBonus: 0, burnPenalty: 10, total: 10 });
});

test('settlement: contested Draw splits the pot between tied challengers and shares burn penalties', () => {
  const ante = 50;
  const players = [
    { seat: 0, chips: 950, hand: ['6S', '5H'] }, // caller loses
    { seat: 1, chips: 950, hand: ['4S', '4H'] }, // challenger, 8 pts
    { seat: 2, chips: 950, hand: ['3S', '5D'] }, // challenger, 8 pts
  ];
  const s = computeSettlement({ reason: 'draw_fight', ante, pot: 150, players, winners: [1, 2], burned: [] });
  assert.deepEqual(s.chips, { 0: 950, 1: 1025, 2: 1025 });
  assert.equal(s.pools.tongitsBonus, 0);
  assert.equal(s.received[1].pot, 75);
  assert.equal(s.received[2].pot, 75);
  assert.equal(s.burned.length, 0);
  assert.equal(s.chips[0] + s.chips[1] + s.chips[2], 3000);
});

test('settlement: stock exhaustion splits pot, odd chip to priority winner, burned pays penalty', () => {
  const ante = 50;
  const players = [
    { seat: 0, chips: 950, hand: ['5S'] }, // 5, burned
    { seat: 1, chips: 950, hand: ['4S'] }, // 4, winner #2 in priority [2,1]
    { seat: 2, chips: 950, hand: ['4D'] }, // 4, winner #1
  ];
  // Use a pot of 151 to exercise the odd-chip rule (real pots are 3*ante = 150, which divides evenly).
  const s = computeSettlement({ reason: 'stock', ante, pot: 151, players, winners: [2, 1], burned: [0] });
  assert.equal(s.received[2].pot, 76, 'earliest winner gets odd chip');
  assert.equal(s.received[1].pot, 75);
  // seat 0 pays 50 burn penalty, split 25/25 between both winners
  assert.equal(s.charges[0].burnPenalty, 50);
  assert.equal(s.chips[0], 900);
  assert.equal(s.chips[2], 950 + 76 + 25);
  assert.equal(s.chips[1], 950 + 75 + 25);
  assert.equal(s.chips[0] + s.chips[1] + s.chips[2], 950 * 3 + 151);
});
