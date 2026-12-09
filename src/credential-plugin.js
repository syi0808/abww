import { callSocket } from './rpc.js';

const protocol = 'agent-browser.plugin.v1';
let reply = { protocol, success: false };
try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const input = JSON.parse(Buffer.concat(chunks));
  if (input.protocol === protocol && input.type === 'credential.resolve' && input.capability === 'credential.read') {
    const credential = await callSocket(process.argv[2], input.request, 9000);
    reply = { protocol, success: true, credential };
  }
} catch {
  // The parent receives only a generic failure, not vault or IPC diagnostics.
}
process.stdout.write(JSON.stringify(reply));
