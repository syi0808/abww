import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SafeError, home, readConfig, serviceSocket } from './config.js';
import { bunOptions, childEnv } from './process.js';
import { callSocket, WorkerUnavailable } from './rpc.js';

const launcher = fileURLToPath(new URL('../bin/abww.js', import.meta.url));
const ping = () => callSocket(serviceSocket, { action: '__ping' }, 1000);

async function startWorker() {
  await readConfig();
  const env = childEnv({ ABWW_HOME: home });
  for (const key of ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'DISPLAY']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const child = spawn(process.execPath, [...bunOptions, launcher, '__worker'], {
    detached: true, stdio: 'ignore', env,
  });
  let failed = false;
  child.once('error', () => { failed = true; });
  child.unref();
  const deadline = Date.now() + 12_000;
  do {
    try {
      if ((await ping()).ready) return;
    } catch (error) {
      if (!(error instanceof WorkerUnavailable)) throw error;
    }
    if (failed) break;
    await delay(75);
  } while (Date.now() < deadline);
  throw new SafeError('The abww worker could not start. Run abww serve to see startup errors.');
}

export async function callWorker(input) {
  try {
    if ((await ping()).ready) return await callSocket(serviceSocket, input);
  } catch (error) {
    if (!(error instanceof WorkerUnavailable)) throw error;
    if (input.action === 'close') return { status: 'ok' };
  }
  await startWorker();
  return callSocket(serviceSocket, input);
}

export async function stopWorker() {
  let stopped;
  try {
    stopped = await callSocket(serviceSocket, { action: '__stop' }, 1000);
  } catch (error) {
    if (error instanceof WorkerUnavailable) return;
    throw error;
  }
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      if ((await ping()).pid !== stopped.pid) return;
    } catch (error) {
      if (error instanceof WorkerUnavailable) return;
      throw error;
    }
    await delay(100);
  }
  throw new SafeError('The abww worker is still stopping.');
}
