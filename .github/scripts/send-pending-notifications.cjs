const { GoogleAuth } = require('google-auth-library');

const projectId = 'chatora-ddeb7';
const serviceAccountText = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;

if (!serviceAccountText) {
  throw new Error('Missing CHATORA_FIREBASE_SERVICE_ACCOUNT secret');
}

const credentials = JSON.parse(serviceAccountText);

if (credentials.project_id !== projectId) {
  throw new Error('Wrong Firebase project');
}

const auth = new GoogleAuth({
  credentials,
  scopes: [
    'https://www.googleapis.com/auth/datastore',
    'https://www.googleapis.com/auth/firebase.messaging'
  ]
});

async function getAccessToken() {
  const client = await auth.getClient();
  const result = await client.getAccessToken();

  if (!result.token) {
    throw new Error('Google access token unavailable');
  }

  return result.token;
}

async function request(path, options = {}) {
  const token = await getAccessToken();

  const response = await fetch(
    `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents${path}`,
    {
      ...options,
      headers: {
        ...(options.headers || {}),
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      }
    }
  );

  const body = await response.text();

  if (!response.ok) {
    throw new Error(`${response.status} ${path}: ${body.slice(0, 1000)}`);
  }

  return body ? JSON.parse(body) : {};
}

function value(fields, key) {
  const item = fields?.[key];

  if (!item) return undefined;

  if ('stringValue' in item) return item.stringValue;
  if ('integerValue' in item) return Number(item.integerValue);
  if ('booleanValue' in item) return item.booleanValue;

  if ('arrayValue' in item) {
    return (item.arrayValue.values || []).map(v => v.stringValue);
  }

  return undefined;
}

async function markSent(chatId, messageId) {
  await request(
    `/conversations/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}?updateMask.fieldPaths=notificationSent`,
    {
      method: 'PATCH',
      body: JSON.stringify({
        fields: {
          notificationSent: { booleanValue: true }
        }
      })
    }
  );
}

async function clearInvalidToken(uid) {
  await request(
    `/users/${encodeURIComponent(uid)}?updateMask.fieldPaths=fcmToken`,
    {
      method: 'PATCH',
      body: JSON.stringify({
        fields: {
          fcmToken: { stringValue: '' }
        }
      })
    }
  );
}

async function sendFCM(token, data) {
  const accessToken = await getAccessToken();

  return fetch(
    `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: {
          token,
          data,
          android: {
            priority: 'HIGH',
            ttl: '86400s'
          }
        }
      })
    }
  );
}

async function main() {
  const query = {
    structuredQuery: {
      from: [
        {
          collectionId: 'messages',
          allDescendants: true
        }
      ],
      where: {
        fieldFilter: {
          field: { fieldPath: 'notificationSent' },
          op: 'EQUAL',
          value: { booleanValue: false }
        }
      },
      limit: 100
    }
  };

  const rows = await request(':runQuery', {
    method: 'POST',
    body: JSON.stringify(query)
  });

  const docs = (rows || [])
    .map(row => row.document)
    .filter(Boolean);

  console.log(`Found ${docs.length} pending message(s)`);

  let failures = 0;

  for (const doc of docs) {
    try {
      const parts = doc.name.split('/');
      const chatIndex = parts.indexOf('conversations');

      if (chatIndex < 0 || !parts[chatIndex + 1]) {
        continue;
      }

      const chatId = parts[chatIndex + 1];
      const messageId = parts[parts.length - 1];

      if (!messageId) continue;

      const fields = doc.fields || {};
      const senderUid = value(fields, 'senderId');
      const body = value(fields, 'text');

      if (!senderUid || !body) continue;

      const conversation = await request(
        `/conversations/${encodeURIComponent(chatId)}`
      );

      const c = conversation.fields || {};
      const members = value(c, 'members') || [];
      const blockedBy = value(c, 'blockedBy') || [];

      if (blockedBy.length > 0) {
        await markSent(chatId, messageId);
        continue;
      }

      if (members.length !== 2 || !members.includes(senderUid)) {
        continue;
      }

      const receiverUid = members.find(uid => uid !== senderUid);

      if (!receiverUid) continue;

      const user = await request(
        `/users/${encodeURIComponent(receiverUid)}`
      );

      const token = value(user.fields, 'fcmToken');

      if (!token) {
        console.log(`No token; keeping ${messageId} pending`);
        continue;
      }

      let senderName = 'Chatora User';

      try {
        const profile = await request(
          `/publicProfiles/${encodeURIComponent(senderUid)}`
        );

        senderName = value(profile.fields, 'name') || senderName;
      } catch (_) {}

      // Re-check the message immediately before sending.
      const latestMessage = await request(
        `/conversations/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}`
      );

      const latestFields = latestMessage.fields || {};

      // Already processed? Do not send again.
      if (value(latestFields, 'notificationSent') === true) {
        console.log(`Already processed: ${messageId}`);
        continue;
      }

      // If the receiver has already seen it, skip the notification.
      if (value(latestFields, 'status') === 'seen') {
        await markSent(chatId, messageId);
        console.log(`Skipped seen message: ${messageId}`);
        continue;
      }

      // Use the latest message text, not the old query snapshot.
      const latestBody = value(latestFields, 'text');

      if (!latestBody) {
        continue;
      }

      const response = await sendFCM(token, {
        type: 'chat_message',
        chatId,
        senderUid,
        senderName,
        body: String(latestBody).slice(0, 300)
      });

      const responseText = await response.text();

      if (!response.ok) {
        console.error(
          `FCM failed for ${messageId}: ${response.status} ${responseText}`
        );

        if (
          responseText.includes('UNREGISTERED') ||
          responseText.includes('registration-token-not-registered')
        ) {
          await clearInvalidToken(receiverUid);
          console.log('Invalid token cleared; message remains pending');
        }

        failures++;
        continue;
      }

      await markSent(chatId, messageId);

      console.log(`Notification sent: ${chatId}/${messageId}`);

    } catch (error) {
      failures++;
      console.error('Message failed:', error.message);
    }
  }

  if (failures > 0) {
    throw new Error(`${failures} notification task(s) failed`);
  }

  console.log('Notification worker finished');
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
  
