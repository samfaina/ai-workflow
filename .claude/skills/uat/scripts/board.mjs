// The UAT board's HTTP server: a static page and the JSON endpoints it calls,
// on the loopback address only. run.mjs gives it the state to serve; this
// module knows nothing of UAT beyond that.
//
//   GET /            the page, board.html
//   GET /api/state   the state of UAT, as run.mjs derives it
//
// Every other path is a 404 and every other method a 405, both as JSON. A
// request whose Host is not the loopback address is refused, so a page on
// another site cannot read the board through a name that resolves to it.

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Refused } from './refused.mjs';

export const HOST = '127.0.0.1';
const page = join(dirname(fileURLToPath(import.meta.url)), 'board.html');

function send(response, status, type, body) {
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(body);
}

const sendJson = (response, status, value) => send(response, status, 'application/json; charset=utf-8', `${JSON.stringify(value)}\n`);

// The routes: each path and what a GET of it sends.
function routes(readState) {
  return {
    '/': (response) => send(response, 200, 'text/html; charset=utf-8', readFileSync(page)),
    '/api/state': (response) => sendJson(response, 200, readState()),
  };
}

const loopbackHost = (host, port) => [`${HOST}:${port}`, `localhost:${port}`].includes(host ?? '');

// Serves the board on `port`, 0 for a free one, and resolves with its address
// once it listens. `readState` is called for each read of the state. An error
// it throws is sent as a 500 with its message, and one that is not a Refused
// is logged too, with its stack.
export function serveBoard({ port, readState }) {
  const table = routes(readState);
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url ?? '/', `http://${HOST}`);
    if (!loopbackHost(request.headers.host, server.address().port)) return sendJson(response, 403, { status: 'refused', message: 'the board answers only on the loopback address' });
    const route = table[pathname];
    if (!route) return sendJson(response, 404, { status: 'refused', message: `no ${pathname} on the board` });
    if (request.method !== 'GET') return sendJson(response, 405, { status: 'refused', message: `the board is read-only: ${request.method} ${pathname}` });
    try {
      route(response);
    } catch (error) {
      if (!(error instanceof Refused)) process.stderr.write(`${error.stack}\n`);
      sendJson(response, 500, { status: 'refused', message: error.message });
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', (error) => reject(new Refused(`the board cannot listen on ${HOST}:${port}: ${error.code ?? error.message}`)));
    server.listen(port, HOST, () => resolve(`http://${HOST}:${server.address().port}/`));
  });
}
