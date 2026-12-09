#!/usr/bin/env node
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  SafeError, findNamed, httpsUrl, localFile, pageKey, readConfig, slug, writeConfig,
} from '../src/config.js';
import { runBrowserCli } from '../src/cli.js';
import { bundledBin, execute } from '../src/process.js';
import { openVault, vaultItemId } from '../src/vault.js';
import { serve } from '../src/worker.js';
import { stopWorker } from '../src/worker-client.js';

const help = 'abww — Agent Browser with Warden\n\n' +
  '  abww setup --server <Vaultwarden HTTPS URL> [--chromium <absolute path>] [--ca <PEM>] [--mask-identities]\n' +
  '  abww profile add <profile> [--allow <HTTPS origin> ...]\n' +
  '  abww account bind <alias> --profile <profile> --item <UUID> --login-url <url> --success-url <url>\n' +
  '  abww profile list | abww account list | abww account unbind <alias>\n' +
  '  abww vault authorize [--login]  Authorize once in your own terminal\n' +
  '  abww vault revoke               Remove the saved authorization and lock the vault\n' +
  '  abww stop                       Stop the background worker without revoking authorization\n' +
  '  abww serve [--temporary]         Run in the foreground (optional)\n' +
  '\nBrowser commands (global options: --profile <name>, --json):\n' +
  '  abww open <https-url>\n' +
  '  abww snapshot [-i|--interactive] [-c|--compact] [-d|--depth <n>] [-s|--selector <selector>]\n' +
  '  abww get text <selector> | click <selector> | fill <selector> <text>\n' +
  '  abww auth login <alias> | close\n';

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
  console.log('abww is configured. Run abww vault authorize once in your own terminal.');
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
  console.log('Account bound.');
}

async function vaultCommand([action, ...args]) {
  if (action === 'authorize') {
    const { values, positionals } = flags(args, { login: { type: 'boolean' } });
    just(positionals, 0);
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
      throw new SafeError('Run abww vault authorize in your own terminal.');
    }
    const vault = await openVault(await readConfig());
    await stopWorker();
    await vault.authorize({ login: values.login });
    console.log('Vault authorized. Browser commands now start the worker automatically.');
    return;
  }
  if (action === 'revoke') {
    just(args, 0);
    const vault = await openVault(await readConfig());
    try {
      await vault.revoke();
    } finally {
      await stopWorker();
    }
    console.log('Saved vault authorization removed. Website sessions were not cleared.');
    return;
  }
  throw new SafeError('Use abww vault authorize or abww vault revoke.');
}

async function main([action, ...args]) {
  if (!action || ['--help', 'help', '-h'].includes(action)) { console.log(help); return; }
  if (action === 'setup') return setup(args);
  if (action === 'profile') return profileCommand(args);
  if (action === 'account') return accountCommand(args);
  if (action === 'vault') return vaultCommand(args);
  if (action === 'stop') { just(args, 0); await stopWorker(); return; }
  if (action === 'serve') {
    if (args.length === 1 && args[0] === '--temporary') return serve({ temporary: true });
    just(args, 0);
    return serve();
  }
  if (action === '__worker') { just(args, 0); return serve({ background: true }); }
  return runBrowserCli([action, ...args], help);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof SafeError ? error.message : 'abww failed. Check the configuration and arguments.');
  process.exitCode = 1;
});
