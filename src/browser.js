import { randomBytes } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SafeError, findNamed, httpsUrl, pageKey, privateDir } from './config.js';
import { bundledBin, bunOptions, childEnv, execute } from './process.js';

export const selectors = {
  username: 'input[autocomplete="username"],input[type="email"],input[name="username"]',
  password: 'input[type="password"]',
  submit: 'button[type="submit"],input[type="submit"],button:not([type])',
};

const pluginPath = fileURLToPath(new URL('./credential-plugin.js', import.meta.url));
const authProvider = 'abww-vault';

async function prepareProfile(path) {
  const profile = join(path, 'Default');
  await privateDir(profile);
  const filename = join(profile, 'Preferences');
  let preferences = {};
  try {
    preferences = JSON.parse(await readFile(filename, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  preferences.credentials_enable_service = false;
  preferences.profile = { ...preferences.profile, password_manager_enabled: false };
  const staging = filename + '.abww';
  await writeFile(staging, JSON.stringify(preferences), { mode: 0o600 });
  await rename(staging, filename);
}

function verifyForm({ fields, origin }) {
  const one = (selector) => {
    const nodes = document.querySelectorAll(selector);
    return nodes.length === 1 ? nodes[0] : null;
  };
  const user = one(fields.username);
  const password = one(fields.password);
  const submit = one(fields.submit);
  const form = password?.form;
  return Boolean(
    form && user?.form === form && submit?.form === form && password.type === 'password' &&
    ['email', 'text'].includes(user.type) && submit.type === 'submit' &&
    (submit.getAttribute('formmethod') || form.method).toLowerCase() === 'post' &&
    new URL(submit.getAttribute('formaction') || form.action, location.href).origin === origin,
  );
}

export async function createBrowser(config, runtime, credentialSocket, profilesDir) {
  const binary = await bundledBin('agent-browser');
  const jsonPath = join(runtime, 'agent-browser.json');
  await writeFile(jsonPath, JSON.stringify({
    noWebmcp: true,
    observe: false,
    plugins: [{ name: authProvider, command: process.execPath, args: [...bunOptions, pluginPath, credentialSocket],
      capabilities: ['credential.read'] }],
  }), { mode: 0o600 });
  const env = childEnv({ AGENT_BROWSER_SOCKET_DIR: runtime, AGENT_BROWSER_NO_WEBCMCP: '1' });
  const sessions = new Set();

  async function run(profile, argv) {
    const profilePath = join(profilesDir, profile);
    if (!sessions.has(profile)) {
      if (argv[0] === 'close') return {};
      await privateDir(profilePath);
      await prepareProfile(profilePath);
    }
    const args = ['--config', jsonPath, '--json', '--session', profile, '--profile', profilePath];
    if (config.chromium) args.push('--executable-path', config.chromium);
    sessions.add(profile);
    let output;
    try {
      output = JSON.parse(await execute(binary, [...args, ...argv], { env }));
    } catch {
      throw new SafeError('Browser command failed.');
    }
    if (output.success !== true) throw new SafeError('Browser command failed.');
    if (argv[0] === 'close') sessions.delete(profile);
    return output.data;
  }

  async function closeAll() {
    await Promise.allSettled([...sessions].map((profile) => run(profile, ['close'])));
  }

  return { run, closeAll };
}

function secretForms(value) {
  return [...new Set([value, value.normalize('NFC')])].flatMap((text) => {
    const html = text.replace(/[&<>"']/g, (character) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[character]);
    const url = encodeURIComponent(text.toWellFormed());
    const form = new URLSearchParams({ v: text }).toString().slice(2);
    const lowercaseEscapes = (encoded) => encoded.replace(/%[A-F0-9]{2}/g, (pair) => pair.toLowerCase());
    return [text, html, url, lowercaseEscapes(url), form, lowercaseEscapes(form), JSON.stringify(text).slice(1, -1)];
  });
}

export function redact(raw, values, identity = []) {
  if (typeof raw !== 'string') throw new SafeError('Unexpected page output.');
  let output = raw.normalize('NFC');
  const sensitive = new Set(values.flatMap(secretForms).filter(Boolean));
  for (const value of [...sensitive].sort((left, right) => right.length - left.length)) {
    output = output.replaceAll(value, '[REDACTED]');
  }
  for (const value of identity.filter(Boolean).sort((left, right) => right.length - left.length)) {
    output = output.replaceAll(value.normalize('NFC'), '[REDACTED]');
  }
  const decoded = output.replace(/(?:%[A-Fa-f0-9]{2})+/g, (encoded) => {
    try { return decodeURIComponent(encoded); } catch { return encoded; }
  }).normalize('NFC');
  if ([...sensitive].some((value) => output.includes(value) || decoded.includes(value))) {
    throw new SafeError('Page output withheld.');
  }
  return output.slice(0, 30_000);
}

function argText(value) {
  if (typeof value !== 'string' || value.length > 4000 || value.startsWith('-') || value.includes('\0')) {
    throw new SafeError('Invalid text argument.');
  }
  return value;
}

function elementSelector(value) {
  const selector = argText(value);
  if (!selector.trim() || (selector.startsWith('@') && !/^@e[1-9][0-9]{0,8}$/.test(selector))) {
    throw new SafeError('Use a CSS selector or an element reference from abww snapshot.');
  }
  return selector;
}

function snapshotArgs({ interactive, compact, depth, selector }) {
  const args = ['snapshot'];
  if (interactive === true) args.push('--interactive');
  if (compact === true) args.push('--compact');
  if (depth !== undefined) {
    if (typeof depth !== 'string' || !/^\d+$/.test(depth) || !Number.isSafeInteger(Number(depth))) {
      throw new SafeError('Snapshot depth must be a nonnegative integer.');
    }
    args.push('--depth', depth);
  }
  if (selector !== undefined) args.push('--selector', elementSelector(selector));
  return args;
}

export function makeController(config, vault, browser) {
  const inspected = new Set();
  const filters = new Map();
  const quarantined = new Set();
  let grant;

  async function addCredential(account) {
    const credential = await vault.get(account.item);
    const origin = httpsUrl(account.loginUrl).origin;
    if (!credential.uris.some((uri) => {
      try { return httpsUrl(uri).origin === origin; } catch { return false; }
    })) {
      throw new SafeError('The login origin is not registered on the vault item.');
    }
    if (!filters.has(account.profile)) filters.set(account.profile, { passwords: new Set(), identities: new Set() });
    const { passwords, identities } = filters.get(account.profile);
    passwords.add(credential.password);
    for (const value of [credential.username, credential.name, credential.id, ...(account.mask ?? [])]) {
      if (typeof value === 'string' && value) identities.add(value);
    }
    return credential;
  }

  async function filterPage(profile, accounts, raw) {
    if (!inspected.has(profile)) {
      for (const account of accounts) await addCredential(account);
      inspected.add(profile);
    }
    const values = filters.get(profile);
    return redact(raw, [...(values?.passwords ?? [])],
      config.maskIdentities ? [...(values?.identities ?? [])] : []);
  }

  function registeredLogins(current, accounts) {
    return accounts.filter(({ loginUrl }) => pageKey(httpsUrl(loginUrl)) === pageKey(current));
  }

  async function ensurePage(run, allowed, accounts) {
    const current = httpsUrl((await run(['get', 'url'])).url);
    if (!allowed.has(current.origin)) {
      throw new SafeError('The current page is not available to the agent.');
    }
    if (registeredLogins(current, accounts).length) {
      throw new SafeError('This page requires sign-in. Use abww auth login with a registered account alias.');
    }
  }

  async function login(account, run) {
    await vault.sync();
    const credential = await addCredential(account);
    const url = httpsUrl(account.loginUrl);
    const success = httpsUrl(account.successUrl);
    quarantined.add(account.profile);
    try {
      await run(['open', url.href]);
      const current = httpsUrl((await run(['get', 'url'])).url);
      if (pageKey(current) !== pageKey(url)) throw new SafeError('Unexpected login page.');
      const fields = { ...selectors, ...account.fields };
      const formCheck = '(' + verifyForm.toString() + ')(' + JSON.stringify({ fields, origin: url.origin }) + ')';
      if ((await run(['eval', formCheck])).result !== true) {
        throw new SafeError('Login requires one identifiable, same-origin HTTPS POST form.');
      }
      const token = randomBytes(32).toString('hex');
      grant = { token, profile: account.profile, url: url.href, credential };
      try {
        await run(['auth', 'login', account.profile, '--credential-provider', authProvider,
          '--item', token, '--no-navigate', '--url', url.href,
          '--username-selector', fields.username, '--password-selector', fields.password,
          '--submit-selector', fields.submit]);
        if (grant) throw new SafeError('The browser did not consume the credential.');
      } finally {
        grant = undefined;
      }

      for (let attempt = 0; attempt < 20; attempt += 1) {
        const currentPage = httpsUrl((await run(['get', 'url'])).url);
        if (currentPage.origin !== success.origin) throw new SafeError('Login left its registered origin.');
        if (pageKey(currentPage) === pageKey(success)) {
          const visible = !fields.success || (await run(['is', 'visible', fields.success])).visible === true;
          if (visible) {
            quarantined.delete(account.profile);
            return { status: 'ok' };
          }
        }
        await delay(250);
      }
      throw new SafeError('The site did not reach the registered post-login page.');
    } catch (error) {
      try {
        await run(['close']);
        quarantined.delete(account.profile);
      } catch {
        // Do not expose the browser if the login page could not be closed.
      }
      throw error;
    }
  }

  function takeCredential({ profileName, itemRef, url } = {}) {
    if (!grant || itemRef !== grant.token || profileName !== grant.profile || url !== grant.url) {
      throw new SafeError('Credential request denied.');
    }
    const { username, password } = grant.credential;
    grant = undefined;
    return { username, password };
  }

  async function handle(request = {}) {
    const { action, profile, account, url, element, text } = request;
    const settings = findNamed(config.profiles, profile, 'profile');
    const accounts = Object.values(config.accounts).filter((entry) => entry.profile === profile);
    const allowed = new Set([...settings.allow, ...accounts.map((entry) => httpsUrl(entry.loginUrl).origin)]);
    const run = (args) => browser.run(profile, args);
    if (quarantined.has(profile) && action !== 'close' && action !== 'login') {
      throw new SafeError('Close the browser or retry the registered login.');
    }
    switch (action) {
      case 'login': {
        const entry = findNamed(config.accounts, account, 'account');
        if (entry.profile !== profile) throw new SafeError('Account is not bound to this profile.');
        return login(entry, run);
      }
      case 'open': {
        const target = httpsUrl(url);
        if (!allowed.has(target.origin) || registeredLogins(target, accounts).length) {
          throw new SafeError('Use a registered origin and abww auth login for login pages.');
        }
        await run(['open', target.href]);
        const landed = httpsUrl((await run(['get', 'url'])).url);
        const logins = landed.origin === target.origin ? registeredLogins(landed, accounts) : [];
        if (logins.length === 1) {
          await login(logins[0], run);
          if (pageKey(httpsUrl(logins[0].successUrl)) !== pageKey(target) || target.search || target.hash) {
            await run(['open', target.href]);
          }
        }
        await ensurePage(run, allowed, accounts);
        return { status: 'ok' };
      }
      case 'snapshot':
      case 'get_text': {
        await ensurePage(run, allowed, accounts);
        const key = action === 'snapshot' ? 'snapshot' : 'text';
        const args = action === 'snapshot' ? snapshotArgs(request) : ['get', 'text', elementSelector(element)];
        const result = await run(args);
        await ensurePage(run, allowed, accounts);
        return { [key]: await filterPage(profile, accounts, result[key]) };
      }
      case 'click':
      case 'fill': {
        await ensurePage(run, allowed, accounts);
        const target = elementSelector(element);
        if (action === 'fill') {
          const type = await run(['get', 'attr', target, 'type']);
          if (type.value?.toLowerCase() === 'password') throw new SafeError('Password fields require abww auth login.');
          await run(['fill', target, argText(text)]);
        } else {
          await run(['click', target]);
        }
        return { status: 'ok' };
      }
      case 'close':
        await run(['close']);
        quarantined.delete(profile);
        return { status: 'ok' };
      default:
        throw new SafeError('Unsupported browser action.');
    }
  }

  return { handle, takeCredential };
}
