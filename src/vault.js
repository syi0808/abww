import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { AsyncEntry } from '@napi-rs/keyring';
import lockfile from 'proper-lockfile';
import { SafeError, privateDir, vaultDir } from './config.js';
import { bundledBin, childEnv, execute } from './process.js';

const itemId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function vaultItemId(value) {
  if (!itemId.test(value || '')) throw new SafeError('Provide the UUID of a vault login item.');
  return value.toLowerCase();
}

const authorizationNeeded = 'Vault authorization is missing or expired. Run abww vault authorize in your terminal.';

function sessionStore(appData) {
  const key = createHash('sha256').update(appData).digest('hex');
  const options = process.platform === 'linux' ? { linux: { store: 'secret-service' } } : undefined;

  async function access(method, ...args) {
    try {
      const entry = new AsyncEntry('abww Vaultwarden session', key, options);
      return await entry[method](...args, AbortSignal.timeout(60_000));
    } catch {
      throw new SafeError('The OS credential store is locked or unavailable. Unlock it and retry.');
    }
  }

  return {
    get: () => access('getPassword'),
    set: (key) => access('setPassword', key),
    remove: () => access('deletePassword'),
  };
}

export function makeVault(server, call, store, isTerminal) {
  let temporary;

  async function status(session) {
    return JSON.parse(await call(['status'], { session }));
  }

  async function unlocked(session) {
    return status(session).then((state) => state.status === 'unlocked', () => false);
  }

  async function authenticate() {
    if (!isTerminal()) throw new SafeError('Authorize the vault interactively in your own terminal.');
    const state = await status();
    if (state.serverUrl !== server) {
      if (state.status !== 'unauthenticated') throw new SafeError('The stored vault server does not match.');
      await call(['config', 'server', server]);
    }
    const command = state.status === 'unauthenticated' ? 'login' : 'unlock';
    const session = await call([command, '--raw'], { human: true });
    if (!session || /\s/.test(session)) throw new SafeError('Vault unlock did not return a session key.');
    try {
      if (!await unlocked(session)) throw new SafeError(authorizationNeeded);
      await call(['sync'], { session });
    } catch (error) {
      await call(['lock'], { session }).catch(() => {});
      throw error;
    }
    return session;
  }

  async function authorize({ login = false } = {}) {
    if (!isTerminal()) throw new SafeError('Run abww vault authorize interactively in your own terminal.');
    if (login) {
      await store.remove();
      if ((await status()).status !== 'unauthenticated') await call(['logout']);
    }
    const saved = await store.get();
    if (saved && await unlocked(saved)) {
      await call(['sync'], { session: saved });
      return;
    }
    const key = await authenticate();
    try {
      await store.set(key);
    } catch (error) {
      await call(['lock'], { session: key }).catch(() => {});
      throw error;
    }
  }

  async function withAuthorization(args) {
    const session = temporary ?? await store.get();
    if (!session) throw new SafeError(authorizationNeeded);
    try {
      return await call(args, { session });
    } catch (error) {
      if (!await unlocked(session)) throw new SafeError(authorizationNeeded);
      throw error;
    }
  }

  async function sync() {
    await withAuthorization(['sync']);
  }

  async function get(id) {
    const item = JSON.parse(await withAuthorization(['get', 'item', vaultItemId(id)]));
    if (item.type !== 1 || item.id?.toLowerCase() !== id || !item.login?.username || !item.login?.password) {
      throw new SafeError('The registered vault item is not a username/password login.');
    }
    return {
      username: item.login.username,
      password: item.login.password,
      name: item.name,
      id: item.id,
      uris: (item.login.uris ?? []).map(({ uri }) => uri),
    };
  }

  async function revoke() {
    if (await store.remove()) await call(['lock']);
  }

  async function unlockTemporarily() {
    if (await store.get().catch(() => null)) {
      throw new SafeError('Saved authorization already exists. Run abww serve without --temporary.');
    }
    temporary = await authenticate();
  }

  async function close() {
    if (temporary) {
      const session = temporary;
      temporary = undefined;
      await call(['lock'], { session });
    }
  }

  return { authorize, revoke, unlockTemporarily, sync, get, close };
}

export async function openVault(config) {
  const appData = vaultDir(config.server);
  await privateDir(appData);
  const binary = await bundledBin('@bitwarden/cli');
  const extra = { BITWARDENCLI_APPDATA_DIR: appData };
  if (config.ca) extra.NODE_EXTRA_CA_CERTS = config.ca;

  function call(args, { human = false, session } = {}) {
    const env = childEnv(session ? { ...extra, BW_SESSION: session } : extra);
    return execute(binary, args, { env, human, timeout: human ? 300_000 : 40_000 });
  }

  const vault = makeVault(config.server, call, sessionStore(appData), () => process.stdin.isTTY && process.stderr.isTTY);
  async function manage(operation) {
    const release = await lockfile.lock(appData, { lockfilePath: join(appData, 'authorization.lock') }).catch(() => {
      throw new SafeError('Another vault authorization change is in progress, or the vault directory is unavailable.');
    });
    try {
      return await operation();
    } finally {
      await release();
    }
  }
  return {
    ...vault,
    authorize: (options) => manage(() => vault.authorize(options)),
    revoke: () => manage(vault.revoke),
    unlockTemporarily: () => manage(vault.unlockTemporarily),
  };
}
