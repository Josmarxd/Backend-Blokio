const { getMessaging } = require('firebase-admin/messaging');
const userRepository = require('../repository/user.repository');

const notificationText = {
  es: {
    friendRequestTitle: 'Solicitud de amistad',
    friendRequestBody: (name) => `${name} quiere agregarte.`,
    friendAcceptedTitle: 'Solicitud aceptada',
    friendAcceptedBody: (name) => `${name} aceptó tu solicitud de amistad.`,
    rushInviteTitle: 'Invitación a RUSH',
    rushInviteBody: (name) => `${name} te invita a jugar 1 vs 1.`,
  },
  en: {
    friendRequestTitle: 'Friend request',
    friendRequestBody: (name) => `${name} wants to add you.`,
    friendAcceptedTitle: 'Request accepted',
    friendAcceptedBody: (name) => `${name} accepted your friend request.`,
    rushInviteTitle: 'RUSH invitation',
    rushInviteBody: (name) => `${name} invited you to a 1v1.`,
  },
  pt: {
    friendRequestTitle: 'Solicitação de amizade',
    friendRequestBody: (name) => `${name} quer adicionar você.`,
    friendAcceptedTitle: 'Solicitação aceita',
    friendAcceptedBody: (name) => `${name} aceitou sua solicitação de amizade.`,
    rushInviteTitle: 'Convite para RUSH',
    rushInviteBody: (name) => `${name} convidou você para um 1 contra 1.`,
  },
  fr: {
    friendRequestTitle: "Demande d'ami",
    friendRequestBody: (name) => `${name} souhaite t'ajouter.`,
    friendAcceptedTitle: 'Demande acceptée',
    friendAcceptedBody: (name) => `${name} a accepté ta demande d'ami.`,
    rushInviteTitle: 'Invitation RUSH',
    rushInviteBody: (name) => `${name} t'invite à jouer en 1 contre 1.`,
  },
};

function getCopy(languageCode, type, senderName) {
  const language = notificationText[languageCode] || notificationText.es;
  const isFriendRequest = type === 'friend_request';
  const isFriendAccepted = type === 'friend_accepted';
  return {
    title: isFriendRequest
      ? language.friendRequestTitle
      : isFriendAccepted
        ? language.friendAcceptedTitle
        : language.rushInviteTitle,
    body: isFriendRequest
      ? language.friendRequestBody(senderName)
      : isFriendAccepted
        ? language.friendAcceptedBody(senderName)
        : language.rushInviteBody(senderName),
  };
}

async function sendToUser({
  toUid,
  fromUid,
  senderName,
  type,
  eventId,
  silent = false,
}) {
  try {
    const [recipient, tokens] = await Promise.all([
      silent ? Promise.resolve(null) : userRepository.findById(toUid),
      userRepository.getNotificationTokens(toUid),
    ]);
    if (tokens.length === 0) {
      console.warn(
        `No hay dispositivos registrados para notificación ${type} (uid=${toUid}).`,
      );
      return;
    }

    let resolvedSenderName = senderName;
    if (!silent && !resolvedSenderName && fromUid) {
      const sender = await userRepository.findById(fromUid);
      resolvedSenderName = sender?.profile?.username;
    }

    const data = { type };
    if (
      type === 'friend_request' ||
      type === 'friend_accepted' ||
      type === 'friend_request_removed'
    ) {
      data.requestId = eventId;
    }
    if (type === 'friend_removed') data.friendUid = eventId;
    const message = {
      tokens,
      data,
      android: { priority: 'high' },
    };
    if (!silent) {
      resolvedSenderName =
        typeof resolvedSenderName === 'string' && resolvedSenderName.trim()
          ? resolvedSenderName.trim().slice(0, 24)
          : 'Un jugador';
      const text = getCopy(
        recipient?.settings?.languageCode,
        type,
        resolvedSenderName,
      );
      message.notification = { title: text.title, body: text.body };
      message.android.notification = {
        channelId: 'social_notifications',
        tag: `${type}:${eventId}`,
      };
    }
    if (type === 'rush_invite') data.inviteId = eventId;

    const result = await getMessaging().sendEachForMulticast(message);

    const invalidTokens = [];
    let sent = 0;
    result.responses.forEach((response, index) => {
      if (response.success) {
        sent++;
        return;
      }
      const code = response.error?.code;
      if (
        code === 'messaging/registration-token-not-registered' ||
        code === 'messaging/invalid-registration-token'
      ) {
        invalidTokens.push(tokens[index]);
      } else {
        console.error(
          `No se pudo enviar notificación ${type} a uid=${toUid}:`,
          response.error,
        );
      }
    });
    console.info(`Notificación ${type}: enviada a ${sent} dispositivo(s).`);
    await userRepository.removeNotificationTokens(toUid, invalidTokens);
  } catch (error) {
    console.error(`No se pudo procesar notificación ${type} para uid=${toUid}:`, error);
  }
}

function sendFriendRequest({ toUid, fromUid, requestId }) {
  return sendToUser({
    toUid,
    fromUid,
    type: 'friend_request',
    eventId: requestId,
  });
}

function sendFriendAccepted({ toUid, fromUid, requestId }) {
  return sendToUser({
    toUid,
    fromUid,
    type: 'friend_accepted',
    eventId: requestId,
  });
}

function sendFriendRequestRemoved({ toUid, fromUid, requestId }) {
  return sendToUser({
    toUid,
    fromUid,
    type: 'friend_request_removed',
    eventId: requestId,
    silent: true,
  });
}

function sendFriendRemoved({ toUid, fromUid, friendUid }) {
  return sendToUser({
    toUid,
    fromUid,
    type: 'friend_removed',
    eventId: friendUid,
    silent: true,
  });
}

function sendRushInvite({ toUid, fromUsername, inviteId }) {
  return sendToUser({
    toUid,
    senderName: fromUsername,
    type: 'rush_invite',
    eventId: inviteId,
  });
}

module.exports = {
  sendFriendRequest,
  sendFriendAccepted,
  sendFriendRequestRemoved,
  sendFriendRemoved,
  sendRushInvite,
};
