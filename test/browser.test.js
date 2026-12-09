import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { afterAll, test } from 'bun:test';
import { promisify } from 'node:util';
import { createBrowser, makeController } from '../src/browser.js';
import { privateDir, workerSocketDir } from '../src/config.js';
import { bunOptions, childEnv } from '../src/process.js';
import { listen } from '../src/rpc.js';

const execute = promisify(execFile);
const testChromium = process.env.ABWW_TEST_CHROMIUM ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '');
const hasChromium = testChromium && await access(testChromium).then(() => true, () => false);
let cleanup;
afterAll(async () => { await cleanup?.(); });

test.skipIf(!hasChromium)('the abww CLI logs in privately, masks Chromium output, and preserves a session', async () => {
  const runtime = await mkdtemp('/tmp/abww-test-');
  const stateDir = join(runtime, 'state');
  const socketDir = workerSocketDir(stateDir);
  const serviceSocket = join(socketDir, 'service.sock');
  let page;
  let browser;
  let stopBroker;
  let stopWorker;
  cleanup = async () => {
    await stopWorker?.();
    await browser?.closeAll();
    await stopBroker?.();
    if (page?.listening) {
      page.closeAllConnections();
      await new Promise((done) => page.close(done));
    }
    await rm(runtime, { force: true, recursive: true });
    await rm(socketDir, { force: true, recursive: true });
  };

  const keyFile = join(runtime, 'key.pem');
  const certFile = join(runtime, 'cert.pem');
  await execute('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', keyFile, '-out', certFile]);
  const cert = await readFile(certFile);
  const fingerprint = createHash('sha256')
    .update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');
  const chromium = join(runtime, 'test-browser');
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  await writeFile(chromium, '#!/bin/sh\nexec ' + quote(testChromium) + ' ' +
    quote('--ignore-certificate-errors-spki-list=' + fingerprint) + ' "$@"\n', { mode: 0o700 });

  const credential = { username: 'fixture-user@example.test', password: 'synthetic<pw&42', name: 'Fixture account',
    id: '12345678-1234-1234-1234-1234567890ab' };
  const logged = [];
  let unsafeForm = true;
  let requiresFreshLogin = false;
  const form = '<form method="post"><label>Email <input type="email" name="username"></label>' +
    '<label>Password <input type="password" name="password"></label><button type="submit">Sign in</button></form>';
  page = createServer({ key: await readFile(keyFile), cert }, async (request, response) => {
    response.setHeader('Content-Type', 'text/html');
    if (request.url === '/sign-in' && request.method === 'POST') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const fields = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const valid = fields.get('username') === credential.username && fields.get('password') === credential.password;
      logged.push(valid);
      if (!valid) { response.writeHead(401).end('Denied'); return; }
      requiresFreshLogin = false;
      response.writeHead(303, { Location: '/dashboard', 'Set-Cookie': 'fixture=ok; Secure; HttpOnly; Max-Age=600; Path=/' }).end();
      return;
    }
    if (request.url === '/sign-in') {
      response.end(unsafeForm ? form.replace('<form ', '<form action="https://different.example.test/" ') : form);
      return;
    }
    if (request.url === '/dashboard' && !requiresFreshLogin && request.headers.cookie?.includes('fixture=ok')) {
      response.end('<main id="dashboard">Dashboard ' + credential.username + ' ' + encodeURIComponent(credential.password) +
        ' <label>Note <input id="note" type="text"></label><output id="saved"></output>' +
        ' <button aria-label="' + credential.name + '" onclick="saved.textContent = note.value">Settings</button></main>');
      return;
    }
    if (request.url === '/public') { response.end('<main>Public fixture</main>'); return; }
    response.writeHead(303, { Location: '/sign-in' }).end();
  });
  await new Promise((done) => page.listen(0, '127.0.0.1', done));
  const origin = 'https://127.0.0.1:' + page.address().port;
  const config = {
    chromium, maskIdentities: true,
    profiles: { work: { allow: [] }, other: { allow: [] } },
    accounts: { portal: { profile: 'work', item: credential.id, loginUrl: origin + '/sign-in',
      successUrl: origin + '/dashboard', fields: { success: '#dashboard' } } },
  };
  browser = await createBrowser(config, runtime, join(runtime, 'cred.sock'), join(stateDir, 'profiles'));
  const vault = { async sync() {}, async get() { return { ...credential, uris: [origin] }; } };
  const controller = makeController(config, vault, browser);
  stopBroker = await listen(join(runtime, 'cred.sock'), controller.takeCredential);
  await privateDir(socketDir);
  stopWorker = await listen(serviceSocket, (input) => input.action === '__ping' ? { ready: true } : controller.handle(input));
  const cli = async (...args) => (await execute(process.execPath, [...bunOptions, 'bin/abww.js', ...args], {
    env: childEnv({ ABWW_HOME: stateDir }),
  })).stdout.trim();
  const work = (...args) => cli('--profile', 'work', ...args);

  await assert.rejects(work('open', origin + '/sign-in'), /abww auth login/);
  await assert.rejects(work('open', 'https://example.test/'), /registered origin/);
  await assert.rejects(work('cookies'), /Unsupported command/);
  await assert.rejects(work('mcp'), /Unsupported command/);
  await assert.rejects(
    work('get', 'value', '#note', '--json'),
    (error) => error.code === 1 && JSON.parse(error.stdout).success === false,
  );
  await assert.rejects(cli('auth', 'login', 'portal', '--profile', 'other'), /not bound/);
  assert.throws(() => controller.takeCredential({ profileName: 'work', itemRef: 'unauthorized' }), /denied/);
  await assert.rejects(work('auth', 'login', 'portal'), /same-origin HTTPS POST form/);
  assert.deepEqual(logged, []);
  unsafeForm = false;
  assert.deepEqual(JSON.parse(await work('auth', 'login', 'portal', '--json')), {
    success: true, data: { status: 'ok' }, error: null,
  });
  assert.deepEqual(logged, [true]);

  const read = await work('get', 'text', '#dashboard');
  const { data: { snapshot } } = JSON.parse(await work('snapshot', '-ic', '-d', '5', '-s', '#dashboard', '--json'));
  assert.match(read, /Dashboard.*\[REDACTED\]/);
  assert.doesNotMatch(read, /fixture-user|synthetic/);
  assert.doesNotMatch(snapshot, /Fixture account|fixture-user|synthetic/);
  const settings = snapshot.match(/button.*\[ref=(\w+)\]/)?.[1];
  assert.ok(settings, 'the snapshot provides a clickable reference');
  await work('fill', '#note', 'Filtered CLI');
  await work('click', '@' + settings);
  assert.equal(await work('get', 'text', '#saved'), 'Filtered CLI');

  await work('close');
  await work('open', origin + '/dashboard');
  assert.match(await work('get', 'text', 'body'), /Dashboard/);
  assert.deepEqual(logged, [true]);

  requiresFreshLogin = true;
  await work('open', origin + '/dashboard');
  assert.deepEqual(logged, [true, true]);
  assert.match(await work('get', 'text', '#dashboard'), /Dashboard/);

  // Run the real background worker with a public profile: no fake login and no Keychain access.
  await stopWorker();
  stopWorker = undefined;
  await browser.closeAll();
  await writeFile(join(stateDir, 'config.json'), JSON.stringify({
    chromium, server: 'https://vault.example.test', maskIdentities: false,
    profiles: { public: { allow: [origin] } }, accounts: {},
  }), { mode: 0o600 });
  stopWorker = () => cli('stop');
  await Promise.all([
    cli('--profile', 'public', 'open', origin + '/public'),
    cli('--profile', 'public', 'open', origin + '/public'),
  ]);
  assert.equal(await cli('--profile', 'public', 'get', 'text', 'main'), 'Public fixture');
  await cli('stop');
  await cli('--profile', 'public', 'open', origin + '/public');
  assert.equal(await cli('--profile', 'public', 'get', 'text', 'main'), 'Public fixture');
}, 45_000);
