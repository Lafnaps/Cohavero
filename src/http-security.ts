import type http from 'node:http';
import {timingSafeEqual} from 'node:crypto';
import type {Config} from './config.ts';

export interface ParsedHostHeader {
  raw: string;
  hostname: string;
  port: string | null;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const BROWSER_ORIGIN_HINT_HEADERS = [
  'origin',
  'referer',
  'sec-fetch-site',
  'sec-fetch-dest',
] as const;

const PROXY_FORWARD_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip'] as const;

const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i;
const IPV6_LITERAL_RE = /^\[[0-9a-f:.]+\]$/i;

export const isLoopbackAddress = (address?: string | null): boolean =>
  address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '::1' || lower === '[::1]';
}

export function firstHeaderValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return String(value[0] || '').trim();
  return typeof value === 'string' ? value.trim() : '';
}

export function hasProxyForwardHeaders(req: Pick<http.IncomingMessage, 'headers'>): boolean {
  const headers = req.headers || {};
  return PROXY_FORWARD_HEADERS.some((name) => firstHeaderValue(headers[name]).length > 0);
}

/**
 * Strictly verify that a request arrived directly over loopback without any reverse-proxy forwarding headers.
 * Prevents external clients behind a local reverse proxy (127.0.0.1) from invoking /internal/* endpoints.
 */
export function isDirectLoopback(req: Pick<http.IncomingMessage, 'socket' | 'headers'>): boolean {
  return isLoopbackAddress(req.socket?.remoteAddress) && !hasProxyForwardHeaders(req);
}

/**
 * Strictly validate an HTTP Host / X-Forwarded-Host header value before passing it to `new URL()`.
 * Rejects control chars, whitespace, userinfo (`@`), paths (`/`, `\`), query/hash, or invalid ports.
 */
export function parseValidatedHostHeader(rawValue: string | string[] | undefined): ParsedHostHeader | null {
  const raw = firstHeaderValue(rawValue);
  if (!raw || raw.length > 255 || /[\s\x00-\x1f\x7f@/?#\\,]/.test(raw)) return null;

  let hostname: string;
  let port: string | null = null;

  if (raw.startsWith('[')) {
    const close = raw.indexOf(']');
    if (close < 2) return null;
    hostname = raw.slice(0, close + 1);
    if (!IPV6_LITERAL_RE.test(hostname)) return null;
    const rest = raw.slice(close + 1);
    if (rest) {
      if (!rest.startsWith(':')) return null;
      port = rest.slice(1);
    }
  } else {
    const colon = raw.lastIndexOf(':');
    if (colon >= 0) {
      if (raw.indexOf(':') !== colon) return null; // unbracketed IPv6 is invalid in Host
      hostname = raw.slice(0, colon);
      port = raw.slice(colon + 1);
    } else {
      hostname = raw;
    }
    if (!IPV4_RE.test(hostname) && !HOSTNAME_RE.test(hostname)) return null;
  }

  if (port !== null) {
    if (!/^\d{1,5}$/.test(port)) return null;
    const num = Number(port);
    if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  }

  return {raw, hostname, port};
}

export function isAllowedHost(parsed: ParsedHostHeader, allowedHosts?: readonly string[]): boolean {
  if (!allowedHosts || allowedHosts.length === 0) return true;
  const rawLower = parsed.raw.toLowerCase();
  const hostLower = parsed.hostname.toLowerCase().replace(/\.$/, '');
  return allowedHosts.some((entry) => {
    const clean = entry.trim().toLowerCase().replace(/\.$/, '');
    return clean.length > 0 && (clean === rawLower || clean === hostLower);
  });
}

export function resolveExternalOrigin(
  req: Pick<http.IncomingMessage, 'headers' | 'socket'>,
  opts: {isTls: boolean; trustProxy: boolean; validatedHost: ParsedHostHeader},
): {proto: 'http' | 'https'; host: string; expectedOrigin: string} | null {
  const trusted = opts.trustProxy && isLoopbackAddress(req.socket?.remoteAddress);
  let proto: 'http' | 'https' = opts.isTls ? 'https' : 'http';
  let host = opts.validatedHost.raw;

  if (trusted) {
    const rawProto = firstHeaderValue(req.headers?.['x-forwarded-proto']).split(',')[0]?.trim().toLowerCase();
    if (rawProto) {
      if (rawProto !== 'http' && rawProto !== 'https') return null;
      proto = rawProto;
    }
    const rawFwdHost = firstHeaderValue(req.headers?.['x-forwarded-host']).split(',')[0]?.trim();
    if (rawFwdHost) {
      const parsedFwd = parseValidatedHostHeader(rawFwdHost);
      if (!parsedFwd) return null;
      host = parsedFwd.raw;
    }
  }

  return {proto, host, expectedOrigin: `${proto}://${host}`};
}

export type SecurityCheckResult =
  | {ok: true; host: ParsedHostHeader; expectedOrigin: string; effectiveProto: 'http' | 'https'}
  | {ok: false; status: number; error: string; code: string};

/**
 * Web-tier request security gate (`web.ts`):
 * - Validates Host syntax before URL construction and enforces optional `allowedHosts` (anti-DNS-rebinding).
 * - Resolves external scheme/host when behind a trusted loopback reverse proxy (`trustProxy: true`),
 *   preventing HTTP->HTTPS downgrade and proxy `403 Origin mismatch`.
 * - Rejects mismatched `Origin`, cross-site `Sec-Fetch-Site` on `/api/*`/`/internal/*`/mutations,
 *   and `Sec-Fetch-Mode: no-cors` on mutations.
 */
export function checkWebRequestSecurity(
  req: Pick<http.IncomingMessage, 'headers' | 'socket' | 'method' | 'url'>,
  opts: {isTls: boolean; trustProxy: boolean; allowedHosts?: readonly string[]},
): SecurityCheckResult {
  const host = parseValidatedHostHeader(req.headers?.host);
  if (!host) {
    return {ok: false, status: 400, error: 'Invalid Host header', code: 'INVALID_HOST'};
  }
  const external = resolveExternalOrigin(req, {
    isTls: opts.isTls,
    trustProxy: opts.trustProxy,
    validatedHost: host,
  });
  if (!external) {
    return {ok: false, status: 400, error: 'Invalid proxy forwarding headers', code: 'INVALID_FORWARDED_HEADER'};
  }
  const externalHost = parseValidatedHostHeader(external.host);
  if (!externalHost) {
    return {ok: false, status: 400, error: 'Invalid proxy forwarding headers', code: 'INVALID_FORWARDED_HEADER'};
  }
  if (opts.allowedHosts && opts.allowedHosts.length > 0) {
    if (!isAllowedHost(externalHost, opts.allowedHosts)) {
      return {ok: false, status: 403, error: 'Host not allowed', code: 'HOST_NOT_ALLOWED'};
    }
    if (
      externalHost.raw.toLowerCase() !== host.raw.toLowerCase() &&
      !isAllowedHost(host, opts.allowedHosts) &&
      !isLoopbackHostname(host.hostname)
    ) {
      return {ok: false, status: 403, error: 'Host not allowed', code: 'HOST_NOT_ALLOWED'};
    }
  }

  const method = (req.method || 'GET').toUpperCase();
  const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  const rawUrl = req.url || '/';
  const pathname = rawUrl.split('?')[0] || '/';
  const isProtectedPath = pathname.startsWith('/api/') || pathname.startsWith('/internal/');

  const origin = firstHeaderValue(req.headers?.origin);
  if (origin && origin !== external.expectedOrigin) {
    return {ok: false, status: 403, error: 'Origin mismatch', code: 'ORIGIN_MISMATCH'};
  }

  const fetchSite = firstHeaderValue(req.headers?.['sec-fetch-site']).toLowerCase();
  if (fetchSite === 'cross-site' && (isProtectedPath || isMutation)) {
    return {ok: false, status: 403, error: 'Cross-site request forbidden', code: 'CROSS_SITE_FORBIDDEN'};
  }

  const fetchMode = firstHeaderValue(req.headers?.['sec-fetch-mode']).toLowerCase();
  if (isMutation && fetchMode === 'no-cors') {
    return {ok: false, status: 403, error: 'Disallowed browser request mode', code: 'NO_CORS_MUTATION_FORBIDDEN'};
  }

  return {ok: true, host, expectedOrigin: external.expectedOrigin, effectiveProto: external.proto};
}

/**
 * Manager-tier loopback security gate (`manager.ts` on `127.0.0.1:47831`):
 * - Rejects non-loopback or invalid `Host` (blocks DNS rebinding directly to manager).
 * - Rejects ANY direct `Origin` header (browsers must go through `web.ts`, which validates `Origin` and strips it).
 * - Rejects `Sec-Fetch-Site: cross-site` and mutating `Sec-Fetch-Mode: no-cors` (blocks localhost CSRF).
 */
export function checkManagerRequestSecurity(
  req: Pick<http.IncomingMessage, 'headers' | 'socket' | 'method'>,
): {ok: true} | {ok: false; status: number; error: string; code: string} {
  const host = parseValidatedHostHeader(req.headers?.host);
  if (!host || !isLoopbackHostname(host.hostname)) {
    return {
      ok: false,
      status: 403,
      error: 'Direct manager access is only allowed from a loopback address',
      code: 'MANAGER_HOST_FORBIDDEN',
    };
  }
  const origin = firstHeaderValue(req.headers?.origin);
  if (origin) {
    return {
      ok: false,
      status: 403,
      error: 'Direct browser requests with an Origin header to manager are forbidden',
      code: 'MANAGER_ORIGIN_FORBIDDEN',
    };
  }
  const fetchSite = firstHeaderValue(req.headers?.['sec-fetch-site']).toLowerCase();
  if (fetchSite === 'cross-site') {
    return {
      ok: false,
      status: 403,
      error: 'Cross-site request to manager is forbidden',
      code: 'CROSS_SITE_FORBIDDEN',
    };
  }
  const method = (req.method || 'GET').toUpperCase();
  const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  const fetchMode = firstHeaderValue(req.headers?.['sec-fetch-mode']).toLowerCase();
  if (isMutation && fetchMode === 'no-cors') {
    return {
      ok: false,
      status: 403,
      error: 'Disallowed browser request mode to manager',
      code: 'NO_CORS_MUTATION_FORBIDDEN',
    };
  }
  return {ok: true};
}

/**
 * Reject CORS-simple browser form/text Content-Types on JSON API endpoints (CSRF defense-in-depth).
 * Preserves CLI/test clients that omit Content-Type or use Node `fetch()` default without browser headers.
 */
export function assertJsonBodyContentType(req: Pick<http.IncomingMessage, 'headers'>): void {
  const headers = req?.headers;
  if (!headers) return;
  const rawCt = firstHeaderValue(headers['content-type']);
  if (!rawCt) return;
  const mediaType = rawCt.split(';')[0]!.trim().toLowerCase();
  if (mediaType === 'application/json' || /^application\/[a-z0-9.+-]+\+json$/i.test(mediaType)) {
    return;
  }
  if (mediaType === 'application/x-www-form-urlencoded' || mediaType === 'multipart/form-data') {
    throw Object.assign(new Error('JSON API requires Content-Type: application/json'), {
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      notAccepted: true,
    });
  }
  const fetchMode = firstHeaderValue(headers['sec-fetch-mode']).toLowerCase();
  const hasBrowserHint =
    BROWSER_ORIGIN_HINT_HEADERS.some((h) => firstHeaderValue(headers[h]).length > 0) ||
    fetchMode === 'no-cors' ||
    fetchMode === 'navigate';
  if (hasBrowserHint) {
    throw Object.assign(new Error('JSON API requires Content-Type: application/json'), {
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      notAccepted: true,
    });
  }
}

/**
 * Strip RFC 9110 hop-by-hop headers (plus any headers named in `Connection`) for HTTP/2 reverse-proxy safety.
 */
export function stripHopByHopHeaders(
  headers: http.IncomingHttpHeaders,
  extraStrip: readonly string[] = [],
): Record<string, string | string[]> {
  const dynamicStrip = new Set<string>(HOP_BY_HOP_HEADERS);
  for (const name of extraStrip) dynamicStrip.add(name.toLowerCase());

  const connVal = headers.connection;
  const connText = Array.isArray(connVal) ? connVal.join(',') : String(connVal || '');
  for (const token of connText.split(',')) {
    const clean = token.trim().toLowerCase();
    if (clean) dynamicStrip.add(clean);
  }

  const out: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (dynamicStrip.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
}

export function webSecurityHeaders(opts: {
  isHtml: boolean;
  isTls: boolean;
  previewFrameSrc?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  };
  if (opts.isHtml) {
    const frameSrc = opts.previewFrameSrc ? opts.previewFrameSrc : "'none'";
    headers['Content-Security-Policy'] =
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; manifest-src 'self'; frame-src ${frameSrc}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`;
  }
  if (opts.isTls) {
    headers['Strict-Transport-Security'] = 'max-age=31536000';
  }
  return headers;
}

export function verifyTaskProxyToken(
  req: Pick<http.IncomingMessage, 'headers'>,
  expectedToken?: string,
): void {
  if (!expectedToken) return;
  const provided = firstHeaderValue(req.headers?.['x-aw-task-token']);
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw Object.assign(new Error('Invalid internal task token'), {
      status: 403,
      code: 'TASK_TOKEN_INVALID',
      notAccepted: true,
    });
  }
}

/**
 * Fail-closed validation of native TLS configuration: configuring only one of `tlsCert` or `tlsKey`
 * must throw at startup instead of silently serving plaintext HTTP while logging `tls: true`.
 */
export function validateTlsPair(cfg: Pick<Config, 'tlsCert' | 'tlsKey'>): boolean {
  const hasCert = typeof cfg.tlsCert === 'string' && cfg.tlsCert.trim().length > 0;
  const hasKey = typeof cfg.tlsKey === 'string' && cfg.tlsKey.trim().length > 0;
  if (hasCert !== hasKey) {
    throw new Error('Incomplete TLS configuration: both tlsCert and tlsKey must be specified');
  }
  return hasCert && hasKey;
}
