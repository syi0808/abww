import { SafeError, privateDir, vaultDir } from './config.js';
import { bundledBin, childEnv, execute } from './process.js';

const itemId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function vaultItemId(value) {
  if (!itemId.test(value || '')) throw new SafeError('Provide the UUID of a vault login item.');
  return value.toLowerCase();
}

export async function openVault(config) {
  const appData = vaultDir(config.server);
  await privateDir(appData);
  const binary = await bundledBin('@bitwarden/cli');
  const extra = { BITWARDENCLI_APPDATA_DIR: appData };
  if (config.ca) extra.NODE_EXTRA_CA_CERTS = config.ca;
  let session;

  function call(args, human = false) {
    const env = childEnv(session ? { ...extra, BW_SESSION: session } : extra);
    return execute(binary, args, { env, human, timeout: human ? 300_000 : 40_000 });
  }

  async function unlock() {
    const status = JSON.parse(await call(['status']));
    if (status.serverUrl !== config.server) {
      if (status.status !== 'unauthenticated') throw new SafeError('The stored vault server does not match.');
      await call(['config', 'server', config.server]);
    }
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
      throw new SafeError('Run abww serve in a local terminal to unlock the vault.');
    }
    const args = status.status === 'unauthenticated' ? ['login', '--raw'] : ['unlock', '--raw'];
    session = await call(args, true);
    if (!session || /\s/.test(session)) throw new SafeError('Vault unlock did not return a session key.');
    await sync();
  }

  async function sync() { await call(['sync']); }

  async function get(id) {
    const item = JSON.parse(await call(['get', 'item', vaultItemId(id)]));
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

  async function lock() {
    if (!session) return;
    try {
      await call(['lock']);
    } finally {
      session = undefined;
    }
  }

  return { unlock, sync, get, lock };
}
