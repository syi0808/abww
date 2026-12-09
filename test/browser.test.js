import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const execute = promisify(execFile);
const testChromium = process.env.ABWW_TEST_CHROMIUM ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '');
const hasChromium = testChromium && await access(testChromium).then(() => true, () => false);

test('the Chromium worker logs in privately, masks page output, and preserves a session', { skip: !hasChromium }, async (t) => {
  const runtime = await mkdtemp('/tmp/abww-test-');
  process.env.ABWW_HOME = join(runtime, 'state');
  const { createBrowser, makeController } = await import('../src/browser.js');
  const { privateDir, serviceSocket, socketDir } = await import('../src/config.js');
  const { listen } = await import('../src/rpc.js');
  let page;
  let browser;
  let stopBroker;
  let stopWorker;
  let client;
  t.after(async () => {
    await client?.close();
    await stopWorker?.();
    await browser?.closeAll();
    await stopBroker?.();
    if (page?.listening) {
      page.closeAllConnections();
      await new Promise((done) => page.close(done));
    }
    await rm(runtime, { force: true, recursive: true });
    await rm(socketDir, { force: true, recursive: true });
  });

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
      response.writeHead(303, { Location: '/dashboard', 'Set-Cookie': 'fixture=ok; Secure; HttpOnly; Max-Age=600; Path=/' }).end();
      return;
    }
    if (request.url === '/sign-in') {
      response.end(unsafeForm ? form.replace('<form ', '<form action="https://different.example.test/" ') : form);
      return;
    }
    if (request.url === '/dashboard' && request.headers.cookie?.includes('fixture=ok')) {
      response.end('<main id="dashboard">Dashboard ' + credential.username + ' ' + encodeURIComponent(credential.password) +
        ' <button aria-label="' + credential.name + '">Settings</button></main>');
      return;
    }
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
  browser = await createBrowser(config, runtime, join(runtime, 'cred.sock'));
  const vault = { async sync() {}, async get() { return { ...credential, uris: [origin] }; } };
  const controller = makeController(config, vault, browser);
  stopBroker = await listen(join(runtime, 'cred.sock'), controller.takeCredential);

  const withProfile = (action, params) => controller.handle({ action, profile: 'work', ...params });
  await assert.rejects(withProfile('open', { url: origin + '/sign-in' }), /use abww login/);
  await assert.rejects(withProfile('open', { url: 'https://example.test/' }), /registered origin/);
  await assert.rejects(withProfile('cookies'), /Unsupported browser action/);
  await assert.rejects(controller.handle({ action: 'login', profile: 'other', account: 'portal' }), /not bound/);
  assert.throws(() => controller.takeCredential({ profileName: 'work', itemRef: 'unauthorized' }), /denied/);
  await assert.rejects(withProfile('login', { account: 'portal' }), /same-origin HTTPS POST form/);
  assert.deepEqual(logged, []);
  unsafeForm = false;
  assert.deepEqual(await withProfile('login', { account: 'portal' }), { status: 'ok' });
  assert.deepEqual(logged, [true]);

  const { read } = await withProfile('read');
  const { snapshot } = await withProfile('snapshot');
  assert.match(read, /Dashboard.*\[REDACTED\]/);
  assert.doesNotMatch(read, /fixture-user|synthetic/);
  assert.doesNotMatch(snapshot, /Fixture account|fixture-user|synthetic/);

  await privateDir(socketDir);
  stopWorker = await listen(serviceSocket, controller.handle);
  client = new Client({ name: 'abww-fixture', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['bin/abww.js', 'mcp'], env: { ABWW_HOME: process.env.ABWW_HOME },
  }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(),
    ['abww_click', 'abww_close', 'abww_fill', 'abww_login', 'abww_open', 'abww_read', 'abww_snapshot']);
  const response = await client.callTool({ name: 'abww_read', arguments: { profile: 'work' } });
  assert.match(response.content[0].text, /Dashboard/);
  assert.doesNotMatch(response.content[0].text, /fixture-user|synthetic/);

  await withProfile('close');
  await withProfile('open', { url: origin + '/dashboard' });
  assert.match((await withProfile('read')).read, /Dashboard/);
});
