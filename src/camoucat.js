import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { SafeError, privateDir } from './config.js';
import { childEnv } from './process.js';

// The launcher is imported on demand: it loads Playwright, which most abww commands do not need.
export async function installedBuild() {
  const { installedVerStr } = await import('camoucat');
  try {
    return installedVerStr();
  } catch {
    return null;
  }
}

function hostLocale() {
  const match = /^([a-z]{2})_([A-Z]{2})\b/.exec(process.env.LC_ALL || process.env.LANG || '');
  return match ? match[1] + '-' + match[2] : 'en-US';
}

// Keep one device per profile so that a site sees the same one on every visit.
// Drawing a device also takes several seconds, because the launcher starts a browser to read the GPU.
async function profileDevice(profilePath, build) {
  const filename = join(profilePath, 'device.json');
  const saved = await readFile(filename, 'utf8').then(JSON.parse).catch(() => null);
  if (saved?.build === build &&
    [saved.executable, saved.env.FONTCONFIG_FILE].every((path) => !path || existsSync(path))) {
    return saved;
  }
  const { launchOptions } = await import('camoucat');
  // The default of 30 seconds is too short on a busy machine.
  process.env.CAMOUCAT_GPU_PROBE_TIMEOUT_S ??= '80';
  const base = childEnv();
  const { executablePath, env } = await launchOptions({
    headless: true, os: process.platform === 'darwin' ? 'macos' : 'linux', locale: hostLocale(), env: base,
    firefox_user_prefs: { 'signon.rememberSignons': false, 'signon.autofillForms': false },
  }).catch(() => { throw new SafeError('Could not prepare Camoucat for this profile. Retry the command.'); });
  const device = { build, executable: executablePath,
    env: Object.fromEntries(Object.entries(env).filter(([key]) => !Object.hasOwn(base, key))) };
  const staging = filename + '.abww';
  await writeFile(staging, JSON.stringify(device), { mode: 0o600 });
  await rename(staging, filename);
  return device;
}

function requestQuit(endpoint) {
  const socket = new WebSocket(endpoint);
  const send = (id, method, params) => socket.send(JSON.stringify({ id, method, params }));
  socket.onopen = () => send(1, 'session.new', { capabilities: {} });
  socket.onmessage = ({ data }) => { if (JSON.parse(data).id === 1) send(2, 'browser.close', {}); };
}

export async function launchCamoucat(profilePath) {
  const build = await installedBuild();
  if (!build) throw new SafeError('Camoucat is not installed. Run abww setup.');
  await privateDir(profilePath);
  const { executable, env } = await profileDevice(profilePath, build);
  const data = join(profilePath, 'camoucat');
  await privateDir(data);
  // Detached, so that Ctrl-C in abww serve does not kill the browser before it saves its cookies.
  const child = spawn(executable, ['--headless', '--no-remote', '--profile', data,
    '--remote-debugging-port', '0', 'about:blank'], {
    detached: true, env: { ...childEnv(), ...env }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = new Promise((done) => {
    child.once('exit', () => done());
    child.once('error', () => done());
  });
  const listening = new Promise((found) => {
    createInterface({ input: child.stderr }).on('line', (line) => {
      const address = /^WebDriver BiDi listening on (ws:\/\/127\.0\.0\.1:\d+)$/.exec(line)?.[1];
      if (address) found(address + '/session');
    });
  });
  const endpoint = await Promise.race([listening, exited, delay(30_000, undefined, { ref: false })]);
  if (!endpoint) {
    child.kill('SIGKILL');
    throw new SafeError('Camoucat did not start. Quit any other Camoucat process that uses this profile, then retry.');
  }

  return {
    endpoint,
    running: () => child.exitCode === null && child.signalCode === null,
    // agent-browser only detaches from a browser it did not start, and a signal would lose unsaved cookies.
    async close() {
      requestQuit(endpoint);
      await Promise.race([exited, delay(10_000, undefined, { ref: false })]);
      child.kill('SIGKILL');
      await exited;
    },
  };
}
