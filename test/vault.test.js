import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeVault } from '../src/vault.js';

test('one interactive authorization works in fresh workers and can be revoked', async () => {
  const server = 'https://vault.example.test';
  const id = '12345678-1234-1234-1234-1234567890ab';
  const issuedKey = 'synthetic-test-session';
  let identity;
  let saved;
  let valid = false;
  let prompts = 0;
  const store = {
    async get() { return saved; },
    async set(value) { saved = value; },
    async remove() { const existed = !!saved; saved = undefined; return existed; },
  };
  const call = async (args, { session, human } = {}) => {
    switch (args[0]) {
      case 'status':
        return JSON.stringify({ serverUrl: identity,
          status: !valid ? 'unauthenticated' : session === issuedKey ? 'unlocked' : 'locked' });
      case 'config':
        identity = args[2];
        return '';
      case 'login':
        assert.equal(human, true);
        assert.deepEqual(args, ['login', '--raw']);
        prompts += 1;
        valid = true;
        return issuedKey;
      case 'sync':
      case 'get':
        assert.equal(session, issuedKey);
        if (!valid) throw new Error('Invalid key.');
        return JSON.stringify({
          type: 1, id, name: 'Synthetic item',
          login: { username: 'example', password: 'fixture-password', uris: [] },
        });
      case 'lock':
        valid = false;
        return '';
      default:
        assert.fail('Unexpected Bitwarden command');
    }
  };

  const owner = makeVault(server, call, store, () => true);
  await owner.authorize();
  assert.equal(saved, issuedKey);
  const worker = makeVault(server, call, store, () => false);
  await worker.sync();
  assert.equal((await worker.get(id)).password, 'fixture-password');
  await worker.close();

  const restarted = makeVault(server, call, store, () => false);
  await restarted.sync();
  assert.equal(prompts, 1);
  await assert.rejects(restarted.authorize(), /own terminal/);

  valid = false;
  await assert.rejects(restarted.get(id), /Run abww vault authorize/);
  await owner.authorize();
  assert.equal(prompts, 2);
  await restarted.sync();

  await owner.revoke();
  assert.equal(saved, undefined);
  await assert.rejects(restarted.get(id), /Run abww vault authorize/);
});
