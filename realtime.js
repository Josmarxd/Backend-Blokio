const { WebSocketServer } = require('ws');
const { auth, db } = require('./config/firestore');
const { isPresenceOnline } = require('./utils/presence');

/// Conexiones autenticadas por UID. Cada UID puede tener varios dispositivos.
const socketsByUid = new Map();
/// roomId -> [uid1, uid2] (cache para el relay de arrastre).
const roomPlayers = new Map();
let roomSerializer = null;

function setRoomSerializer(serializer) {
  roomSerializer = serializer;
}

function send(ws, payload) {
  if (ws.readyState !== ws.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch (_) {
    // El socket se limpia en el evento 'close'.
  }
}

async function broadcastPresence(uid, presence) {
  const friendsSnapshot = await db
    .collection('users')
    .doc(uid)
    .collection('friends')
    .get();
  const payload = {
    type: 'friend_presence',
    uid,
    presence: isPresenceOnline(presence) ? presence.state || 'online' : 'offline',
    customActivity: isPresenceOnline(presence)
      ? presence.activity || 'En línea'
      : null,
    lastSeen: presence.lastActiveAt?.toDate?.()
      ? presence.lastActiveAt.toDate().toISOString()
      : presence.lastActiveAt
        ? new Date(presence.lastActiveAt).toISOString()
        : new Date().toISOString(),
  };

  for (const friendDoc of friendsSnapshot.docs) {
    const targets = socketsByUid.get(friendDoc.id);
    if (!targets) continue;
    for (const ws of targets) send(ws, payload);
  }
}

function broadcastGift(uid, gift) {
  const targets = socketsByUid.get(uid);
  if (!targets) return;
  for (const ws of targets) {
    send(ws, { type: 'friend_gift', ...gift });
  }
}

async function markOfflineAfterDisconnect(uid) {
  if (socketsByUid.has(uid)) return;
  const userRef = db.collection('users').doc(uid);
  const snapshot = await userRef.get();
  if (!snapshot.exists || snapshot.data().presence?.state === 'offline') return;

  const lastActiveAt = new Date();
  await userRef.set(
    {
      presence: {
        state: 'offline',
        activity: 'Desconectado',
        lastActiveAt,
      },
      updatedAt: lastActiveAt,
    },
    { merge: true },
  );
  if (!socketsByUid.has(uid)) {
    await broadcastPresence(uid, {
      state: 'offline',
      activity: 'Desconectado',
      lastActiveAt,
    });
  }
}

async function playersOf(roomId) {
  const cached = roomPlayers.get(roomId);
  if (cached) return cached;
  try {
    const snap = await db.collection('rush_rooms').doc(roomId).get();
    if (!snap.exists) return null;
    const uids = Object.keys(snap.data().players || {});
    roomPlayers.set(roomId, uids);
    return uids;
  } catch (_) {
    return null;
  }
}

async function relayDrag(uid, msg, lastDragAt) {
  if (!msg.roomId || typeof msg.roomId !== 'string') return;

  // Máx. ~60 mensajes/s por socket.
  const now = Date.now();
  if (now - lastDragAt.value < 16 && msg.clear !== true) return;
  lastDragAt.value = now;

  const uids = await playersOf(msg.roomId);
  if (!uids || !uids.includes(uid)) return;
  const other = uids.find((u) => u !== uid);
  if (!other) return;

  const targets = socketsByUid.get(other);
  if (!targets) return;

  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const payload = JSON.stringify({
    type: 'drag',
    uid,
    clear: msg.clear === true,
    slot: num(msg.slot),
    row: num(msg.row),
    col: num(msg.col),
    x: num(msg.x),
    y: num(msg.y),
  });
  for (const ws of targets) {
    if (ws.readyState !== ws.OPEN) continue;
    try {
      ws.send(payload);
    } catch (_) {}
  }
}

function attachRealtime(server) {
  // Node cierra las conexiones HTTP inactivas a los 5 s por defecto. Con el
  // WebSocket activo la app ya no consulta cada 250 ms, así que la conexión
  // queda callada, el servidor la cierra y el siguiente /move falla con
  // "Connection closed before full header was received".
  // headersTimeout debe ser mayor que keepAliveTimeout.
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  const wss = new WebSocketServer({
    server,
    path: '/ws',
    perMessageDeflate: false, // menos latencia en mensajes pequeños
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
  heartbeat.unref();
  wss.on('close', () => clearInterval(heartbeat));

  wss.on('connection', async (ws, request) => {
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    let token = '';
    try {
      const url = new URL(request.url, 'http://localhost');
      token = url.searchParams.get('token') || '';
    } catch (_) {}

    let uid = null;
    try {
      const decoded = await auth.verifyIdToken(token);
      uid = decoded.uid;
    } catch (_) {
      send(ws, { type: 'error', message: 'Token inválido.' });
      ws.close(4001, 'UNAUTHENTICATED');
      return;
    }
    if (ws.readyState !== ws.OPEN) return;

    let set = socketsByUid.get(uid);
    if (!set) {
      set = new Set();
      socketsByUid.set(uid, set);
    }
    set.add(ws);
    send(ws, { type: 'ready', uid });
    console.log(`[WS] conectado uid=${uid}`);

    const lastDragAt = { value: 0 };

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch (_) {
        return;
      }
      if (msg && msg.type === 'drag') {
        relayDrag(uid, msg, lastDragAt).catch(() => {});
      }
    });

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      set.delete(ws);
      if (set.size === 0) {
        socketsByUid.delete(uid);
        markOfflineAfterDisconnect(uid).catch((error) => {
          console.error(`No se pudo marcar offline uid=${uid}:`, error);
        });
      }
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });

  return wss;
}

/// Envía el estado completo de una sala a TODOS sus jugadores conectados.
function broadcastRoom(room) {
  if (!roomSerializer) return;
  const uids = Object.keys(room.players || {});
  roomPlayers.set(room.roomId, uids);
  if (room.status === 'finished') {
    // Libera memoria un poco después de terminar.
    setTimeout(() => roomPlayers.delete(room.roomId), 60000);
  }
  const now = new Date();
  for (const uid of uids) {
    const targets = socketsByUid.get(uid);
    if (!targets || targets.size === 0) continue;
    const state = roomSerializer(room, uid, now);
    const payload = JSON.stringify({ type: 'room_state', state });
    for (const ws of targets) {
      if (ws.readyState !== ws.OPEN) continue;
      try {
        ws.send(payload);
      } catch (_) {}
    }
  }
}

module.exports = {
  attachRealtime,
  setRoomSerializer,
  broadcastRoom,
  broadcastPresence,
  broadcastGift,
};