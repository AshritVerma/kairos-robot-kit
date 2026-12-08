/**
 * Who may reach the brain.
 *
 * - Where it listens. KAIROS_HOST, by default 127.0.0.1: this computer only.
 *   0.0.0.0 opens it to the network (a bridge or a phone on another device).
 * - A token. With KAIROS_TOKEN set, the session WebSocket and every /api route
 *   except /api/health need it, as `Authorization: Bearer <token>` or as
 *   `?token=<token>` in the address.
 * - Other websites. A browser says which site a request comes from (its
 *   Origin). A request from another site than the one the brain served is
 *   refused, unless that site is listed in KAIROS_ALLOWED_ORIGINS. Without this,
 *   any page open in a browser on this computer could talk to the brain.
 *
 * Clients that are not browsers (the bridge, the evaluation tools, curl) send
 * no Origin and are held only to the token.
 */
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { NextFunction, Request, Response } from 'express';

export const DEFAULT_HOST = '127.0.0.1';

/** The address the server listens on. */
export function listenHost(): string {
  return process.env.KAIROS_HOST?.trim() || DEFAULT_HOST;
}

export function isLoopback(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h === '::1' || h === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/** The token clients must send, or null when none is set. */
export function accessToken(): string | null {
  return process.env.KAIROS_TOKEN?.trim() || null;
}

/** Sites other than the brain's own that may call it: origins such as https://kairos.example.org, or "*". */
export function allowedOrigins(): string[] {
  return (process.env.KAIROS_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/\/+$/, ''))
    .filter(Boolean);
}

/** Whether `origin` is one of KAIROS_ALLOWED_ORIGINS (for the CORS headers). */
export function originListed(origin: string | undefined): boolean {
  if (!origin) return false;
  const list = allowedOrigins();
  return list.includes('*') || list.includes(origin.toLowerCase().replace(/\/+$/, ''));
}

/**
 * Whether a request with this Origin, sent to this Host, may go on: no Origin
 * (not a browser's cross-site request), the brain's own page, or a listed site.
 */
export function originAllowed(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true;
  if (originListed(origin)) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false; // "null" (a sandboxed page, a file) or not an origin at all
  }
  return Boolean(host) && parsed.host.toLowerCase() === String(host).toLowerCase();
}

function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Whether the request carries the token (always true when none is set). */
export function tokenAccepted(authorization: string | undefined, queryToken: string | null | undefined): boolean {
  const expected = accessToken();
  if (!expected) return true;
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization ?? '')?.[1]?.trim();
  if (bearer && sameToken(bearer, expected)) return true;
  return Boolean(queryToken) && sameToken(String(queryToken), expected);
}

export type Refusal = { status: 401 | 403; error: string };

const OTHER_SITE: Refusal = {
  status: 403,
  error: 'This request comes from another website. List its origin in KAIROS_ALLOWED_ORIGINS to allow it (docs/setup.md).',
};
const NO_TOKEN: Refusal = {
  status: 401,
  error: 'This brain needs its token: send "Authorization: Bearer <token>" or add ?token=<token> (KAIROS_TOKEN, docs/setup.md).',
};

/** Why a request is refused, or null when it may go on. */
export function refusal(headers: IncomingMessage['headers'], queryToken: string | null | undefined): Refusal | null {
  const origin = typeof headers.origin === 'string' ? headers.origin : undefined;
  if (!originAllowed(origin, headers.host)) return OTHER_SITE;
  if (!tokenAccepted(headers.authorization, queryToken)) return NO_TOKEN;
  return null;
}

/** Express: guard every /api route except the liveness check. */
export function guardApi(req: Request, res: Response, next: NextFunction): void {
  if (!req.path.startsWith('/api/') || req.path === '/api/health') {
    next();
    return;
  }
  const queryToken = typeof req.query.token === 'string' ? req.query.token : null;
  const no = refusal(req.headers, queryToken);
  if (!no) {
    next();
    return;
  }
  if (no.status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
  res.status(no.status).json({ error: no.error });
}

/** Answer a refused WebSocket upgrade with a plain HTTP response and close. */
export function refuseUpgrade(socket: Duplex, no: Refusal): void {
  const body = JSON.stringify({ error: no.error });
  const reason = no.status === 401 ? 'Unauthorized' : 'Forbidden';
  socket.write(
    `HTTP/1.1 ${no.status} ${reason}\r\n` +
      (no.status === 401 ? 'WWW-Authenticate: Bearer\r\n' : '') +
      'Content-Type: application/json\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n\r\n' +
      body,
  );
  socket.destroy();
}

/** What the server says at start-up about who can reach it. */
export function describeAccess(port: number): string[] {
  const host = listenHost();
  const token = accessToken();
  const lines: string[] = [];
  if (isLoopback(host)) {
    lines.push(`Kairos server listening on port ${port} (${host} only: this computer; KAIROS_HOST=0.0.0.0 opens it to the network)`);
  } else {
    lines.push(`Kairos server listening on port ${port} (${host === '0.0.0.0' || host === '::' ? 'every network interface' : host})`);
    if (!token) {
      lines.push(
        '[Access] No KAIROS_TOKEN is set: whoever can reach this port can start sessions and change the readings. ' +
          'Set KAIROS_TOKEN (docs/setup.md), or keep the port published to this computer only.',
      );
    }
  }
  if (token) lines.push('[Access] A token is required for sessions and the /api routes (KAIROS_TOKEN).');
  const origins = allowedOrigins();
  if (origins.length) lines.push(`[Access] Other websites allowed to call the brain: ${origins.join(', ')}`);
  return lines;
}
