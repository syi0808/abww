import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeController, redact } from '../src/browser.js';

test('secret spellings are redacted independently of the identity masking option', () => {
  const password = 'fixture <&"';
  const urlValue = encodeURIComponent(password);
  const output = redact('Account: name@site.test / ' + password + ' / ' + urlValue + ' / fixture &lt;&amp;&quot;', [password]);
  assert.doesNotMatch(output, /fixture|%3C/);
  assert.match(output, /name@site.test/);
  assert.doesNotMatch(redact(output, [password], ['name@site.test']), /name@site.test/);
  assert.throws(() => redact('%65%cc%81', ['e\u0301']), /withheld/);
  assert.equal(redact('e%cc%81', ['e\u0301']), '[REDACTED]');
});

test('the worker does not release a password for an unregistered vault origin', async () => {
  const config = {
    profiles: { work: { allow: [] } },
    accounts: { only: { profile: 'work', loginUrl: 'https://registered.test/login' } },
  };
  const controller = makeController(config, {
    async sync() {},
    async get() { return { username: 'demo', password: 'example-only', uris: ['https://different.test/'] }; },
  }, {
    run() { assert.fail('Cannot open a browser with a mismatched vault item.'); },
  });
  await assert.rejects(controller.handle({ action: 'login', profile: 'work', account: 'only' }), /not registered/);
  assert.throws(() => controller.takeCredential({}), /denied/);
});
