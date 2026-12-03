'use strict';

// VAPID authenticates the sender to a push-service origin. Payload encryption
// stays per subscription inside web-push.
function createPushTransport(webPush, {subject, publicKey, privateKey}, now = Date.now) {
  webPush.setVapidDetails(subject, publicKey, privateKey);
  const authorizations = new Map();

  return {
    async sendNotification(subscription, payload, options = {}) {
      if (options.contentEncoding === 'aesgcm' || options.vapidDetails !== undefined ||
          subscription.endpoint.startsWith('https://android.googleapis.com/gcm/send')) {
        return webPush.sendNotification(subscription, payload, options);
      }

      const origin = new URL(subscription.endpoint).origin;
      const seconds = Math.floor(now() / 1000);
      let authorization = authorizations.get(origin);
      if (!authorization || authorization.expires - seconds <= 300) {
        const expires = seconds + 12 * 60 * 60;
        const headers = webPush.getVapidHeaders(origin, subject, publicKey, privateKey, 'aes128gcm', expires);
        authorization = { expires, header: headers.Authorization };
        if (authorizations.size >= 64) authorizations.clear();
        authorizations.set(origin, authorization);
      }
      return webPush.sendNotification(subscription, payload, {
        ...options, vapidDetails: null,
        headers: { ...options.headers, Authorization: authorization.header },
      });
    },
  };
}

module.exports = { createPushTransport };
