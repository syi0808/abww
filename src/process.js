import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { SafeError } from './config.js';

const require = createRequire(import.meta.url);

export async function bundledBin(name) {
  const manifest = require.resolve(name + '/package.json');
  const { bin } = JSON.parse(await readFile(manifest, 'utf8'));
  return resolve(dirname(manifest), Object.values(bin)[0]);
}

export function childEnv(extra = {}) {
  const base = {};
  for (const key of ['HOME', 'PATH', 'TMPDIR', 'USER', 'LANG', 'LC_ALL', 'TERM']) {
    if (process.env[key] !== undefined) base[key] = process.env[key];
  }
  return { ...base, ...extra };
}

export function execute(binary, args, { env = childEnv(), human = false, timeout = 40_000 } = {}) {
  return new Promise((resolveOutput, reject) => {
    const subprocess = spawn(process.execPath, [binary, ...args], {
      env,
      stdio: [human ? 'inherit' : 'ignore', 'pipe', human ? 'inherit' : 'ignore'],
    });
    const chunks = [];
    let size = 0;
    const timer = setTimeout(() => subprocess.kill('SIGKILL'), timeout);
    subprocess.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2_000_000) subprocess.kill('SIGKILL');
      else chunks.push(chunk);
    });
    subprocess.once('error', () => {
      clearTimeout(timer);
      reject(new SafeError('Could not start a bundled executable.'));
    });
    subprocess.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || size > 2_000_000) {
        reject(new SafeError('Bundled command failed: ' + args[0] + '.'));
        return;
      }
      resolveOutput(Buffer.concat(chunks).toString('utf8').trim());
    });
  });
}
