#!/usr/bin/env node
import { constants } from 'node:fs';
import { access, lstat, mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createBrowser, makeController } from '../src/browser.js';
import {
  SafeError, findNamed, httpsUrl, localFile, pageKey, privateDir, readConfig,
  serviceSocket, slug, socketDir, writeConfig,
} from '../src/config.js';
import { startMcp } from '../src/interface.js';
import { bundledBin, execute } from '../src/process.js';
import { callSocket, listen } from '../src/rpc.js';
import { openVault, vaultItemId } from '../src/vault.js';

const help = 'abww — Agent Browser with Warden\n\n' +
  '  abww setup --server <Vaultwarden HTTPS URL> [--chromium <absolute path>] [--ca <PEM>] [--mask-identities]\n' +
  '  abww profile add <profile> [--allow <HTTPS origin> ...]\n' +
  '  abww account bind <alias> --profile <profile> --item <UUID> --login-url <url> --success-url <url>\n' +
  '  abww profile list | abww account list | abww account unbind <alias>\n' +
  '  abww serve                      Unlock the vault and run the worker in your terminal\n' +
  '  abww mcp                        Expose the filtered browser tools over stdio\n' +
  '  abww login <profile> <alias> | open <profile> <url> | snapshot <profile>\n' +
  '  abww read <profile> [@eN] | click <profile> @eN | fill <profile> @eN <text> | close <profile>\n';

function flags(args, options) {
  return parseArgs({ args, options, allowPositionals: true, allowNegative: true });
}

function just(args, length) {
  if (args.length !== length) throw new SafeError('Invalid arguments. Run abww --help.');
}

async function setup(args) {
  const { values, positionals } = flags(args, {
    server: { type: 'string' }, chromium: { type: 'string' }, ca: { type: 'string' },
    'mask-identities': { type: 'boolean' },
  });
  just(positionals, 0);
  const url = httpsUrl(values.server);
  if (url.search || url.hash) throw new SafeError('Provide the Vaultwarden base URL.');
  const server = url.href.replace(/\/$/, '');
  let config;
  try {
    config = await readConfig();
  } catch (error) {
    if (error.message !== 'Run abww setup first.') throw error;
    config = { profiles: {}, accounts: {} };
  }
  config.server = server;
  config.maskIdentities = values['mask-identities'] ?? config.maskIdentities ?? false;
  if (values.ca) {
    config.ca = localFile(values.ca);
    await access(config.ca, constants.R_OK);
  }
  if (values.chromium) {
    config.chromium = localFile(values.chromium);
    await access(config.chromium, constants.X_OK);
  }
  if (!config.chromium) {
    console.error('Preparing the bundled Chromium runtime (Chrome for Testing)…');
    await execute(await bundledBin('agent-browser'), ['install'], { human: true, timeout: 300_000 });
  }
  await writeConfig(config);
  console.log('abww is configured. Run abww serve in a local terminal when you are ready to unlock the vault.');
}

async function profileCommand(args) {
  const config = await readConfig();
  const [action, ...rest] = args;
  if (action === 'list') {
    just(rest, 0);
    console.log(Object.keys(config.profiles).join('\n'));
    return;
  }
  if (action !== 'add') throw new SafeError('Use abww profile add or abww profile list.');
  const { values, positionals } = flags(rest, { allow: { type: 'string', multiple: true } });
  just(positionals, 1);
  const name = slug(positionals[0]);
  const allow = (values.allow ?? []).map((url) => httpsUrl(url).origin);
  config.profiles[name] = { allow: [...new Set([...(config.profiles[name]?.allow ?? []), ...allow])] };
  await writeConfig(config);
  console.log('Profile saved.');
}

async function accountCommand(args) {
  const config = await readConfig();
  const [action, ...rest] = args;
  if (action === 'list') {
    just(rest, 0);
    console.log(Object.entries(config.accounts).map(([name, { profile }]) => name + '\t' + profile).join('\n'));
    return;
  }
  if (action === 'unbind') {
    just(rest, 1);
    findNamed(config.accounts, rest[0], 'account');
    delete config.accounts[rest[0]];
    await writeConfig(config);
    console.log('Binding removed. This does not delete the vault item or clear browser state.');
    return;
  }
  if (action !== 'bind') throw new SafeError('Use abww account bind, unbind, or list.');
  const { values, positionals } = flags(rest, {
    profile: { type: 'string' }, item: { type: 'string' },
    'login-url': { type: 'string' }, 'success-url': { type: 'string' },
    'username-selector': { type: 'string' }, 'password-selector': { type: 'string' },
    'submit-selector': { type: 'string' }, 'success-selector': { type: 'string' },
    mask: { type: 'string', multiple: true },
  });
  just(positionals, 1);
  findNamed(config.profiles, values.profile, 'profile');
  const loginUrl = httpsUrl(values['login-url']);
  const successUrl = httpsUrl(values['success-url']);
  if (loginUrl.origin !== successUrl.origin || pageKey(loginUrl) === pageKey(successUrl)) {
    throw new SafeError('Set a distinct post-login path on the same origin.');
  }
  const fields = {};
  for (const field of ['username', 'password', 'submit', 'success']) {
    const value = values[field + '-selector'];
    if (value) {
      if (value.startsWith('-') || value.length > 1000) throw new SafeError('Invalid login selector.');
      fields[field] = value;
    }
  }
  config.accounts[slug(positionals[0])] = {
    profile: values.profile, item: vaultItemId(values.item), loginUrl: loginUrl.href,
    successUrl: successUrl.href, fields, mask: values.mask ?? [],
  };
  await writeConfig(config);
  console.log('Account bound. Restart abww serve to apply changes.');
}

async function listenService(handle) {
  try {
    return await listen(serviceSocket, handle);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    const previous = await lstat(serviceSocket);
    if (!previous.isSocket()) throw new SafeError('Worker socket path is occupied.');
    const active = await new Promise((answer, fail) => {
      const connection = createConnection(serviceSocket);
      connection.once('connect', () => { connection.destroy(); answer(true); });
      connection.once('error', (failure) => failure.code === 'ECONNREFUSED' ? answer(false) : fail(failure));
    });
    if (active) throw new SafeError('An abww worker is already running.');
    const current = await lstat(serviceSocket);
    if (current.ino !== previous.ino) throw new SafeError('Worker socket changed. Try again.');
    await rm(serviceSocket);
    return listen(serviceSocket, handle);
  }
}

async function serve() {
  const config = await readConfig();
  await privateDir(socketDir);
  const runtime = await mkdtemp('/tmp/abww-r-');
  const credentialSocket = join(runtime, 'cred.sock');
  let controller;
  let browser;
  let vault;
  let closeService;
  let closeCredential;
  let pending = Promise.resolve();
  let stopping = false;
  const stop = async () => {
    stopping = true;
    await closeService?.();
    await pending;
    await closeCredential?.();
    await browser?.closeAll();
    await vault?.lock().catch(() => {});
    await rm(runtime, { force: true, recursive: true });
  };
  try {
    closeService = await listenService((input) => {
      if (!controller || stopping) throw new SafeError('The abww worker is not ready.');
      const operation = pending.then(() => {
        if (stopping) throw new SafeError('The abww worker is stopping.');
        return controller.handle(input);
      });
      pending = operation.catch(() => {});
      return operation;
    });
    vault = await openVault(config);
    await vault.unlock();
    browser = await createBrowser(config, runtime, credentialSocket);
    const ready = makeController(config, vault, browser);
    closeCredential = await listen(credentialSocket, (input) => ready.takeCredential(input));
    controller = ready;
    console.error('abww is ready. Press Ctrl-C to lock the vault and stop the worker.');
    await new Promise((done) => {
      process.once('SIGINT', done);
      process.once('SIGTERM', done);
    });
  } finally {
    await stop();
  }
}

const argumentsByAction = {
  login: ['profile', 'account'], open: ['profile', 'url'], snapshot: ['profile'],
  read: ['profile', 'element'], click: ['profile', 'element'],
  fill: ['profile', 'element', 'text'], close: ['profile'],
};

async function main([action, ...args]) {
  if (!action || ['--help', 'help', '-h'].includes(action)) { console.log(help); return; }
  if (action === 'setup') return setup(args);
  if (action === 'profile') return profileCommand(args);
  if (action === 'account') return accountCommand(args);
  if (action === 'serve') { just(args, 0); return serve(); }
  if (action === 'mcp') { just(args, 0); return startMcp(); }
  if (Object.hasOwn(argumentsByAction, action)) {
    const names = argumentsByAction[action];
    if (action !== 'read' || args.length !== 1) just(args, names.length);
    const input = Object.fromEntries(args.map((value, index) => [names[index], value]));
    const result = await callSocket(serviceSocket, { action, ...input });
    console.log(result.snapshot ?? result.read ?? JSON.stringify(result));
    return;
  }
  throw new SafeError('Unknown abww command. Run abww --help.');
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof SafeError ? error.message : 'abww failed. Check the configuration and arguments.');
  process.exitCode = 1;
});
