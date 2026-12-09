import { createServer, request } from 'node:http';
import { SafeError } from './config.js';

export class WorkerUnavailable extends SafeError {}

function send(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
}

async function jsonBody(message, limit = 64_000) {
  const chunks = [];
  let count = 0;
  for await (const chunk of message) {
    count += chunk.length;
    if (count > limit) throw new SafeError('Message is too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

export async function listen(socketPath, handle) {
  const server = createServer(async (message, response) => {
    if (message.method !== 'POST' || message.url !== '/') {
      send(response, 404, { error: 'Invalid request.' });
      return;
    }
    try {
      send(response, 200, await handle(await jsonBody(message)));
    } catch (error) {
      send(response, 400, { error: error instanceof SafeError ? error.message : 'Operation failed.' });
    }
  });
  await new Promise((ready, fail) => {
    server.once('error', fail);
    server.listen(socketPath, ready);
  });
  return async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  };
}

export function callSocket(socketPath, params, timeout = 120_000) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(params);
    const connection = request({
      socketPath, path: '/', method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    }, async (response) => {
      try {
        const data = await jsonBody(response, 250_000);
        if (response.statusCode !== 200) throw new SafeError(data.error || 'Operation failed.');
        resolve(data);
      } catch (error) {
        reject(error instanceof SafeError ? error : new SafeError('Invalid worker response.'));
      }
    });
    let connected = false;
    connection.once('socket', (socket) => {
      if (socket.connecting) socket.once('connect', () => { connected = true; });
      else connected = true;
    });
    connection.setTimeout(timeout, () => connection.destroy());
    connection.once('error', (error) => {
      if (!connected && ['ENOENT', 'ECONNREFUSED'].includes(error.code)) {
        reject(new WorkerUnavailable('The abww worker is not running.'));
      } else {
        reject(new SafeError('The worker connection was interrupted. A command already sent was not retried.'));
      }
    });
    connection.end(payload);
  });
}
