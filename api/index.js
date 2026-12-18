'use strict';

const { createTongitsServer } = require('../src/server');

let instance;

function getInstance() {
  if (!instance) {
    instance = createTongitsServer();
  }
  return instance;
}

module.exports = (req, res) => {
  const server = getInstance().server;
  server.emit('request', req, res);
};
