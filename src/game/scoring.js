'use strict';

const { cardValue, handValue } = require('./cards');
const { analyzeHand } = require('./melds');

function unmatchedValue(cards) {
  return analyzeHand(cards).deadwoodValue;
}

/**
 * Scoring and payout logic (pure functions, no game-state mutation).
 *
 * HOUSE RULES (as confirmed for this app):
 *  - Everyone antes the fixed table ante (10 / 50 / 100) into the pot.
 *  - The engine passes a pot amount to award only when the table's consecutive-win
 *    condition is met. On a split award, remainder goes to the first winner.
 *  - Tongits bonus: on a Tongits win ONLY, every opponent pays the winner 1x ante.
 *  - Burned player: any non-winner with NO exposed meld of their own at round end
 *    (sapaw on someone else's meld does NOT count as exposing a meld). A burned
 *    player cannot win and pays the winner(s) a burn penalty of 1x ante.
 *  - Both charges stack on a Tongits win (max 2x ante per opponent).
 *  - A player never pays more than the chips they hold; payments are capped and
 *    chips can never go negative.
 *  - Side stakes are split equally among winners on a split pot, with any
 *    remainder going to the earliest winner in priority order.
 */

/** Split an integer total among recipients in priority order. Remainder goes to the earliest. */
function splitAmount(total, recipients) {
  const shares = new Map();
  const n = recipients.length;
  if (n === 0) return shares;
  const base = Math.floor(total / n);
  const remainder = total - base * n;
  recipients.forEach((seat, idx) => shares.set(seat, base + (idx < remainder ? 1 : 0)));
  return shares;
}

/**
 * Choose the lowest-unmatched-point winner(s) when the stock runs out.
 * Only non-burned players are eligible. If everyone is burned, fall back to all
 * players so the pot is still awarded. `priorityOrder` decides tie order.
 */
function resolveStockWinners(players, burnedSeats, priorityOrder) {
  const burned = new Set(burnedSeats);
  let candidates = players.filter((p) => !burned.has(p.seat));
  if (candidates.length === 0) candidates = [...players]; // all-burned fallback
  const values = new Map(candidates.map((p) => [p.seat, unmatchedValue(p.hand)]));
  const min = Math.min(...values.values());
  return orderTiedSeats(values, min, priorityOrder, players);
}

/**
 * Resolve a contested Draw (Fight):
 *  - If nobody accepted the challenge, the caller wins.
 *  - Otherwise the caller and all challengers compare unmatched points.
 *  - Lowest wins. A challenger beats the caller on a tie.
 *  - Tied challengers at the lowest value all win (pot is split between them).
 */
function resolveDrawWinners(players, caller, challengers) {
  const uniqueChallengers = [...new Set(challengers)].filter((s) => s !== caller);
  if (uniqueChallengers.length === 0) return [caller];

  const values = new Map(players.map((p) => [p.seat, unmatchedValue(p.hand)]));
  const callerValue = values.get(caller);
  let minChallenger = Infinity;
  for (const seat of uniqueChallengers) {
    minChallenger = Math.min(minChallenger, values.get(seat));
  }
  if (minChallenger <= callerValue) {
    return uniqueChallengers.filter((seat) => values.get(seat) === minChallenger);
  }
  return [caller];
}

function orderTiedSeats(valuesMap, targetValue, priorityOrder, players) {
  const tied = new Set(
    [...valuesMap.entries()].filter(([, value]) => value === targetValue).map(([seat]) => seat),
  );
  const ordered = [];
  for (const seat of priorityOrder || []) {
    if (tied.has(seat) && !ordered.includes(seat)) ordered.push(seat);
  }
  for (const p of players) {
    if (tied.has(p.seat) && !ordered.includes(p.seat)) ordered.push(p.seat);
  }
  return ordered;
}

/**
 * Compute the chip settlement for a finished round.
 *
 * @param {object} args
 * @param {'tongits'|'draw_fold'|'draw_fight'|'stock'} args.reason
 * @param {number} args.ante
 * @param {number} args.pot                 chips already collected from antes
 * @param {Array<{seat:number, chips:number, hand:string[]}>} args.players
 *        `chips` is the balance AFTER antes were deducted.
 * @param {number[]} args.winners           ordered winner seats (first gets odd remainder)
 * @param {number[]} args.burned            non-winner seats with no exposed meld of their own
 */
function computeSettlement({ reason, ante, pot, players, winners, burned }) {
  if (!Array.isArray(winners) || winners.length === 0) {
    throw new Error('computeSettlement requires at least one winner');
  }
  const orderedWinners = [...new Set(winners)];
  const winnerSet = new Set(orderedWinners);
  const burnedSet = new Set(burned.filter((s) => !winnerSet.has(s)));
  const bySeat = new Map(players.map((p) => [p.seat, p]));

  const chips = new Map(players.map((p) => [p.seat, p.chips]));
  const charges = {};
  const received = {};
  for (const p of players) {
    charges[p.seat] = { tongitsBonus: 0, burnPenalty: 0, total: 0 };
    received[p.seat] = { pot: 0, tongitsBonus: 0, burnPenalty: 0, sideTotal: 0, total: 0 };
  }

  // 1. Split the pot among the winner(s).
  const potShares = splitAmount(pot, orderedWinners);
  for (const [seat, amount] of potShares) {
    chips.set(seat, chips.get(seat) + amount);
    received[seat].pot = amount;
  }

  // 2. Collect side stakes from every non-winner. Never take more than they have.
  let bonusPool = 0;
  let burnPool = 0;
  for (const p of players) {
    if (winnerSet.has(p.seat)) continue;
    let available = chips.get(p.seat);
    let tongitsBonus = 0;
    let burnPenalty = 0;

    if (reason === 'tongits') {
      tongitsBonus = Math.min(ante, available);
      available -= tongitsBonus;
      bonusPool += tongitsBonus;
    }
    if (burnedSet.has(p.seat)) {
      burnPenalty = Math.min(ante, available);
      available -= burnPenalty;
      burnPool += burnPenalty;
    }

    const total = tongitsBonus + burnPenalty;
    if (total > 0) {
      chips.set(p.seat, chips.get(p.seat) - total);
      charges[p.seat] = { tongitsBonus, burnPenalty, total };
    }
  }

  // 3. Distribute each side pool equally among winners (remainder -> earliest winner).
  const bonusShares = splitAmount(bonusPool, orderedWinners);
  const burnShares = splitAmount(burnPool, orderedWinners);
  for (const seat of orderedWinners) {
    const bonus = bonusShares.get(seat) || 0;
    const burn = burnShares.get(seat) || 0;
    chips.set(seat, chips.get(seat) + bonus + burn);
    received[seat].tongitsBonus = bonus;
    received[seat].burnPenalty = burn;
    received[seat].sideTotal = bonus + burn;
    received[seat].total = received[seat].pot + received[seat].sideTotal;
  }

  // Safety: chips must never be negative.
  for (const p of players) {
    if (chips.get(p.seat) < 0) throw new Error(`Negative chip balance for seat ${p.seat}`);
    if (!bySeat.has(p.seat)) throw new Error(`Unknown seat ${p.seat}`);
  }

  return {
    reason,
    ante,
    winners: orderedWinners,
    burned: [...burnedSet],
    chips: Object.fromEntries(chips),
    charges,
    received,
    pools: { pot, tongitsBonus: bonusPool, burnPenalty: burnPool },
  };
}

module.exports = {
  cardValue,
  handValue,
  unmatchedValue,
  splitAmount,
  resolveStockWinners,
  resolveDrawWinners,
  computeSettlement,
};
