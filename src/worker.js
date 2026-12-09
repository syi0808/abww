import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';
import { createBrowser, makeController } from './browser.js';
import { SafeError, home, privateDir, readConfig, serviceSocket, socketDir } from './config.js';
import { listen } from './rpc.js';
import { openVault } from './vault.js';

async function listenService(handle) {
  const release = await lockfile.lock(socketDir, {
    lockfilePath: join(socketDir, 'startup.lock'),
    stale: 5000,
    retries: { retries: 30, minTimeout: 100, maxTimeout: 300 },
  });
  try {
    return await listen(serviceSocket, handle);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    if (!(await lstat(serviceSocket)).isSocket()) throw new SafeError('Worker socket path is occupied.');
    const active = await new Promise((answer, fail) => {
      const connection = createConnection(serviceSocket);
      connection.once('connect', () => { connection.destroy(); answer(true); });
      connection.once('error', (failure) => failure.code === 'ECONNREFUSED' ? answer(false) : fail(failure));
    });
    if (active) throw new SafeError('An abww worker is already running.');
    await rm(serviceSocket);
    return await listen(serviceSocket, handle);
  } finally {
    await release();
  }
}

export async function serve({ temporary = false, background = false } = {}) {
  await privateDir(socketDir);
  const runtime = await mkdtemp('/tmp/abww-r-');
  const credentialSocket = join(runtime, 'cred.sock');
  let config;
  let controller;
  let browser;
  let vault;
  let closeService;
  let closeCredential;
  let pending = Promise.resolve();
  let stopping = false;
  let ready = false;
  const stopped = Promise.withResolvers();

  function requestStop() {
    stopping = true;
    stopped.resolve();
  }

  async function refresh() {
    const next = await readConfig();
    if (JSON.stringify(next) === JSON.stringify(config)) return;
    if (!config || next.server !== config.server || next.ca !== config.ca) {
      if (config && temporary) throw new SafeError('Restart the temporary worker after changing the vault server.');
      vault = await openVault(next);
    }
    if (!config || next.chromium !== config.chromium) {
      await browser?.closeAll();
      browser = await createBrowser(next, runtime, credentialSocket, join(home, 'profiles'));
    }
    controller = makeController(next, vault, browser);
    config = next;
  }

  function handle(input) {
    if (input?.action === '__ping') return { ready: ready && !stopping, pid: process.pid };
    if (input?.action === '__stop') {
      setImmediate(requestStop);
      return { status: 'stopping', pid: process.pid };
    }
    if (!ready || stopping) throw new SafeError('The abww worker is starting or stopping.');
    const operation = pending.then(async () => {
      if (stopping) throw new SafeError('The abww worker is stopping.');
      await refresh();
      return controller.handle(input);
    });
    pending = operation.catch(() => {});
    return operation;
  }

  process.once('SIGINT', requestStop);
  process.once('SIGTERM', requestStop);
  try {
    closeService = await listenService(handle);
    await refresh();
    if (temporary) await vault.unlockTemporarily();
    if (stopping) return;
    closeCredential = await listen(credentialSocket, (input) => controller.takeCredential(input));
    ready = true;
    if (!background) console.error('abww is ready. Press Ctrl-C to stop this worker.');
    await stopped.promise;
  } finally {
    stopping = true;
    await pending;
    await closeCredential?.();
    await browser?.closeAll();
    await vault?.close().catch(() => {});
    await closeService?.();
    await rm(runtime, { force: true, recursive: true });
    process.removeListener('SIGINT', requestStop);
    process.removeListener('SIGTERM', requestStop);
  }
}
