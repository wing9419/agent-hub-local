// Request safety for the local dashboard server.
// The server only listens on loopback, but any web page open in a browser can still try to reach it.
// These checks stop that (cross-site requests and DNS rebinding) while leaving local scripts alone.

export class RequestRejected extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function allowedHosts(port) {
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (Number(port) === 80) hosts.push('127.0.0.1', 'localhost');
  return hosts;
}

function hasBody(req) {
  const len = req.headers['content-length'];
  return req.headers['transfer-encoding'] !== undefined || (len !== undefined && Number(len) !== 0);
}

function isTopLevelPageOpen(req) {
  // Clicking a link to the dashboard from another site only shows the page. It cannot read or change anything.
  const pathOnly = String(req.url || '/').split('?')[0];
  return req.method === 'GET' && pathOnly === '/' &&
    req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document';
}

export function assertSafeRequest(req, port) {
  const hosts = allowedHosts(port);
  const host = String(req.headers.host || '').trim().toLowerCase();
  if (!hosts.includes(host)) {
    throw new RequestRejected(403, 'bad_host', `Request refused: open the hub at http://127.0.0.1:${port}.`);
  }

  const origin = req.headers.origin;
  if (origin !== undefined && !hosts.some((h) => String(origin).toLowerCase() === `http://${h}`)) {
    throw new RequestRejected(403, 'bad_origin', 'Request refused: it came from another website.');
  }

  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none' && !isTopLevelPageOpen(req)) {
    throw new RequestRejected(403, 'cross_site', 'Request refused: it came from another website.');
  }

  if (hasBody(req)) {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') {
      throw new RequestRejected(415, 'json_required', 'Send the request body as Content-Type: application/json.');
    }
  }
}

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  // The page may only run its own script file. Text from agents can never become code.
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
