const { db } = require('../config/firestore');
const crypto = require('crypto');
const { isPresenceOnline } = require('../utils/presence');
const ApiError = require('../utils/api-error');

const users = db.collection('users');
const friendRequests = db.collection('friend_requests');
const notificationTokens = db.collection('notification_tokens');
const playerReports = db.collection('player_reports');
const DAILY_GIFT_COINS = 15;

function utcDateKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function notificationTokenRef(token) {
  const tokenId = crypto.createHash('sha256').update(token).digest('hex');
  return notificationTokens.doc(tokenId);
}

async function findById(uid) {
  const snapshot = await users.doc(uid).get();
  return snapshot.exists ? snapshot.data() : null;
}

async function findByFriendCode(friendCode) {
  const snapshot = await users
    .where('profile.friendCode', '==', friendCode.toUpperCase())
    .limit(1)
    .get();
  if (snapshot.empty) return null;
  return snapshot.docs[0].data();
}

async function findByUsername(username) {
  const snapshot = await users
    .where('profile.username', '==', username)
    .limit(1)
    .get();
  if (snapshot.empty) return null;
  return snapshot.docs[0].data();
}

async function saveProfile(uid, profileData, expectedRevision) {
  const userRef = users.doc(uid);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(userRef);
    const current = snapshot.exists ? snapshot.data() : null;

    if (current && expectedRevision !== current.revision) {
      return { conflict: current };
    }

    const now = new Date();
    const next = {
      ...(current || {}),
      uid,
      ...profileData,
      profile: { ...(current?.profile || {}), ...profileData.profile },
      revision: Number.isSafeInteger(current?.revision)
        ? current.revision + 1
        : 1,
      createdAt: current?.createdAt || now,
      updatedAt: now,
    };
    transaction.set(userRef, next);
    return { profile: next };
  });
}

async function updatePresence(uid, presence) {
  const userRef = users.doc(uid);
  const now = new Date();
  await userRef.set(
    {
      presence: {
        state: presence.state || 'online',
        activity: presence.activity || 'En el menú',
        lastActiveAt: now,
      },
      updatedAt: now,
    },
    { merge: true },
  );
  return { uid, presence: { ...presence, lastActiveAt: now } };
}

async function getFriends(uid) {
  const friendsSnapshot = await users.doc(uid).collection('friends').get();
  if (friendsSnapshot.empty) return [];
  const friendUids = friendsSnapshot.docs.map((doc) => doc.id);
  const blockedDocs = await Promise.all(
    friendUids.map((friendUid) =>
      users.doc(uid).collection('blocked_users').doc(friendUid).get(),
    ),
  );
  const blockedByFriendDocs = await Promise.all(
    friendUids.map((friendUid) =>
      users.doc(friendUid).collection('blocked_users').doc(uid).get(),
    ),
  );
  const visibleFriendUids = friendUids.filter(
    (_, index) => !blockedDocs[index].exists && !blockedByFriendDocs[index].exists,
  );

  const friendDocs = await Promise.all(
    visibleFriendUids.map((fUid) => users.doc(fUid).get()),
  );
  const dailyGiftDocs = await Promise.all(
    visibleFriendUids.map((fUid) =>
      users.doc(uid).collection('daily_gifts').doc(fUid).get(),
    ),
  );
  const today = utcDateKey();

  return friendDocs
    .map((doc, index) => {
      if (!doc.exists) return null;
      const data = doc.data();
      const lastActive =
        data.presence?.lastActiveAt?.toDate?.() || data.presence?.lastActiveAt;
      const isOnline = isPresenceOnline(data.presence);
      const dailyGiftData = dailyGiftDocs[index].data();

      return {
        id: data.uid,
        username: data.profile?.username || 'Jugador',
        friendCode: data.profile?.friendCode || 'BLK-0000',
        avatarIndex: data.profile?.avatarIndex || 0,
        playerLevel: data.inventory?.playerLevel || 1,
        bestScore: data.progress?.bestScore || 0,
        presence: isOnline ? data.presence?.state || 'online' : 'offline',
        customActivity: isOnline ? data.presence?.activity || 'En línea' : null,
        lastSeen: lastActive,
        dailyStreak: data.inventory?.dailyStreak || 0,
        giftSentToday:
          dailyGiftDocs[index].exists && dailyGiftData?.date === today,
      };
    })
    .filter(Boolean);
}

async function sendDailyGift(uid, friendUid) {
  if (!friendUid || friendUid === uid) {
    throw new ApiError(400, 'INVALID_GIFT_RECIPIENT', 'El amigo no es válido.');
  }

  const senderRef = users.doc(uid);
  const recipientRef = users.doc(friendUid);
  const senderFriendRef = senderRef.collection('friends').doc(friendUid);
  const recipientFriendRef = recipientRef.collection('friends').doc(uid);
  const senderBlockRef = senderRef.collection('blocked_users').doc(friendUid);
  const recipientBlockRef = recipientRef.collection('blocked_users').doc(uid);
  const giftRef = senderRef.collection('daily_gifts').doc(friendUid);
  const now = new Date();
  const today = utcDateKey(now);

  return db.runTransaction(async (transaction) => {
    const [
      sender,
      recipient,
      senderFriend,
      recipientFriend,
      senderBlock,
      recipientBlock,
      previousGift,
    ] = await Promise.all([
      transaction.get(senderRef),
      transaction.get(recipientRef),
      transaction.get(senderFriendRef),
      transaction.get(recipientFriendRef),
      transaction.get(senderBlockRef),
      transaction.get(recipientBlockRef),
      transaction.get(giftRef),
    ]);

    if (!sender.exists || !recipient.exists) {
      throw new ApiError(404, 'FRIEND_NOT_FOUND', 'No se encontró al amigo.');
    }
    if (!senderFriend.exists || !recipientFriend.exists) {
      throw new ApiError(403, 'NOT_FRIENDS', 'Solo puedes enviar regalos a tus amigos.');
    }
    if (senderBlock.exists || recipientBlock.exists) {
      throw new ApiError(403, 'FRIEND_BLOCKED', 'No puedes enviarle un regalo a este jugador.');
    }
    if (previousGift.exists && previousGift.data().date === today) {
      throw new ApiError(409, 'DAILY_GIFT_ALREADY_SENT', 'Ya enviaste el regalo diario a este amigo.');
    }

    const recipientData = recipient.data();
    const inventory = recipientData.inventory || {};
    const backup = recipientData.backup;
    const backupValues =
      backup?.version === 1 && backup.values && typeof backup.values === 'object'
        ? { ...backup.values }
        : null;
    const inventoryCoins = Number.isSafeInteger(inventory.coins)
      ? inventory.coins
      : 0;
    const backupCoins = Number.isSafeInteger(backupValues?.coins)
      ? backupValues.coins
      : 0;
    const nextCoins = Math.max(inventoryCoins, backupCoins) + DAILY_GIFT_COINS;
    const nextBackup = backupValues
      ? { ...backup, values: { ...backupValues, coins: nextCoins } }
      : null;

    transaction.set(
      recipientRef,
      {
        inventory: { ...inventory, coins: nextCoins },
        ...(nextBackup ? { backup: nextBackup } : {}),
        revision: Number.isSafeInteger(recipientData.revision)
          ? recipientData.revision + 1
          : 1,
        updatedAt: now,
      },
      { merge: true },
    );
    transaction.set(giftRef, {
      recipientUid: friendUid,
      date: today,
      coins: DAILY_GIFT_COINS,
      sentAt: now,
    });

    return {
      senderUid: uid,
      recipientUid: friendUid,
      coins: DAILY_GIFT_COINS,
      balance: nextCoins,
      sentAt: now,
    };
  });
}

async function createFriendRequest(fromUid, toUid) {
  const reqRef = friendRequests.doc(`${fromUid}_${toUid}`);
  return db.runTransaction(async (transaction) => {
    const existing = await transaction.get(reqRef);
    if (existing.exists && existing.data().status === 'pending') {
      return { ...existing.data(), id: reqRef.id, created: false };
    }

    const now = new Date();
    const request = {
      id: reqRef.id,
      fromUid,
      toUid,
      status: 'pending',
      createdAt: now,
      created: true,
    };
    transaction.set(reqRef, {
      fromUid,
      toUid,
      status: 'pending',
      createdAt: now,
    });
    return request;
  });
}

async function registerNotificationToken(uid, token) {
  await notificationTokenRef(token).set({
    uid,
    token,
    updatedAt: new Date(),
  });
  return { registered: true };
}

async function removeNotificationTokens(uid, tokens) {
  const uniqueTokens = [...new Set(tokens.filter((token) => !!token))];
  if (uniqueTokens.length === 0) return;
  await Promise.all(
    uniqueTokens.map((token) =>
      db.runTransaction(async (transaction) => {
        const tokenRef = notificationTokenRef(token);
        const snapshot = await transaction.get(tokenRef);
        if (snapshot.exists && snapshot.data().uid === uid) {
          transaction.delete(tokenRef);
        }
      }),
    ),
  );
}

async function getNotificationTokens(uid) {
  const snapshot = await notificationTokens.where('uid', '==', uid).get();
  return snapshot.docs
    .map((doc) => doc.data().token)
    .filter((token) => typeof token === 'string' && token.length > 0);
}

function serializePublicUser(uid, data) {
  if (!data) {
    return {
      id: uid,
      username: 'Jugador',
      friendCode: 'BLK-0000',
      avatarIndex: 0,
      playerLevel: 1,
      bestScore: 0,
    };
  }
  return {
    id: uid,
    username: data.profile?.username || 'Jugador',
    friendCode: data.profile?.friendCode || 'BLK-0000',
    avatarIndex: data.profile?.avatarIndex || 0,
    playerLevel: data.inventory?.playerLevel || 1,
    bestScore: data.progress?.bestScore || 0,
  };
}

async function isFriend(uid, otherUid) {
  const doc = await users.doc(uid).collection('friends').doc(otherUid).get();
  return doc.exists;
}

/// Guarda el código de amigo del jugador si está libre.
async function setFriendCode(uid, friendCode) {
  const code = String(friendCode || '').trim().toUpperCase();
  if (!/^BLK-[A-Z0-9]{4}$/.test(code)) {
    return { saved: false, reason: 'INVALID' };
  }

  const existing = await users
    .where('profile.friendCode', '==', code)
    .limit(1)
    .get();
  if (!existing.empty && existing.docs[0].id !== uid) {
    return { saved: false, reason: 'TAKEN' };
  }

  await users.doc(uid).set(
    {
      profile: { friendCode: code },
      updatedAt: new Date(),
    },
    { merge: true },
  );
  return { saved: true, friendCode: code };
}

/// Solicitudes de amistad entrantes con los datos reales del remitente.
async function listIncomingRequests(uid) {
  // Se filtra el estado en memoria para no depender de un índice compuesto.
  const snapshot = await friendRequests.where('toUid', '==', uid).get();
  const pending = [];
  for (const doc of snapshot.docs) {
    if (doc.data().status !== 'pending') continue;
    if (await isBlocked(uid, doc.data().fromUid)) continue;
    pending.push(doc);
  }
  if (pending.length === 0) return [];

  const senderDocs = await Promise.all(
    pending.map((doc) => users.doc(doc.data().fromUid).get()),
  );

  return pending.map((doc, index) => {
    const data = doc.data();
    const sender = senderDocs[index].exists ? senderDocs[index].data() : null;
    const publicUser = serializePublicUser(data.fromUid, sender);
    const createdAt = data.createdAt?.toDate?.() || data.createdAt || new Date();
    return {
      ...publicUser,
      id: doc.id,
      senderId: data.fromUid,
      senderUsername: publicUser.username,
      senderFriendCode: publicUser.friendCode,
      senderAvatarIndex: publicUser.avatarIndex,
      senderLevel: publicUser.playerLevel,
      createdAt,
    };
  });
}

/// Solicitudes de amistad enviadas por el usuario (para ver su estado).
async function listOutgoingRequests(uid) {
  const snapshot = await friendRequests.where('fromUid', '==', uid).get();
  const pending = [];
  for (const doc of snapshot.docs) {
    if (doc.data().status !== 'pending') continue;
    if (await isBlocked(uid, doc.data().toUid)) continue;
    pending.push(doc);
  }
  if (pending.length === 0) return [];

  const targetDocs = await Promise.all(
    pending.map((doc) => users.doc(doc.data().toUid).get()),
  );

  return pending.map((doc, index) => {
    const data = doc.data();
    const target = targetDocs[index].exists ? targetDocs[index].data() : null;
    const publicUser = serializePublicUser(data.toUid, target);
    return {
      ...publicUser,
      id: doc.id,
      createdAt: data.createdAt?.toDate?.() || data.createdAt || new Date(),
    };
  });
}

async function acceptFriendRequest(uid, requestId) {
  const reqRef = friendRequests.doc(requestId);
  const snapshot = await reqRef.get();
  if (!snapshot.exists) return null;
  const data = snapshot.data();
  if (data.toUid !== uid) return null;

  const now = new Date();
  const batch = db.batch();
  batch.set(users.doc(uid).collection('friends').doc(data.fromUid), {
    addedAt: now,
  });
  batch.set(users.doc(data.fromUid).collection('friends').doc(uid), {
    addedAt: now,
  });
  batch.delete(reqRef);
  await batch.commit();

  return { success: true, friendUid: data.fromUid };
}

async function rejectFriendRequest(uid, requestId) {
  const reqRef = friendRequests.doc(requestId);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(reqRef);
    if (!snapshot.exists) return null;
    const data = snapshot.data();
    if (data.toUid !== uid && data.fromUid !== uid) return null;

    transaction.delete(reqRef);
    return {
      success: true,
      otherUid: data.fromUid === uid ? data.toUid : data.fromUid,
    };
  });
}

async function removeFriend(uid, friendUid) {
  const myFriendRef = users.doc(uid).collection('friends').doc(friendUid);
  const theirFriendRef = users.doc(friendUid).collection('friends').doc(uid);
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(myFriendRef);
    if (!snapshot.exists) return null;
    transaction.delete(myFriendRef);
    transaction.delete(theirFriendRef);
    return { success: true, friendUid };
  });
}

async function isBlocked(uid, otherUid) {
  const [fromSnapshot, toSnapshot] = await Promise.all([
    users.doc(uid).collection('blocked_users').doc(otherUid).get(),
    users.doc(otherUid).collection('blocked_users').doc(uid).get(),
  ]);
  return fromSnapshot.exists || toSnapshot.exists;
}

async function blockUser(uid, targetUid) {
  if (!uid || !targetUid || uid === targetUid) return null;
  const targetRef = users.doc(targetUid);
  const targetSnapshot = await targetRef.get();
  if (!targetSnapshot.exists) return null;

  const myFriendRef = users.doc(uid).collection('friends').doc(targetUid);
  const theirFriendRef = users.doc(targetUid).collection('friends').doc(uid);
  const blockRef = users.doc(uid).collection('blocked_users').doc(targetUid);

  const [incoming, outgoing] = await Promise.all([
    friendRequests.where('toUid', '==', uid).where('fromUid', '==', targetUid).get(),
    friendRequests.where('fromUid', '==', uid).where('toUid', '==', targetUid).get(),
  ]);

  await db.runTransaction(async (transaction) => {
    transaction.set(blockRef, {
      blockedUid: targetUid,
      createdAt: new Date(),
    });
    transaction.delete(myFriendRef);
    transaction.delete(theirFriendRef);
    for (const request of [...incoming.docs, ...outgoing.docs]) {
      transaction.delete(request.ref);
    }
  });
  return { success: true, targetUid };
}

async function reportUser(uid, targetUid, reason, message) {
  if (!uid || !targetUid || uid === targetUid) return null;
  const targetSnapshot = await users.doc(targetUid).get();
  if (!targetSnapshot.exists) return null;

  const docRef = playerReports.doc();
  await docRef.set({
    reporterUid: uid,
    targetUid,
    reason: String(reason || 'other').slice(0, 40),
    message: String(message || '').trim().slice(0, 500),
    status: 'open',
    createdAt: new Date(),
  });
  return { success: true, reportId: docRef.id };
}

/// Borra todos los datos del jugador en Firestore. Es idempotente: si se
/// ejecuta dos veces (por ejemplo tras un error de red) no falla.
async function deleteAccount(uid) {
  // 1. Amistades: quitar mi referencia del lado de cada amigo.
  const friends = await users.doc(uid).collection('friends').get();

  // 2. Solicitudes de amistad en las que participo.
  const [incoming, outgoing, registeredTokens] = await Promise.all([
    friendRequests.where('toUid', '==', uid).get(),
    friendRequests.where('fromUid', '==', uid).get(),
    notificationTokens.where('uid', '==', uid).get(),
  ]);

  // 3. Rankings: el id del documento de cada entrada es el UID.
  let entries = null;
  try {
    const { FieldPath } = require('firebase-admin/firestore');
    entries = await db
      .collectionGroup('entries')
      .where(FieldPath.documentId(), '==', uid)
      .get();
  } catch (_) {
    // Si el índice aún no existe, seguimos: la cuenta se borra igual.
  }

  const batch = db.batch();
  for (const doc of friends.docs) {
    batch.delete(users.doc(doc.id).collection('friends').doc(uid));
  }
  for (const doc of [...incoming.docs, ...outgoing.docs]) {
    batch.delete(doc.ref);
  }
  for (const doc of registeredTokens.docs) {
    batch.delete(doc.ref);
  }
  if (entries) {
    for (const doc of entries.docs) batch.delete(doc.ref);
  }
  await batch.commit();

  // 4. Documento del usuario y todas sus subcolecciones (backup, etc.).
  await db.recursiveDelete(users.doc(uid));

  // 5. Cola de emparejamiento e invitaciones pendientes de RUSH.
  await Promise.all([
    db.collection('rush_matchmaking').doc(uid).delete().catch(() => {}),
    playerReports
      .where('reporterUid', '==', uid)
      .get()
      .then((snap) => Promise.all(snap.docs.map((doc) => doc.ref.delete())))
      .catch(() => {}),
    playerReports
      .where('targetUid', '==', uid)
      .get()
      .then((snap) => Promise.all(snap.docs.map((doc) => doc.ref.delete())))
      .catch(() => {}),
    db
      .collection('rush_invitations')
      .where('fromUid', '==', uid)
      .get()
      .then((snap) => Promise.all(snap.docs.map((doc) => doc.ref.delete())))
      .catch(() => {}),
    db
      .collection('rush_invitations')
      .where('toUid', '==', uid)
      .get()
      .then((snap) => Promise.all(snap.docs.map((doc) => doc.ref.delete())))
      .catch(() => {}),
  ]);

  return { deleted: true };
}

module.exports = {
  findById,
  findByFriendCode,
  findByUsername,
  saveProfile,
  updatePresence,
  getFriends,
  sendDailyGift,
  createFriendRequest,
  registerNotificationToken,
  removeNotificationTokens,
  getNotificationTokens,
  acceptFriendRequest,
  rejectFriendRequest,
  removeFriend,
  isBlocked,
  blockUser,
  reportUser,
  listIncomingRequests,
  listOutgoingRequests,
  isFriend,
  setFriendCode,
  deleteAccount,
};
