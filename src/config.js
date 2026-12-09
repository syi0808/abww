import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export class SafeError extends Error {}

export const home = resolve(process.env.ABWW_HOME || join(homedir(), '.abww'));
export function workerSocketDir(directory) {
  const tag = createHash('sha256').update(resolve(directory)).digest('hex').slice(0, 16);
  return '/tmp/abww-' + tag;
}
export const socketDir = workerSocketDir(home);
export const serviceSocket = join(socketDir, 'service.sock');

export async function privateDir(path) {
  await mkdir(path, { mode: 0o700, recursive: true });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
    throw new SafeError('Directory must be owned by you and private: ' + path);
  }
}

export async function readConfig({ optional = false } = {}) {
  await privateDir(home);
  try {
    return JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      if (optional) return null;
      throw new SafeError('Run abww setup first.');
    }
    throw error;
  }
}

export async function writeConfig(config) {
  await privateDir(home);
  const staging = join(home, '.config-' + process.pid);
  await writeFile(staging, JSON.stringify(config, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  await rename(staging, join(home, 'config.json'));
  await chmod(join(home, 'config.json'), 0o600);
}

export function slug(value) {
  if (typeof value !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(value)) {
    throw new SafeError('Use a name of up to 32 lowercase letters, digits, and hyphens.');
  }
  return value;
}

export function httpsUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new SafeError('An absolute HTTPS URL is required.');
  }
  if (typeof value !== 'string' || url.protocol !== 'https:' || url.username || url.password) {
    throw new SafeError('An HTTPS URL without embedded credentials is required.');
  }
  return url;
}

export function vaultDir(server) {
  const id = createHash('sha256').update(server).digest('hex').slice(0, 20);
  return join(home, 'vaults', id);
}

export function localFile(value) {
  if (!value || !isAbsolute(value)) throw new SafeError('Use an absolute file path.');
  return resolve(value);
}

export function findNamed(object, name, label) {
  if (!Object.hasOwn(object, slug(name))) throw new SafeError('Unknown ' + label + '.');
  return object[name];
}

export function pageKey(url) {
  return url.origin + url.pathname;
}
