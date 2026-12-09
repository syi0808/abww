import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { SafeError, httpsUrl, localFile, readConfig, writeConfig } from './config.js';
import { bundledBin, execute } from './process.js';
import { openVault } from './vault.js';
import { stopWorker } from './worker-client.js';

const options = {
  server: { type: 'string' },
  chromium: { type: 'string' },
  ca: { type: 'string' },
  'mask-identities': { type: 'boolean' },
  login: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
};

function serverUrl(value) {
  const url = httpsUrl(value);
  if (url.search || url.hash) throw new SafeError('Provide the Vaultwarden base URL without a query or fragment.');
  return url.href.replace(/\/$/, '');
}

async function checkedPath(value, useDefault, mode) {
  if (value === useDefault) return undefined;
  const path = localFile(value);
  try {
    await access(path, mode);
    if (!(await stat(path)).isFile()) throw new SafeError('Use a file, not a directory.');
  } catch (error) {
    if (error instanceof SafeError) throw error;
    throw new SafeError('The file is missing or cannot be accessed.');
  }
  return path;
}

function maskValue(value) {
  switch (value.toLowerCase()) {
    case 'y':
    case 'yes': return true;
    case 'n':
    case 'no': return false;
    default: throw new SafeError('Enter y or n.');
  }
}

async function promptSetup(values, previous) {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  const cancel = new AbortController();
  reader.once('SIGINT', () => reader.close());
  reader.once('close', () => cancel.abort());

  async function prompt(label, defaultValue, validate) {
    const hint = defaultValue ? ' [' + defaultValue + ']' : '';
    for (;;) {
      cancel.signal.throwIfAborted();
      const reply = await reader.question(label + hint + ': ', { signal: cancel.signal });
      try {
        return await validate(reply.trim() || defaultValue);
      } catch (error) {
        if (!(error instanceof SafeError)) throw error;
        console.error(error.message);
      }
    }
  }

  const chrome = (value) => checkedPath(value, 'auto', constants.X_OK);
  const certificate = (value) => checkedPath(value, 'none', constants.R_OK);
  try {
    const server = values.server === undefined
      ? await prompt('Vaultwarden HTTPS URL', previous?.server, serverUrl)
      : serverUrl(values.server);
    const chromium = values.chromium === undefined
      ? await prompt('Chromium executable (absolute path or auto)', previous?.chromium ?? 'auto', chrome)
      : await chrome(values.chromium);
    const ca = values.ca === undefined
      ? await prompt('Private CA certificate (absolute PEM path or none)', previous?.ca ?? 'none', certificate)
      : await certificate(values.ca);
    const maskIdentities = values['mask-identities'] ??
      await prompt('Mask account names, emails, and IDs in page output? (y/n)', previous?.maskIdentities ? 'y' : 'n', maskValue);
    return { ...previous, profiles: previous?.profiles ?? {}, accounts: previous?.accounts ?? {},
      server, chromium, ca, maskIdentities };
  } catch (error) {
    if (cancel.signal.aborted) throw new SafeError('Setup cancelled.');
    throw error;
  } finally {
    reader.close();
  }
}

export async function setup(args) {
  const { values } = parseArgs({ args, options, allowNegative: true });
  if (values.help) {
    console.log('Usage: abww setup [--login] [--server <https-url>] [--chromium <path|auto>] ' +
      '[--ca <pem|none>] [--mask-identities|--no-mask-identities]\n\n' +
      'Configure abww and authorize Vaultwarden in your terminal. --login signs in again.');
    return;
  }
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new SafeError('Run abww setup interactively in your own terminal.');
  }
  const previous = await readConfig({ optional: true });
  const config = await promptSetup(values, previous);
  if (!config.chromium && (!previous || previous.chromium || values.chromium === 'auto')) {
    console.error('Preparing the bundled Chromium runtime (Chrome for Testing)…');
    await execute(await bundledBin('agent-browser'), ['install'], { human: true, timeout: 300_000 });
  }

  // Keep initial settings for a retry or a temporary worker; do not replace a working setup on failed auth.
  if (!previous) await writeConfig(config);
  await stopWorker();
  const vault = await openVault(config);
  console.error('Connecting to Vaultwarden. abww saves only the session key in the OS credential store.');
  await vault.authorize({ login: values.login });
  if (previous) await writeConfig(config);
  console.log('Setup complete. Browser commands start the worker automatically.');
}
