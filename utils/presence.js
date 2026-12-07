function isPresenceOnline(presence, now = Date.now()) {
  if (!presence || presence.state === 'offline') return false;

  const lastActive =
    presence.lastActiveAt?.toDate?.() || presence.lastActiveAt;
  const lastActiveTime = new Date(lastActive).getTime();

  return Number.isFinite(lastActiveTime) && now - lastActiveTime < 120000;
}

module.exports = { isPresenceOnline };
