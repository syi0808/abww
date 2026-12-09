import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'bun:test';
import { promisify } from 'node:util';
import { bunOptions, childEnv } from '../src/process.js';
import { makeVault } from '../src/vault.js';

test('setup cannot provision the vault from a noninteractive invocation', async () => {
  const temp = await mkdtemp('/tmp/abww-setup-test-');
  try {
    const home = join(temp, 'state');
    await assert.rejects(
      promisify(execFile)(process.execPath, [...bunOptions, 'bin/abww.js', 'setup', '--server', 'https://vault.example.test'],
        { env: childEnv({ ABWW_HOME: home }) }),
      { code: 1, stderr: /Run abww setup interactively in your own terminal/ },
    );
    await assert.rejects(access(home), { code: 'ENOENT' });
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
});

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
  await assert.rejects(restarted.get(id), /Run abww setup/);
  await owner.authorize();
  assert.equal(prompts, 2);
  await restarted.sync();

  await owner.revoke();
  assert.equal(saved, undefined);
  await assert.rejects(restarted.get(id), /Run abww setup/);
});
