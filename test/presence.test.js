const test = require('node:test');
const assert = require('node:assert/strict');
const { isPresenceOnline } = require('../utils/presence');

const now = Date.now();

test('reports an explicitly offline user as offline even after a recent heartbeat', () => {
  assert.equal(
    isPresenceOnline(
      { state: 'offline', lastActiveAt: new Date(now - 1000) },
      now,
    ),
    false,
  );
});

test('keeps an active user online only while the heartbeat is recent', () => {
  assert.equal(
    isPresenceOnline(
      { state: 'online', lastActiveAt: new Date(now - 1000) },
      now,
    ),
    true,
  );
  assert.equal(
    isPresenceOnline(
      { state: 'online', lastActiveAt: new Date(now - 120000) },
      now,
    ),
    false,
  );
});
