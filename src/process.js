import { dirname, resolve } from 'node:path';
import { SafeError } from './config.js';

export const bunOptions = ['--config=/dev/null', '--no-env-file', '--no-install'];

export async function bundledBin(name) {
  const manifest = Bun.resolveSync(name + '/package.json', import.meta.dir);
  const { bin } = await Bun.file(manifest).json();
  return resolve(dirname(manifest), Object.values(bin)[0]);
}

export function childEnv(extra = {}) {
  const base = {};
  for (const key of ['HOME', 'PATH', 'TMPDIR', 'USER', 'LANG', 'LC_ALL', 'TERM', 'XDG_CACHE_HOME']) {
    if (process.env[key] !== undefined) base[key] = process.env[key];
  }
  return { ...base, ...extra };
}

export async function execute(binary, args, { env = childEnv(), human = false, input, timeout = 40_000 } = {}) {
  let child;
  try {
    child = Bun.spawn([process.execPath, ...bunOptions, binary, ...args], {
      env, stdin: input === undefined ? (human ? 'inherit' : 'ignore') : Buffer.from(input), stdout: 'pipe', stderr: human ? 'inherit' : 'ignore',
      timeout, killSignal: 'SIGKILL',
    });
  } catch {
    throw new SafeError('Could not start a bundled executable.');
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of child.stdout) {
      size += chunk.byteLength;
      if (size > 2_000_000) {
        child.kill('SIGKILL');
        break;
      }
      chunks.push(chunk);
    }
    if (await child.exited === 0 && size <= 2_000_000) {
      return Buffer.concat(chunks).toString('utf8').trim();
    }
  } catch {
    child.kill('SIGKILL');
    await child.exited.catch(() => {});
  }
  throw new SafeError('Bundled command failed: ' + args[0] + '.');
}
