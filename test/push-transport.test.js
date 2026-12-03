const test = require('node:test');
const assert = require('node:assert/strict');
const { createPushTransport } = require('../push-transport');

test('reuses VAPID by push service and refreshes it before expiry', async () => {
  let time = 1700000000000;
  const issued = [];
  const sent = [];
  const library = {
    setVapidDetails() {},
    getVapidHeaders(origin) {
      issued.push(origin);
      return { Authorization: 'vapid ' + issued.length };
    },
    async sendNotification(sub, body, options) { sent.push({ sub, body, options }); },
  };
  const transport = createPushTransport(library, {}, () => time);
  for (const endpoint of ['https://a.example/one', 'https://a.example/two', 'https://b.example/one']) {
    await transport.sendNotification({ endpoint }, 'payload', { TTL: 20, urgency: 'high' });
  }
  assert.deepEqual(issued, ['https://a.example', 'https://b.example']);
  assert.deepEqual(sent.map(r => r.options.headers.Authorization), ['vapid 1', 'vapid 1', 'vapid 2']);
  assert.equal(sent[0].options.vapidDetails, null);
  assert.equal(sent[0].options.urgency, 'high');
  time += (12 * 60 * 60 - 299) * 1000;
  await transport.sendNotification({ endpoint: 'https://a.example/one' }, 'payload');
  assert.equal(sent[3].options.headers.Authorization, 'vapid 3');
});
