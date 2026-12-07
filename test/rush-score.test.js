const test = require('node:test');
const assert = require('node:assert/strict');
const { applyTimeoutPenalty } = require('../utils/rush-score');

test('subtracts half a point when a turn expires', () => {
  assert.equal(applyTimeoutPenalty(3), 2.5);
  assert.equal(applyTimeoutPenalty(0.5), 0);
});

test('timeout penalties never make the score negative', () => {
  assert.equal(applyTimeoutPenalty(0), 0);
});
