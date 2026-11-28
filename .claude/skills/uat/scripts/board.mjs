// The UAT board's HTTP server: a static page and the JSON endpoints it calls,
// on the loopback address only. run.mjs gives it the endpoints; this module
// knows nothing of UAT beyond them.
//
//   GET /     the page, board.html
//   <METHOD> <path>   each endpoint run.mjs gives, as JSON
//
// A GET endpoint is called with the request's query, as an object, and a POST
// one with its body, a JSON object. Each returns the JSON value to send, or
// throws: an error made with `refused` is sent with its status and message, a
// Refused with 500 for a GET and 409 for a POST, and any other error as a 500,
// logged with its stack. Every other path is a 404 and every other method a
// 405, both as JSON.
//
// A request whose Host is not the loopback address is refused, so a page on
// another site cannot reach the board through a name that resolves to it. A
// POST must carry its body as application/json, which no form can send and
// which another site's script cannot send without the board's leave, and an
// Origin other than the board's own is refused, so no other page starts a run.

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Refused } from './refused.mjs';

export const HOST = '127.0.0.1';
const page = join(dirname(fileURLToPath(import.meta.url)), 'board.html');
// More than any body the page sends.
const BODY_LIMIT = 64 * 1024;

// A refusal the board sends with the HTTP status `status`.
export function refused(status, message) {
  return Object.assign(new Refused(message), { status });
}

// Sends `body` as `type` with `status`, never cached nor sniffed as another type.
function send(response, status, type, body) {
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  response.end(body);
}

const sendJson = (response, status, value) => send(response, status, 'application/json; charset=utf-8', `${JSON.stringify(value)}\n`);

// The Host headers the board answers to, on its port `port`.
const loopbackHosts = (port) => [`${HOST}:${port}`, `localhost:${port}`];

// The body of a POST, as a JSON object.
function readBody(request) {
  return new Promise((resolve, reject) => {
    let text = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      text += chunk;
      if (text.length > BODY_LIMIT) {
        reject(refused(413, `the body is over ${BODY_LIMIT} bytes`));
        request.destroy();
      }
    });
    request.on('end', () => {
      let value;
      try {
        value = text.trim() === '' ? {} : JSON.parse(text);
      } catch {
        return reject(refused(400, 'the body is not JSON'));
      }
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return reject(refused(400, 'the body is not a JSON object'));
      return resolve(value);
    });
    request.on('error', reject);
  });
}

// Why a POST from `request` is refused, as a refusal, or null.
function postRefusal(request, port) {
  const type = (request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') return refused(415, 'the board takes a POST only as application/json');
  const origin = request.headers.origin;
  if (origin !== undefined && !loopbackHosts(port).map((host) => `http://${host}`).includes(origin)) {
    return refused(403, `the board takes a POST only from its own page, not from ${origin}`);
  }
  return null;
}

// Serves the board on `port`, 0 for a free one, and resolves with its address
// once it listens. `endpoints` maps each `<METHOD> <path>` to its function.
export function serveBoard({ port, endpoints }) {
  const server = createServer(async (request, response) => {
    const { pathname, searchParams } = new URL(request.url ?? '/', `http://${HOST}`);
    const { port: boardPort } = server.address();
    if (!loopbackHosts(boardPort).includes(request.headers.host ?? '')) return sendJson(response, 403, { status: 'refused', message: 'the board answers only on the loopback address' });
    if (pathname === '/') {
      if (request.method !== 'GET') return sendJson(response, 405, { status: 'refused', message: `the board takes no ${request.method} /` });
      return send(response, 200, 'text/html; charset=utf-8', readFileSync(page));
    }
    const methods = Object.keys(endpoints).filter((key) => key.endsWith(` ${pathname}`)).map((key) => key.split(' ')[0]);
    if (methods.length === 0) return sendJson(response, 404, { status: 'refused', message: `no ${pathname} on the board` });
    if (!methods.includes(request.method)) return sendJson(response, 405, { status: 'refused', message: `the board takes no ${request.method} ${pathname}: only ${methods.join(', ')}` });
    try {
      let input = Object.fromEntries(searchParams);
      if (request.method === 'POST') {
        const refusal = postRefusal(request, boardPort);
        if (refusal) throw refusal;
        input = await readBody(request);
      }
      sendJson(response, 200, await endpoints[`${request.method} ${pathname}`](input));
    } catch (error) {
      if (!(error instanceof Refused)) process.stderr.write(`${error.stack}\n`);
      const status = error.status ?? (error instanceof Refused && request.method !== 'GET' ? 409 : 500);
      sendJson(response, status, { status: 'refused', message: error.message });
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', (error) => reject(new Refused(`the board cannot listen on ${HOST}:${port}: ${error.code ?? error.message}`)));
    server.listen(port, HOST, () => resolve(`http://${HOST}:${server.address().port}/`));
  });
}
