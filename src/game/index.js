'use strict';

/** Public surface of the pure game logic module (deck, melds, scoring, engine, bot AI). */
module.exports = {
  cards: require('./cards'),
  melds: require('./melds'),
  scoring: require('./scoring'),
  engine: require('./engine'),
  bot: require('./bot'),
};
