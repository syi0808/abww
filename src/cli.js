import { parseArgs } from 'node:util';
import { SafeError, serviceSocket } from './config.js';
import { callSocket } from './rpc.js';

const options = {
  profile: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  interactive: { type: 'boolean', short: 'i' },
  compact: { type: 'boolean', short: 'c' },
  depth: { type: 'string', short: 'd' },
  selector: { type: 'string', short: 's' },
};

function browserRequest(values, [command, ...args]) {
  const request = { profile: values.profile ?? 'default' };
  const snapshotOptions = ['interactive', 'compact', 'depth', 'selector'];
  if (command !== 'snapshot' && snapshotOptions.some((key) => values[key] !== undefined)) {
    throw new SafeError('Snapshot options require the snapshot command.');
  }
  switch (command) {
    case 'open':
      if (args.length === 1) return { ...request, action: 'open', url: args[0] };
      break;
    case 'snapshot':
      if (args.length === 0) {
        const { interactive, compact, depth, selector } = values;
        return { ...request, action: 'snapshot', interactive, compact, depth, selector };
      }
      break;
    case 'get':
      if (args[0] === 'text' && args.length === 2) return { ...request, action: 'get_text', element: args[1] };
      break;
    case 'click':
      if (args.length === 1) return { ...request, action: 'click', element: args[0] };
      break;
    case 'fill':
      if (args.length === 2) return { ...request, action: 'fill', element: args[0], text: args[1] };
      break;
    case 'auth':
      if (args[0] === 'login' && args.length === 2) return { ...request, action: 'login', account: args[1] };
      break;
    case 'close':
      if (args.length === 0) return { ...request, action: 'close' };
      break;
    default:
      break;
  }
  throw new SafeError('Unsupported command or arguments. Run abww --help.');
}

export async function runBrowserCli(args, help) {
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true });
  } catch {
    throw new SafeError('Unsupported option or invalid flag value. Run abww --help.');
  }
  const { values, positionals } = parsed;
  if (values.help) {
    console.log(help);
    return;
  }
  try {
    const data = await callSocket(serviceSocket, browserRequest(values, positionals));
    if (values.json) console.log(JSON.stringify({ success: true, data, error: null }));
    else console.log(data.snapshot ?? data.text ?? JSON.stringify(data));
  } catch (error) {
    if (!values.json) throw error;
    const message = error instanceof SafeError ? error.message : 'Operation failed.';
    console.log(JSON.stringify({ success: false, data: null, error: message }));
    process.exitCode = 1;
  }
}
