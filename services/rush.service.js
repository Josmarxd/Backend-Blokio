const { db } = require('../config/firestore');
const crypto = require('crypto');
const ApiError = require('../utils/api-error');
const { setRoomSerializer, broadcastRoom } = require('../realtime');
const pushNotificationService = require('./push-notification.service');
const {
  applyTimeoutPenalty,
  TIMEOUT_SCORE_PENALTY,
} = require('../utils/rush-score');

const rushRooms = db.collection('rush_rooms');
const rushQueue = db.collection('rush_matchmaking');
const rushInvites = db.collection('rush_invitations');
const users = db.collection('users');

const BOARD_SIZE = 8;
const TURN_MS = 7000;
// Margen de red: el cliente ve 0 s a los 7 s exactos, pero el servidor tolera
// 500 ms extra para no descartar una jugada enviada justo al final del turno.
const TURN_GRACE_MS = 500;
const GAME_MS = 120000;
const QUEUE_TTL_MS = 120000;
const INVITE_TTL_MS = 30000;
const ABANDON_MS = 120000;
// Presentación sincronizada: desde que AMBOS jugadores confirman hasta que
// arranca el reloj. Equivale a la cuenta 3-2-1 de la pantalla (3 s) + margen.
// Las pantallas calculan la cuenta contra `startsAt`, así que la intro termina
// EXACTAMENTE cuando empieza el turno y el primer jugador tiene sus 7 s.
const INTRO_MS = 3500;
// Aviso previo de la bomba automática: cuenta 3-2-1 con la zona marcada.
const BOMB_WARN_MS = 3000;

// Debe coincidir con el orden de BlockShape.all en Flutter (lib/core/models/block_shape.dart).
const SHAPES = [
  [[0, 0]],
  [[0, 0], [0, 1]],
  [[0, 0], [1, 0]],
  [[0, 0], [0, 1], [0, 2]],
  [[0, 0], [1, 0], [2, 0]],
  [[0, 0], [1, 0], [1, 1]],
  [[0, 0], [0, 1], [1, 0], [1, 1]],
  [[0, 0], [1, 0], [2, 0], [2, 1]],
  [[0, 1], [1, 1], [2, 0], [2, 1]],
  [[0, 0], [0, 1], [0, 2], [1, 1]],
  [[0, 0], [0, 1], [1, 1], [1, 2]],
  [[0, 0], [0, 1], [0, 2], [0, 3]],
  [[0, 0], [1, 0], [2, 0], [3, 0]],
  [[0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [1, 2], [2, 0], [2, 1], [2, 2]],
];

function emptyBoard() {
  return Array.from({ length: BOARD_SIZE }, () => Array(BOARD_SIZE).fill(0));
}

function randomPieceId() {
  return Math.floor(Math.random() * SHAPES.length);
}

function newHand() {
  return [randomPieceId(), randomPieceId(), randomPieceId()];
}

/** PRNG determinista (mulberry32): misma semilla → misma secuencia. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Mano número `index` de la sala. AMBOS jugadores reciben exactamente la misma
 * secuencia de manos (la 1ª de cada uno es igual, la 2ª también, etc.), así
 * nadie tiene "mejor suerte" con las piezas: solo cuenta lo que juega.
 */
function handAt(seed, index) {
  const rng = mulberry32((seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0);
  return [0, 1, 2].map(() => Math.floor(rng() * SHAPES.length));
}

/** Borra el área 3x3 alrededor de (row, col) y devuelve las celdas rotas. */
function clearArea(board, centerRow, centerCol) {
  const cleared = [];
  for (
    let r = Math.max(0, centerRow - 1);
    r <= Math.min(BOARD_SIZE - 1, centerRow + 1);
    r++
  ) {
    for (
      let c = Math.max(0, centerCol - 1);
      c <= Math.min(BOARD_SIZE - 1, centerCol + 1);
      c++
    ) {
      if (board[r][c] !== 0) cleared.push({ r, c, v: board[r][c] });
      board[r][c] = 0;
    }
  }
  return cleared;
}

/**
 * Elige el centro 3x3 de la bomba. Prefiere zonas donde, tras explotar, al
 * jugador atascado le quepa al menos una pieza; entre ellas elige al azar una
 * de las 4 más cargadas. Si ninguna libera espacio, usa las más cargadas.
 */
function pickRescueCenter(board, player) {
  const candidates = [];
  for (let r = 1; r <= BOARD_SIZE - 2; r++) {
    for (let c = 1; c <= BOARD_SIZE - 2; c++) {
      let filled = 0;
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          if (board[r + dr][c + dc] !== 0) filled++;
        }
      }
      let unlocks = false;
      if (player) {
        const copy = board.map((row) => row.slice());
        clearArea(copy, r, c);
        unlocks = hasAnyPlacement(copy, player);
      }
      candidates.push({ r, c, filled, unlocks, tie: Math.random() });
    }
  }
  const useful = candidates.filter((x) => x.unlocks);
  const pool = useful.length > 0 ? useful : candidates;
  pool.sort((a, b) => b.filled - a.filled || a.tie - b.tie);
  const top = pool.slice(0, 4);
  return top[Math.floor(Math.random() * top.length)];
}

/**
 * BOMBA AUTOMÁTICA con aviso. Si a quien empieza su turno no le cabe ninguna
 * pieza, se programa una bomba en una zona aleatoria: ambos jugadores ven la
 * zona marcada con una cuenta 3-2-1 y luego explota sola (ver fireBomb). El
 * jugador no pierde tiempo de turno durante el aviso.
 */
function maybeScheduleBomb(room, uid, now, attempt = 1) {
  const player = room.players[uid];
  if (!player || room.status !== 'active') return false;
  if (hasAnyPlacement(room.board, player)) return false;
  const center = pickRescueCenter(room.board, player);
  room.pendingBomb = {
    id: `${room.turnNumber}_${uid}_${now.getTime()}`,
    uid,
    kind: 'auto',
    row: center.r,
    col: center.c,
    attempt,
    warnAt: now,
    fireAt: new Date(now.getTime() + BOMB_WARN_MS),
  };
  const turnEnd = asDate(room.turnExpiresAt);
  if (turnEnd) {
    room.turnExpiresAt = new Date(turnEnd.getTime() + BOMB_WARN_MS);
  }
  room.boardVersion = (room.boardVersion || 1) + 1;
  return true;
}

/** Hace explotar la bomba programada (cuando venció su aviso). */
function fireBomb(room, now) {
  const pending = room.pendingBomb;
  if (!pending) return;
  const cleared = clearArea(room.board, pending.row, pending.col);
  room.lastBomb = {
    id: pending.id,
    uid: pending.uid,
    kind: 'auto',
    row: pending.row,
    col: pending.col,
    cleared,
    at: now,
  };
  room.pendingBomb = null;
  room.dragPreview = null;
  room.boardVersion = (room.boardVersion || 1) + 1;

  // Si sigue sin caberle nada, otro intento (máximo 3 por turno).
  const player = room.players[pending.uid];
  const attempt = pending.attempt || 1;
  if (
    room.currentTurnUid === pending.uid &&
    player &&
    !hasAnyPlacement(room.board, player) &&
    attempt < 3
  ) {
    maybeScheduleBomb(room, pending.uid, now, attempt + 1);
  }
}

/** Temporizador en el servidor para que explote justo al vencer el aviso. */
const bombTimers = new Map();
function scheduleBombTimer(roomId, pending) {
  if (!pending || bombTimers.has(pending.id)) return;
  const fireAt = asDate(pending.fireAt);
  if (!fireAt) return;
  const delay = Math.max(0, fireAt.getTime() - Date.now()) + 60;
  const timer = setTimeout(() => {
    bombTimers.delete(pending.id);
    // withRoom resuelve los temporizadores del servidor (incluida la bomba).
    withRoom(roomId, pending.uid, null).catch(() => {});
  }, delay);
  bombTimers.set(pending.id, timer);
}

function roomIdFor(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function asDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  if (typeof value.toDate === 'function') return value.toDate();
  return new Date(value);
}

function presentationIndex(value, maximum) {
  return Number.isInteger(value) && value >= 0 && value <= maximum
    ? value
    : 0;
}

function newPlayer({
  uid,
  username,
  avatarIndex,
  copas,
  rushPoints,
  themeIndex,
  blockSkinIndex,
  dialogueSkinIndex,
  backgroundIndex,
  languageCode,
}) {
  const now = new Date();
  const validCopas = Number.isInteger(copas)
    ? copas
    : Number.isInteger(rushPoints)
      ? rushPoints
      : 0;
  return {
    uid,
    username: username || 'Jugador',
    avatarIndex: Number.isInteger(avatarIndex) ? avatarIndex : 0,
    themeIndex: presentationIndex(themeIndex, 11),
    blockSkinIndex: presentationIndex(blockSkinIndex, 5),
    dialogueSkinIndex: presentationIndex(dialogueSkinIndex, 5),
    backgroundIndex: presentationIndex(backgroundIndex, 5),
    languageCode: ['en', 'es', 'pt', 'fr'].includes(languageCode)
      ? languageCode
      : 'es',
    copas: validCopas,
    score: 0,
    bombsRemaining: 2,
    linesCleared: 0,
    combo: 0,
    hand: newHand(),
    handIndex: 0,
    handUsed: [false, false, false],
    lastSeenAt: now,
    joinedAt: null,
    readyAt: null,
    left: false,
  };
}

function buildRoom({ player1, player2, isPrivate, roomId }) {
  const now = new Date();
  // La sala arranca en 'waiting': no empieza hasta que AMBOS jugadores se
  // hayan conectado. Así nadie tiene desventaja de tiempo si uno entra antes.
  const p1 = newPlayer(player1);
  const p2 = newPlayer(player2);
  // Misma secuencia de piezas para AMBOS jugadores (partida justa).
  // La semilla es NUEVA en cada partida: las piezas iniciales cambian siempre
  // (una partida A-T-B, la siguiente S-K-Y), pero dentro de la partida los dos
  // jugadores reciben exactamente la misma secuencia.
  const pieceSeed = crypto.randomBytes(4).readUInt32BE(0);
  p1.hand = handAt(pieceSeed, 0);
  p2.hand = handAt(pieceSeed, 0);
  console.log(
    `[RUSH] sala ${roomId} semilla=${pieceSeed} mano inicial=${p1.hand.join(',')}`,
  );
  return {
    roomId,
    pieceSeed,
    isPrivate: !!isPrivate,
    themeIndex: p1.themeIndex,
    backgroundIndex: p1.backgroundIndex,
    createdAt: now,
    startsAt: null,
    players: {
      [player1.uid]: p1,
      [player2.uid]: p2,
    },
    board: emptyBoard(),
    currentTurnUid: player1.uid,
    firstTurnUid: player1.uid,
    turnNumber: 1,
    turnStartedAt: null,
    turnExpiresAt: null,
    gameStartedAt: null,
    gameExpiresAt: null,
    status: 'waiting',
    boardVersion: 1,
    dragPreview: null,
    lastTurnChange: null,
    lastMessage: null,
    result: null,
    rankingAwarded: false,
    lastBomb: null,
    // Última jugada con las celdas EXACTAS que rompió (incluye la pieza recién
    // colocada). El cliente la usa para animar la explosión completa.
    lastMove: null,
    pendingBomb: null,
  };
}

/**
 * Cierra la sala aplicando la regla de empate de BLOKIO RUSH:
 * si nadie ha puntuado (0-0) el resultado es EMPATE, aunque el rival
 * se haya ido o se haya desconectado. Nadie puede ganar sin puntos.
 */
function finishRoom(room, { winnerUid = null, reason, now }) {
  const scores = Object.values(room.players).map(
    (player) => (player && player.score) || 0,
  );
  const nobodyScored = scores.every((score) => score === 0);
  const isTie = nobodyScored || !winnerUid;

  room.status = 'finished';
  room.pendingBomb = null;
  room.finishedAt = now;
  room.result = {
    winnerUid: isTie ? null : winnerUid,
    isTie,
    reason,
    finishedAt: now,
  };
  return room.result;
}

/// Arranca la sala solo después de que ambos jugadores confirmaron que están.
function activateRoomIfReady(room, now) {
  if (room.status !== 'waiting') return false;
  const allReady = Object.keys(room.players).every((id) =>
    !!asDate(room.players[id].readyAt),
  );
  if (!allReady) return false;
  const startsAt = new Date(now.getTime() + INTRO_MS);
  room.status = 'active';
  room.startsAt = startsAt;
  room.turnStartedAt = startsAt;
  room.turnExpiresAt = new Date(startsAt.getTime() + TURN_MS);
  room.gameStartedAt = startsAt;
  room.gameExpiresAt = new Date(startsAt.getTime() + GAME_MS);
  // Sube la versión: los clientes aceptan este estado como el más reciente.
  room.boardVersion = (room.boardVersion || 1) + 1;
  return true;
}

function opponentUidOf(room, uid) {
  return Object.keys(room.players).find((key) => key !== uid) || null;
}

function scoringFor(lines) {
  // Cada línea rota vale 1 punto; solo se suman 2+ puntos si se rompen
  // 2 o más líneas juntas en la misma jugada.
  return lines;
}

/**
 * Elimina las filas/columnas completas y devuelve cuántas líneas fueron y las
 * celdas exactas rotas (con su valor shapeId+1). Se usan objetos {r,c,v} y no
 * arrays anidados porque Firestore no admite arrays dentro de arrays.
 */
function clearFullLines(board) {
  const fullRows = [];
  const fullCols = [];
  for (let r = 0; r < BOARD_SIZE; r++) {
    if (board[r].every((cell) => cell !== 0)) fullRows.push(r);
  }
  for (let c = 0; c < BOARD_SIZE; c++) {
    let full = true;
    for (let r = 0; r < BOARD_SIZE; r++) {
      if (board[r][c] === 0) {
        full = false;
        break;
      }
    }
    if (full) fullCols.push(c);
  }

  const seen = new Set();
  const cells = [];
  const take = (r, c) => {
    const key = r * BOARD_SIZE + c;
    if (seen.has(key)) return;
    seen.add(key);
    cells.push({ r, c, v: board[r][c] });
  };
  for (const r of fullRows) {
    for (let c = 0; c < BOARD_SIZE; c++) take(r, c);
  }
  for (const c of fullCols) {
    for (let r = 0; r < BOARD_SIZE; r++) take(r, c);
  }
  for (const { r, c } of cells) board[r][c] = 0;

  return { count: fullRows.length + fullCols.length, cells };
}

function canPlace(board, shapeId, row, col) {
  const cells = SHAPES[shapeId];
  if (!cells) return false;
  for (const [dr, dc] of cells) {
    const r = row + dr;
    const c = col + dc;
    if (r < 0 || r >= BOARD_SIZE || c < 0 || c >= BOARD_SIZE) return false;
    if (board[r][c] !== 0) return false;
  }
  return true;
}

function advanceTurn(room, now, reason = 'move') {
  const nextUid = opponentUidOf(room, room.currentTurnUid);
  if (!nextUid) return;
  const endedUid = room.currentTurnUid;
  const timedOutPlayer = room.players[endedUid];
  if (reason === 'timeout' && timedOutPlayer) {
    timedOutPlayer.score = applyTimeoutPenalty(timedOutPlayer.score);
  }
  // IMPORTANTE: el cambio de turno también sube la versión. Antes un cambio
  // por tiempo agotado no la subía y una respuesta vieja (de antes del
  // cambio) podía devolver el "es tu turno" al cliente → errores NOT_YOUR_TURN.
  room.boardVersion = (room.boardVersion || 1) + 1;
  room.dragPreview = null;
  room.currentTurnUid = nextUid;
  room.turnNumber = (room.turnNumber || 1) + 1;
  room.lastTurnChange = {
    turnNumber: room.turnNumber,
    uid: endedUid,
    nextUid,
    reason,
    penalty: reason === 'timeout' ? TIMEOUT_SCORE_PENALTY : 0,
    at: now,
  };
  room.turnStartedAt = now;
  room.turnExpiresAt = new Date(now.getTime() + TURN_MS);

  // Si al siguiente jugador no le cabe ninguna pieza, la bomba se activa SOLA
  // pero ANUNCIADA: zona marcada + cuenta 3-2-1 antes de explotar.
  maybeScheduleBomb(room, nextUid, now);
}

function dealHandIfNeeded(room, player) {
  if (player.handUsed.every(Boolean)) {
    player.handIndex = (player.handIndex || 0) + 1;
    player.hand = Number.isInteger(room.pieceSeed)
      ? handAt(room.pieceSeed, player.handIndex)
      : newHand(); // salas antiguas sin semilla
    player.handUsed = [false, false, false];
  }
}

/** true si al jugador le cabe al menos una de sus piezas en el tablero. */
function hasAnyPlacement(board, player) {
  return player.hand.some((shapeId, slot) => {
    if (player.handUsed[slot]) return false;
    for (let r = 0; r < BOARD_SIZE; r++) {
      for (let c = 0; c < BOARD_SIZE; c++) {
        if (canPlace(board, shapeId, r, c)) return true;
      }
    }
    return false;
  });
}

function serializePlayer(board, player, uid) {
  const pieces = [];
  player.hand.forEach((shapeId, slot) => {
    if (!player.handUsed[slot]) pieces.push({ slot, shapeId });
  });
  return {
    uid,
    username: player.username,
    avatarIndex: player.avatarIndex,
    blockSkinIndex: player.blockSkinIndex || 0,
    dialogueSkinIndex: player.dialogueSkinIndex || 0,
    backgroundIndex: player.backgroundIndex || 0,
    languageCode: player.languageCode || 'es',
    copas: player.copas || 0,
    score: player.score,
    bombsRemaining: player.bombsRemaining,
    linesCleared: player.linesCleared,
    combo: player.combo,
    pieces,
    // Si se queda sin hueco, siempre puede detonar una bomba para seguir.
    canBomb: player.bombsRemaining > 0 || !hasAnyPlacement(board, player),
  };
}

function serializeResult(room, uid) {
  if (!room.result) return null;
  const opponentUid = opponentUidOf(room, uid) || '';
  const me = room.players[uid];
  const opponent = room.players[opponentUid];
  if (!me || !opponent) return null;
  const isWin = room.result.winnerUid === uid;
  const isTie = !!room.result.isTie;
  const countsForRanking = !room.isPrivate;
  const earned = !countsForRanking || isTie ? 0 : isWin ? 2 : -1;
  return {
    ...room.result,
    myScore: me.score,
    opponentScore: opponent.score,
    myUid: uid,
    opponentUid,
    opponentName: opponent.username,
    opponentAvatarIndex: opponent.avatarIndex,
    isWin,
    isTie,
    rankingPoints: earned,
    copasEarned: earned,
  };
}

function buildClientState(room, uid, now) {
  const opponentUid = opponentUidOf(room, uid) || '';
  const gameEndsAt = asDate(room.gameExpiresAt);
  const turnEndsAt = asDate(room.turnExpiresAt);
  const startsAt = asDate(room.startsAt);
  const isWaiting = room.status === 'waiting';
  // Durante la presentación "VS" el reloj aún no corre: mostramos el tiempo
  // completo en vez de descontar el margen de introducción.
  const clockNow =
    startsAt && now.getTime() < startsAt.getTime() ? startsAt : now;
  const totalSeconds = isWaiting
    ? Math.ceil(GAME_MS / 1000)
    : gameEndsAt
      ? Math.max(
          0,
          Math.min(
            Math.ceil(GAME_MS / 1000),
            Math.ceil((gameEndsAt.getTime() - clockNow.getTime()) / 1000),
          ),
        )
      : Math.ceil(GAME_MS / 1000);
  const turnSeconds = isWaiting
    ? Math.ceil(TURN_MS / 1000)
    : turnEndsAt
      ? Math.max(
          0,
          Math.min(
            Math.ceil(TURN_MS / 1000),
            Math.ceil((turnEndsAt.getTime() - clockNow.getTime()) / 1000),
          ),
        )
      : Math.ceil(TURN_MS / 1000);
  return {
    roomId: room.roomId,
    isPrivate: !!room.isPrivate,
    status: room.status,
    board: room.board,
    themeIndex: room.themeIndex || 0,
    backgroundIndex: room.backgroundIndex || 0,
    serverTime: now.toISOString(),
    startsAt: startsAt ? startsAt.toISOString() : now.toISOString(),
    gameEndsAt: (gameEndsAt || now).toISOString(),
    turnEndsAt: (turnEndsAt || now).toISOString(),
    totalSecondsLeft: totalSeconds,
    turnSecondsLeft: turnSeconds,
    secondsUntilStart: startsAt
      ? Math.max(0, Math.ceil((startsAt.getTime() - now.getTime()) / 1000))
      : 0,
    currentTurnUid: room.currentTurnUid,
    firstTurnUid: room.firstTurnUid,
    turnNumber: room.turnNumber,
    lastTurnChange: room.lastTurnChange || null,
    boardVersion: room.boardVersion || 1,
    dragPreview: room.dragPreview || null,
    isMyTurn: room.status === 'active' && room.currentTurnUid === uid,
    myUid: uid,
    me: serializePlayer(room.board, room.players[uid], uid),
    opponent: serializePlayer(room.board, room.players[opponentUid], opponentUid),
    lastMessage: room.lastMessage || null,
    lastBomb: room.lastBomb || null,
    lastMove: room.lastMove || null,
    pendingBomb: room.pendingBomb
      ? {
          id: room.pendingBomb.id,
          uid: room.pendingBomb.uid,
          kind: room.pendingBomb.kind || 'auto',
          row: room.pendingBomb.row,
          col: room.pendingBomb.col,
          warnAt: asDate(room.pendingBomb.warnAt).toISOString(),
          fireAt: asDate(room.pendingBomb.fireAt).toISOString(),
        }
      : null,
    result: room.status === 'finished' ? serializeResult(room, uid) : null,
  };
}

// El módulo realtime serializa con ESTA MISMA función para que el push por
// WebSocket devuelva exactamente el mismo estado que el endpoint HTTP.
setRoomSerializer(buildClientState);

/**
 * Ejecuta una transacción sobre la sala, resolviendo antes los temporizadores
 * del servidor (tiempo de turno agotado y fin de partida).
 */
async function withRoom(roomId, uid, mutate) {
  let finalState = null;
  let shouldBroadcast = false;
  let roomSnapshot = null;

  await db.runTransaction(async (transaction) => {
    // Si la transacción se reintenta, se parte de cero.
    shouldBroadcast = false;

    const ref = rushRooms.doc(roomId);
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) {
      throw new ApiError(404, 'ROOM_NOT_FOUND', 'Sala no encontrada.');
    }

    const room = snapshot.data();
    roomSnapshot = room;
    const now = new Date();
    let dirty = false;

    if (!room.players[uid]) {
      throw new ApiError(403, 'NOT_IN_ROOM', 'No participas en esta partida.');
    }

    // Presencia para detectar desconexiones (se actualiza cada 5 s máximo).
    const me = room.players[uid];
    const lastSeen = asDate(me.lastSeenAt);
    if (!lastSeen || now.getTime() - lastSeen.getTime() > 5000) {
      me.lastSeenAt = now;
      dirty = true;
    }

    // Sala en espera: no empieza hasta que AMBOS jugadores se hayan conectado.
    // Así evitamos que uno empiece con desventaja si el otro entra tarde.
    if (room.status === 'waiting') {
      if (!me.joinedAt) {
        me.joinedAt = now;
        dirty = true;
      }
      if (activateRoomIfReady(room, now)) dirty = true;
    }

    if (room.status === 'active') {
      // Bomba automática: explota cuando vence su aviso (3 s).
      if (room.pendingBomb && now >= asDate(room.pendingBomb.fireAt)) {
        fireBomb(room, now);
        dirty = true;
      }

      const gameEndsAt = asDate(room.gameExpiresAt);
      const turnEndsAt = asDate(room.turnExpiresAt);

      // Abandono: si el rival lleva mucho sin conectarse, se le da la partida.
      const opponentUid = opponentUidOf(room, uid);
      const opponent = opponentUid ? room.players[opponentUid] : null;
      const opponentSeen = opponent ? asDate(opponent.lastSeenAt) : null;
      const startedAgo = now.getTime() - asDate(room.gameStartedAt).getTime();
      const abandoned =
        opponent &&
        !opponent.left &&
        opponentSeen &&
        now.getTime() - opponentSeen.getTime() > ABANDON_MS &&
        startedAgo > 10000;

      if (opponent && (opponent.left || abandoned)) {
        finishRoom(room, {
          winnerUid: uid,
          reason: opponent.left ? 'opponent_left' : 'opponent_disconnected',
          now,
        });
        dirty = true;
      } else if (now >= gameEndsAt) {
        const a = room.players[uid];
        const b = opponentUid ? room.players[opponentUid] : null;
        const scoreA = a ? a.score : 0;
        const scoreB = b ? b.score : 0;
        finishRoom(room, {
          winnerUid:
            scoreA === scoreB ? null : scoreA > scoreB ? uid : opponentUid,
          reason: 'time_up',
          now,
        });
        dirty = true;
      } else if (
        !turnEndsAt ||
        now.getTime() >= turnEndsAt.getTime() + TURN_GRACE_MS
      ) {
        // Tolera la latencia de red al enviar una jugada al final del turno.
        advanceTurn(room, now, 'timeout');
        dirty = true;
      }
    }

    if (mutate && room.status !== 'finished') {
      const changed = mutate(room, now);
      if (changed !== false) dirty = true;
    }

    // ── Ranking competitivo (solo partidas mundiales y una única vez) ──
    // Firestore exige leer todo antes de escribir, así que resolvemos las
    // lecturas de usuarios ANTES de guardar la sala.
    const pendingUsers = [];
    const shouldAward =
      room.status === 'finished' && !room.rankingAwarded && !room.isPrivate;
    if (shouldAward) {
      for (const playerUid of Object.keys(room.players)) {
        const userRef = users.doc(playerUid);
        pendingUsers.push({ userRef, doc: await transaction.get(userRef) });
      }
      room.rankingAwarded = true;
      dirty = true;
    }

    if (dirty) {
      transaction.set(ref, room);
      shouldBroadcast = true;
    }

    if (pendingUsers.length > 0) {
      const isTie = !!room.result?.isTie;
      const winnerUid = room.result?.winnerUid || null;
      for (const { userRef, doc } of pendingUsers) {
        const isWinner = winnerUid && winnerUid === userRef.id;
        const isLoser = !isTie && !isWinner;
        // Sistema de copas: +2 por victoria, -1 por derrota, 0 por empate
        const points = isWinner ? 2 : isLoser ? -1 : 0;
        const current = doc.exists ? doc.data() : {};
        const comp = current.competitive || {
          rushPoints: 0,
          wins: 0,
          losses: 0,
          ties: 0,
          games: 0,
        };
        // Las copas no bajan de 0
        comp.rushPoints = Math.max(0, (comp.rushPoints || 0) + points);
        comp.games = (comp.games || 0) + 1;
        if (isTie) comp.ties = (comp.ties || 0) + 1;
        else if (isWinner) comp.wins = (comp.wins || 0) + 1;
        else comp.losses = (comp.losses || 0) + 1;
        transaction.set(userRef, { competitive: comp }, { merge: true });
      }
    }

    finalState = buildClientState(room, uid, now);
  });

  if (roomSnapshot && roomSnapshot.pendingBomb) {
    scheduleBombTimer(roomId, roomSnapshot.pendingBomb);
  }
  if (shouldBroadcast) broadcastRoom(roomSnapshot);
  return finalState;
}

// ── MATCHMAKING MUNDIAL ──
async function joinMatchmaking({
  uid,
  username,
  avatarIndex,
  copas,
  themeIndex,
  blockSkinIndex,
  dialogueSkinIndex,
  backgroundIndex,
  languageCode,
}) {
  let payload = null;
  let createdRoom = null;

  await db.runTransaction(async (transaction) => {
    // Si la transacción se reintenta, se parte de cero.
    payload = null;
    createdRoom = null;

    const mineRef = rushQueue.doc(uid);
    const now = new Date();
    const parsedCopas = Number.isInteger(copas) ? copas : 0;

    // ── 1. LECTURAS ─────────────────────────────────────────────────────
    // Firestore exige que TODAS las lecturas ocurran antes de la primera
    // escritura.
    const mineDoc = await transaction.get(mineRef);
    const queueSnapshot = await transaction.get(
      rushQueue.orderBy('queuedAt', 'asc').limit(25),
    );

    let myQueueData = null;
    let matchedRoom = null;
    if (mineDoc.exists) {
      myQueueData = mineDoc.data();
      if (myQueueData.matched === true && myQueueData.roomId) {
        const roomSnap = await transaction.get(
          rushRooms.doc(myQueueData.roomId),
        );
        matchedRoom = roomSnap.exists ? roomSnap.data() : null;
      }
    }

    // ── 2. Si otro jugador ya me emparejó y la sala sigue viva, entro ───
    if (
      myQueueData &&
      myQueueData.matched === true &&
      myQueueData.roomId &&
      matchedRoom &&
      (matchedRoom.status === 'active' || matchedRoom.status === 'waiting') &&
      matchedRoom.players &&
      matchedRoom.players[uid]
    ) {
      transaction.delete(mineRef);
      payload = {
        matched: true,
        roomId: myQueueData.roomId,
        isFirstTurn: matchedRoom.firstTurnUid === uid,
        opponent: myQueueData.opponent,
        state: buildClientState(matchedRoom, uid, now),
      };
      return;
    }

    // ── 3. Limpieza de la cola (docs caducados o ya consumidos) ─────────
    const stale = queueSnapshot.docs.filter((doc) => {
      const data = doc.data();
      const queuedAt = asDate(data.queuedAt);
      const matchedAt = asDate(data.matchedAt);
      if (data.matched === true) {
        return !matchedAt || now.getTime() - matchedAt.getTime() > 30000;
      }
      return !queuedAt || now.getTime() - queuedAt.getTime() > QUEUE_TTL_MS;
    });

    const candidates = queueSnapshot.docs.filter((doc) => {
      if (doc.id === uid) return false;
      const data = doc.data();
      if (data.matched === true) return false;
      const queuedAt = asDate(data.queuedAt);
      return queuedAt && now.getTime() - queuedAt.getTime() <= QUEUE_TTL_MS;
    });

    for (const doc of stale) {
      transaction.delete(doc.ref);
    }

    // ── 4. Rival encontrado: creo la sala y aviso a ambos ───────────────
    if (candidates.length > 0) {
      const opponentDoc = candidates[0];
      const opponent = opponentDoc.data();
      const opponentUid = opponent.uid || opponentDoc.id;

      const roomId = roomIdFor('rush');
      const room = buildRoom({
        roomId,
        isPrivate: false,
        player1: newPlayer(opponent),
        player2: newPlayer({
          uid,
          username,
          avatarIndex,
          copas: parsedCopas,
          themeIndex,
          blockSkinIndex,
          dialogueSkinIndex,
          backgroundIndex,
          languageCode,
        }),
      });
      transaction.set(rushRooms.doc(roomId), room);
      createdRoom = room;

      // Aviso al rival que ya estaba esperando. Conservo `queuedAt` para que
      // la limpieza pueda encontrar el documento y borrarlo si no lo consume.
      transaction.set(opponentDoc.ref, {
        uid: opponentUid,
        username: opponent.username || 'Jugador',
        avatarIndex: Number.isInteger(opponent.avatarIndex)
          ? opponent.avatarIndex
          : 0,
        themeIndex: opponent.themeIndex || 0,
        blockSkinIndex: opponent.blockSkinIndex || 0,
        dialogueSkinIndex: opponent.dialogueSkinIndex || 0,
        backgroundIndex: opponent.backgroundIndex || 0,
        languageCode: opponent.languageCode || 'es',
        copas: opponent.copas || 0,
        queuedAt: asDate(opponent.queuedAt) || now,
        matched: true,
        roomId,
        isFirstTurn: room.firstTurnUid === opponentUid,
        opponent: {
          uid,
          username: username || 'Jugador',
          avatarIndex: Number.isInteger(avatarIndex) ? avatarIndex : 0,
          themeIndex: presentationIndex(themeIndex, 11),
          blockSkinIndex: presentationIndex(blockSkinIndex, 5),
          dialogueSkinIndex: presentationIndex(dialogueSkinIndex, 5),
          backgroundIndex: presentationIndex(backgroundIndex, 5),
          languageCode: ['en', 'es', 'pt', 'fr'].includes(languageCode)
            ? languageCode
            : 'es',
          copas: parsedCopas,
        },
        matchedAt: now,
      });

      // Borrar mi doc de la cola
      transaction.delete(mineRef);

      payload = {
        matched: true,
        roomId,
        isFirstTurn: room.firstTurnUid === uid,
        opponent: {
          uid: opponentUid,
          username: opponent.username || 'Jugador',
          avatarIndex: Number.isInteger(opponent.avatarIndex)
            ? opponent.avatarIndex
            : 0,
          themeIndex: opponent.themeIndex || 0,
          blockSkinIndex: opponent.blockSkinIndex || 0,
          dialogueSkinIndex: opponent.dialogueSkinIndex || 0,
          backgroundIndex: opponent.backgroundIndex || 0,
          languageCode: opponent.languageCode || 'es',
          copas: opponent.copas || 0,
        },
        state: buildClientState(room, uid, now),
      };
      return;
    }

    // ── 5. Nadie disponible: espero en la cola ──────────────────────────
    transaction.set(mineRef, {
      uid,
      username: username || 'Jugador',
      avatarIndex: Number.isInteger(avatarIndex) ? avatarIndex : 0,
      themeIndex: presentationIndex(themeIndex, 11),
      blockSkinIndex: presentationIndex(blockSkinIndex, 5),
      dialogueSkinIndex: presentationIndex(dialogueSkinIndex, 5),
      backgroundIndex: presentationIndex(backgroundIndex, 5),
      languageCode: ['en', 'es', 'pt', 'fr'].includes(languageCode)
        ? languageCode
        : 'es',
      copas: parsedCopas,
      queuedAt: now,
      matched: false,
    });
    payload = { matched: false, inQueue: true };
  });

  if (createdRoom) broadcastRoom(createdRoom);
  return payload;
}

async function cancelMatchmaking(uid) {
  await rushQueue.doc(uid).delete();
  return { success: true };
}

// ── PARTIDAS PRIVADAS CON AMIGOS ──
async function sendFriendInvite({
  fromUid,
  fromUsername,
  fromAvatarIndex,
  fromThemeIndex,
  fromBlockSkinIndex,
  fromDialogueSkinIndex,
  fromBackgroundIndex,
  fromLanguageCode,
  toUid,
}) {
  if (!toUid) {
    throw new ApiError(400, 'INVALID_TARGET', 'Debes indicar a qué amigo invitas.');
  }
  if (toUid === fromUid) {
    throw new ApiError(400, 'INVALID_TARGET', 'No puedes invitarte a ti mismo.');
  }

  const target = await users.doc(toUid).get();
  if (!target.exists) {
    throw new ApiError(404, 'USER_NOT_FOUND', 'Ese jugador ya no existe.');
  }
  const [blockedFrom, blockedTo] = await Promise.all([
    users.doc(fromUid).collection('blocked_users').doc(toUid).get(),
    users.doc(toUid).collection('blocked_users').doc(fromUid).get(),
  ]);
  if (blockedFrom.exists || blockedTo.exists) {
    throw new ApiError(403, 'USER_BLOCKED', 'No puedes invitar a este jugador.');
  }

  const inviteId = `inv_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const now = new Date();
  await rushInvites.doc(inviteId).set({
    id: inviteId,
    fromUid,
    fromUsername: fromUsername || 'Jugador',
    fromAvatarIndex: Number.isInteger(fromAvatarIndex) ? fromAvatarIndex : 0,
    fromThemeIndex: presentationIndex(fromThemeIndex, 11),
    fromBlockSkinIndex: presentationIndex(fromBlockSkinIndex, 5),
    fromDialogueSkinIndex: presentationIndex(fromDialogueSkinIndex, 5),
    fromBackgroundIndex: presentationIndex(fromBackgroundIndex, 5),
    fromLanguageCode: ['en', 'es', 'pt', 'fr'].includes(fromLanguageCode)
      ? fromLanguageCode
      : 'es',
    toUid,
    status: 'pending',
    roomId: null,
    createdAt: now,
    expiresAt: new Date(now.getTime() + INVITE_TTL_MS),
  });

  await pushNotificationService.sendRushInvite({
    toUid,
    fromUsername,
    inviteId,
  });

  return {
    inviteId,
    expiresAt: new Date(now.getTime() + INVITE_TTL_MS).toISOString(),
  };
}

async function getPendingInvites(uid) {
  const now = new Date();
  const snapshot = await rushInvites.where('toUid', '==', uid).get();

  return snapshot.docs
    .map((doc) => doc.data())
    .filter((invite) => {
      if (invite.status !== 'pending') return false;
      const expiresAt = asDate(invite.expiresAt);
      return expiresAt && expiresAt > now;
    })
    .map((invite) => ({
      ...invite,
      expiresAt: asDate(invite.expiresAt).toISOString(),
      createdAt: asDate(invite.createdAt).toISOString(),
    }));
}

async function getInvite(inviteId, uid) {
  const doc = await rushInvites.doc(inviteId).get();
  if (!doc.exists) {
    throw new ApiError(404, 'INVITE_NOT_FOUND', 'Invitación no encontrada.');
  }
  const invite = doc.data();
  if (invite.fromUid !== uid && invite.toUid !== uid) {
    throw new ApiError(403, 'FORBIDDEN', 'No autorizado.');
  }
  const expiresAt = asDate(invite.expiresAt);
  const expired = expiresAt && expiresAt < new Date();
  if (invite.status === 'pending' && expired) {
    await doc.ref.update({ status: 'expired' });
    invite.status = 'expired';
  }
  return {
    ...invite,
    expired: !!expired,
    expiresAt: expiresAt ? expiresAt.toISOString() : null,
  };
}

async function respondInvite(inviteId, uid, accept, username, avatarIndex, appearance = {}) {
  let result = null;
  let createdRoom = null;

  await db.runTransaction(async (transaction) => {
    // Si la transacción se reintenta, se parte de cero.
    result = null;
    createdRoom = null;

    const inviteRef = rushInvites.doc(inviteId);
    const snapshot = await transaction.get(inviteRef);
    if (!snapshot.exists) {
      throw new ApiError(404, 'INVITE_NOT_FOUND', 'Invitación no encontrada.');
    }

    const invite = snapshot.data();
    if (invite.toUid !== uid) {
      throw new ApiError(403, 'FORBIDDEN', 'No autorizado.');
    }
    if (invite.status === 'accepted') {
      result = { accepted: true, roomId: invite.roomId, alreadyAccepted: true };
      return;
    }
    if (invite.status !== 'pending') {
      throw new ApiError(
        409,
        'INVITE_CLOSED',
        'La invitación ya no está disponible.',
      );
    }
    if (asDate(invite.expiresAt) < new Date()) {
      transaction.update(inviteRef, { status: 'expired' });
      throw new ApiError(409, 'INVITE_EXPIRED', 'La invitación expiró.');
    }

    if (!accept) {
      transaction.update(inviteRef, { status: 'rejected' });
      result = { accepted: false };
      return;
    }

    const roomId = roomIdFor('rush_pvt');
    const room = buildRoom({
      roomId,
      isPrivate: true,
      player1: newPlayer({
        uid: invite.fromUid,
        username: invite.fromUsername,
        avatarIndex: invite.fromAvatarIndex,
        themeIndex: invite.fromThemeIndex,
        blockSkinIndex: invite.fromBlockSkinIndex,
        dialogueSkinIndex: invite.fromDialogueSkinIndex,
        backgroundIndex: invite.fromBackgroundIndex,
        languageCode: invite.fromLanguageCode,
      }),
      player2: newPlayer({ uid, username, avatarIndex, ...appearance }),
    });

    transaction.set(rushRooms.doc(roomId), room);
    createdRoom = room;
    transaction.update(inviteRef, { status: 'accepted', roomId });
    result = {
      accepted: true,
      roomId,
      state: buildClientState(room, uid, new Date()),
    };
  });

  if (createdRoom) broadcastRoom(createdRoom);
  return result;
}

// ── ESTADO Y ACCIONES DE LA SALA ──
async function getRoomState(roomId, uid) {
  return withRoom(roomId, uid, null);
}

async function makeMove(roomId, uid, { row, col, slot }) {
  return withRoom(roomId, uid, (room, now) => {
    if (room.status !== 'active') {
      throw new ApiError(409, 'ROOM_FINISHED', 'La partida ya terminó.');
    }
    const startsAt = asDate(room.startsAt);
    if (startsAt && now < startsAt) {
      throw new ApiError(
        409,
        'ROOM_STARTING',
        'La partida está a punto de empezar.',
      );
    }
    if (room.currentTurnUid !== uid) {
      throw new ApiError(409, 'NOT_YOUR_TURN', 'No es tu turno.');
    }

    const player = room.players[uid];
    const slotNumber = Number(slot);
    if (
      !Number.isInteger(slotNumber) ||
      slotNumber < 0 ||
      slotNumber > 2 ||
      player.handUsed[slotNumber]
    ) {
      throw new ApiError(409, 'PIECE_NOT_AVAILABLE', 'Esa pieza ya no está disponible.');
    }

    const shapeId = player.hand[slotNumber];
    const rowNumber = Number(row);
    const colNumber = Number(col);
    if (!canPlace(room.board, shapeId, rowNumber, colNumber)) {
      throw new ApiError(409, 'INVALID_PLACEMENT', 'Esa pieza no cabe ahí.');
    }

    for (const [dr, dc] of SHAPES[shapeId]) {
      room.board[rowNumber + dr][colNumber + dc] = shapeId + 1;
    }

    player.handUsed[slotNumber] = true;
    dealHandIfNeeded(room, player);

    const { count: lines, cells: clearedCells } = clearFullLines(room.board);
    room.boardVersion = (room.boardVersion || 1) + 1;
    room.dragPreview = null;
    if (lines > 0) {
      player.combo = lines > 1 ? lines : 0;
      player.score += scoringFor(lines);
      player.linesCleared = (player.linesCleared || 0) + lines;
    } else {
      player.combo = 0;
    }

    // Se guarda ANTES de advanceTurn para que el id use el turno de esta jugada.
    room.lastMove = {
      id: `${room.turnNumber}_${uid}`,
      uid,
      shapeId,
      row: rowNumber,
      col: colNumber,
      cleared: clearedCells,
    };

    advanceTurn(room, now, 'move');
    return true;
  });
}

async function useBomb(roomId, uid, { row, col }) {
  return withRoom(roomId, uid, (room, now) => {
    if (room.status !== 'active') {
      throw new ApiError(409, 'ROOM_FINISHED', 'La partida ya terminó.');
    }
    const startsAt = asDate(room.startsAt);
    if (startsAt && now < startsAt) {
      throw new ApiError(
        409,
        'ROOM_STARTING',
        'La partida está a punto de empezar.',
      );
    }
    if (room.currentTurnUid !== uid) {
      throw new ApiError(409, 'NOT_YOUR_TURN', 'No es tu turno.');
    }

    const player = room.players[uid];
    const stuck = !hasAnyPlacement(room.board, player);
    if (player.bombsRemaining <= 0 && !stuck) {
      throw new ApiError(409, 'NO_BOMBS', 'No te quedan bombas.');
    }

    if (player.bombsRemaining > 0) {
      player.bombsRemaining -= 1;
    }
    const rowNumber = Math.min(BOARD_SIZE - 1, Math.max(0, Number(row) || 0));
    const colNumber = Math.min(BOARD_SIZE - 1, Math.max(0, Number(col) || 0));

    const cleared = clearArea(room.board, rowNumber, colNumber);

    room.lastBomb = {
      id: `${room.turnNumber}_${uid}_${now.getTime()}`,
      uid,
      kind: 'bomb',
      row: rowNumber,
      col: colNumber,
      cleared,
      at: now,
    };
    room.boardVersion = (room.boardVersion || 1) + 1;
    room.dragPreview = null;
    return true;
  });
}

async function markReady(roomId, uid) {
  return withRoom(roomId, uid, (room, now) => {
    if (room.status !== 'waiting') return false;
    if (room.players[uid].readyAt) return false;
    room.players[uid].readyAt = now;
    activateRoomIfReady(room, now);
    return true;
  });
}

// Se conserva por compatibilidad con versiones antiguas de la app. Las
// versiones nuevas envían el arrastre por WebSocket (ver realtime.js) y no
// llaman a este endpoint.
async function updateDragPreview(roomId, uid, { slot, row, col, x, y, clear }) {
  return withRoom(roomId, uid, (room, now) => {
    if (room.status !== 'active' || room.currentTurnUid !== uid) return false;
    if (clear || slot == null) {
      if (!room.dragPreview) return false;
      room.dragPreview = null;
      return true;
    }
    const shapeId = room.players[uid].hand[Number(slot)];
    if (shapeId == null || room.players[uid].handUsed[Number(slot)]) return false;
    const targetRow = Math.max(0, Math.min(7, Number(row) || 0));
    const targetCol = Math.max(0, Math.min(7, Number(col) || 0));
    const shapeColumns =
      Math.max(...SHAPES[shapeId].map((cell) => cell[1])) + 1;
    const shapeRows = Math.max(...SHAPES[shapeId].map((cell) => cell[0])) + 1;
    const pointerX = Number(x);
    const pointerY = Number(y);
    room.dragPreview = {
      uid,
      slot: Number(slot),
      row: targetRow,
      col: targetCol,
      x: Number.isFinite(pointerX)
        ? Math.max(0, Math.min(1, pointerX))
        : (targetCol + shapeColumns / 2) / 8,
      y: Number.isFinite(pointerY)
        ? Math.max(0, Math.min(1, pointerY))
        : (targetRow + shapeRows / 2) / 8,
      shapeId,
      at: now,
    };
    return true;
  });
}

async function sendQuickMessage(roomId, uid, text, messageId) {
  const clean = String(text || '').trim().slice(0, 80);
  if (!clean) {
    throw new ApiError(400, 'INVALID_MESSAGE', 'El mensaje está vacío.');
  }

  return withRoom(roomId, uid, (room, now) => {
    room.lastMessage = {
      id: `msg_${now.getTime()}_${Math.random().toString(36).slice(2, 6)}`,
      senderUid: uid,
      text: clean,
      ...(Number.isInteger(Number(messageId)) &&
      Number(messageId) >= 1 &&
      Number(messageId) <= 8
        ? { messageId: String(messageId) }
        : {}),
      sentAt: now.toISOString(),
    };
    return true;
  });
}

async function finishGame(roomId, uid) {
  return withRoom(roomId, uid, (room, now) => {
    if (room.status === 'finished') return false;
    // Solo finaliza por tiempo agotado: el resultado no lo decide el cliente.
    if (now < asDate(room.gameExpiresAt)) return false;
    return true;
  });
}

async function leaveRoom(roomId, uid) {
  try {
    return await withRoom(roomId, uid, (room, now) => {
      if (room.status === 'finished') return false;
      room.players[uid].left = true;
      const opponentUid = opponentUidOf(room, uid);
      if (!opponentUid) return true;
      finishRoom(room, { winnerUid: opponentUid, reason: 'forfeit', now });
      return true;
    });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

async function getMyStats(uid) {
  const doc = await users.doc(uid).get();
  const comp = doc.exists ? doc.data().competitive : null;
  const points = comp?.rushPoints || 0;
  return {
    rushPoints: points,
    copas: points,
    wins: comp?.wins || 0,
    losses: comp?.losses || 0,
    ties: comp?.ties || 0,
    games: comp?.games || 0,
  };
}

async function getCompetitiveLeaderboard() {
  const snapshot = await users
    .orderBy('competitive.rushPoints', 'desc')
    .limit(50)
    .get();

  return snapshot.docs
    .filter((doc) => {
      const comp = doc.data().competitive;
      return comp && (comp.games > 0 || (comp.rushPoints || 0) > 0);
    })
    .map((doc, idx) => {
      const d = doc.data();
      const points = d.competitive?.rushPoints || 0;
      return {
        rank: idx + 1,
        uid: d.uid || doc.id,
        username: d.profile?.username || 'Jugador',
        avatarIndex: d.profile?.avatarIndex || 0,
        rushPoints: points,
        copas: points,
        wins: d.competitive?.wins || 0,
        losses: d.competitive?.losses || 0,
        ties: d.competitive?.ties || 0,
        games: d.competitive?.games || 0,
      };
    });
}

module.exports = {
  joinMatchmaking,
  cancelMatchmaking,
  sendFriendInvite,
  getPendingInvites,
  getInvite,
  respondInvite,
  getRoomState,
  makeMove,
  sendQuickMessage,
  useBomb,
  updateDragPreview,
  markReady,
  finishGame,
  leaveRoom,
  getMyStats,
  getCompetitiveLeaderboard,
  SHAPES,
};