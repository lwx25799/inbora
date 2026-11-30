import type { IncomingMessage, ServerResponse } from 'node:http';
import { ZodError } from 'zod';
import {
  authChangePasswordPayloadSchema,
  authLoginPayloadSchema,
  authRegisterPayloadSchema,
  normalizeUsername,
} from '../contracts/auth.js';
import {
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  maskIdentifier,
  verifyDummyPassword,
  verifyPassword,
} from './password.js';
import { SlidingWindowLimiter } from './rate-limit.js';
import { AuthServerStore, AuthStoreError } from './store.js';

const MAX_BODY_BYTES = 16 * 1024;
const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

export interface AuthHandlerOptions {
  store: AuthServerStore;
  sessionTtlMs?: number;
  trustProxy?: boolean;
  loginLimiter?: SlidingWindowLimiter;
  registerLimiter?: SlidingWindowLimiter;
}

class HttpPayloadError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function extractClientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(',')[0];
    if (first?.trim()) return first.trim();
  }
  return req.socket.remoteAddress ?? 'unknown';
}

function extractBearerToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (!auth) return null;
  const match = /^Bearer\s+([A-Za-z0-9_-]{20,256})$/u.exec(auth.trim());
  return match ? match[1]! : null;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.startsWith('application/json')) {
    throw new HttpPayloadError(415, 'INVALID_COMMAND');
  }
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new HttpPayloadError(413, 'AUTH_PAYLOAD_TOO_LARGE');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpPayloadError(413, 'AUTH_PAYLOAD_TOO_LARGE');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) throw new HttpPayloadError(400, 'INVALID_COMMAND');
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpPayloadError(400, 'INVALID_COMMAND');
  }
}

function mapZodErrorCode(error: ZodError): string {
  const first = error.issues[0];
  if (!first) return 'INVALID_COMMAND';
  if (first.message && /^[A-Z][A-Z0-9_]+$/u.test(first.message)) {
    return first.message;
  }
  return 'INVALID_COMMAND';
}

export function createAuthRequestHandler(options: AuthHandlerOptions) {
  const { store } = options;
  const sessionTtlMs = options.sessionTtlMs ?? 30 * 24 * 60 * 60 * 1000;
  const trustProxy = options.trustProxy ?? false;
  const loginIpLimiter = options.loginLimiter ?? new SlidingWindowLimiter(FIFTEEN_MINUTES_MS, 30);
  const loginAccountLimiter = new SlidingWindowLimiter(FIFTEEN_MINUTES_MS, 10);
  const registerLimiter = options.registerLimiter ?? new SlidingWindowLimiter(FIFTEEN_MINUTES_MS, 20);

  return async function handleAuthRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    const ip = extractClientIp(req, trustProxy);
    const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null;

    try {
      let path: string;
      try {
        path = new URL(rawUrl, 'http://127.0.0.1').pathname;
      } catch {
        throw new HttpPayloadError(400, 'INVALID_COMMAND');
      }
      if (method === 'GET' && path === '/api/v1/health') {
        sendJson(res, 200, { ok: true, service: 'inbora-auth', version: 1 });
        return;
      }

      if (method === 'POST' && path === '/api/v1/auth/register') {
        const ipLimit = registerLimiter.record(`reg:${ip}`);
        if (!ipLimit.allowed) {
          store.recordAudit({ event: 'REGISTER', ip, ok: false, reason: 'AUTH_RATE_LIMITED' });
          sendJson(res, 429, { ok: false, error: 'AUTH_RATE_LIMITED', retryAfterSec: ipLimit.retryAfterSec });
          return;
        }
        const parsed = authRegisterPayloadSchema.parse(await readJsonBody(req));
        const passwordHash = await hashPassword(parsed.password);
        const user = store.createUser({
          username: parsed.username,
          ...(parsed.email !== undefined ? { email: parsed.email } : {}),
          ...(parsed.phone !== undefined ? { phone: parsed.phone } : {}),
          passwordHash,
        });
        const token = generateSessionToken();
        const expiresAt = Date.now() + sessionTtlMs;
        store.createSession({
          userId: user.id,
          tokenHash: hashSessionToken(token),
          expiresAt,
          userAgent,
        });
        store.recordAudit({
          userId: user.id,
          event: 'REGISTER',
          identifierMasked: maskIdentifier(user.username),
          ip,
          ok: true,
        });
        sendJson(res, 201, { ok: true, user, accessToken: token, expiresAt });
        return;
      }

      if (method === 'POST' && path === '/api/v1/auth/login') {
        const parsed = authLoginPayloadSchema.parse(await readJsonBody(req));
        const normId = normalizeUsername(parsed.identifier).norm;
        const ipKey = `ip:${ip}`;
        const acctKey = `acct:${ip}:${normId}`;

        const ipCheck = loginIpLimiter.check(ipKey);
        const acctCheck = loginAccountLimiter.check(acctKey);
        if (!ipCheck.allowed || !acctCheck.allowed) {
          store.recordAudit({
            event: 'LOGIN',
            identifierMasked: maskIdentifier(parsed.identifier),
            ip,
            ok: false,
            reason: 'AUTH_RATE_LIMITED',
          });
          sendJson(res, 429, { ok: false, error: 'AUTH_RATE_LIMITED' });
          return;
        }

        const record = store.findUserByIdentifier(parsed.identifier);
        if (!record) {
          await verifyDummyPassword(parsed.password);
          loginIpLimiter.record(ipKey);
          loginAccountLimiter.record(acctKey);
          store.recordAudit({
            event: 'LOGIN',
            identifierMasked: maskIdentifier(parsed.identifier),
            ip,
            ok: false,
            reason: 'AUTH_INVALID_CREDENTIALS',
          });
          sendJson(res, 401, { ok: false, error: 'AUTH_INVALID_CREDENTIALS' });
          return;
        }

        const passwordOk = await verifyPassword(parsed.password, record.passwordHash);
        if (!passwordOk) {
          loginIpLimiter.record(ipKey);
          loginAccountLimiter.record(acctKey);
          store.recordAudit({
            userId: record.user.id,
            event: 'LOGIN',
            identifierMasked: maskIdentifier(parsed.identifier),
            ip,
            ok: false,
            reason: 'AUTH_INVALID_CREDENTIALS',
          });
          sendJson(res, 401, { ok: false, error: 'AUTH_INVALID_CREDENTIALS' });
          return;
        }

        if (record.status !== 'ACTIVE') {
          store.recordAudit({
            userId: record.user.id,
            event: 'LOGIN',
            identifierMasked: maskIdentifier(parsed.identifier),
            ip,
            ok: false,
            reason: 'AUTH_ACCOUNT_DISABLED',
          });
          sendJson(res, 403, { ok: false, error: 'AUTH_ACCOUNT_DISABLED' });
          return;
        }

        const now = Date.now();
        const token = generateSessionToken();
        const expiresAt = now + sessionTtlMs;
        const createdSessionId = store.createSession({
          userId: record.user.id,
          tokenHash: hashSessionToken(token),
          expiresAt,
          userAgent,
          expectedPasswordHash: record.passwordHash,
          now,
        });
        if (!createdSessionId) {
          sendJson(res, 401, { ok: false, error: 'AUTH_INVALID_CREDENTIALS' });
          return;
        }
        loginAccountLimiter.reset(acctKey);
        const updatedUser = store.markUserLoggedIn(record.user.id, now) ?? record.user;
        store.recordAudit({
          userId: updatedUser.id,
          event: 'LOGIN',
          identifierMasked: maskIdentifier(updatedUser.username),
          ip,
          ok: true,
          now,
        });
        sendJson(res, 200, { ok: true, user: updatedUser, accessToken: token, expiresAt });
        return;
      }

      if (method === 'GET' && path === '/api/v1/auth/me') {
        const token = extractBearerToken(req);
        if (!token) {
          sendJson(res, 401, { ok: false, error: 'AUTH_SESSION_EXPIRED' });
          return;
        }
        const session = store.findActiveSessionByTokenHash(hashSessionToken(token));
        if (!session) {
          sendJson(res, 401, { ok: false, error: 'AUTH_SESSION_EXPIRED' });
          return;
        }
        sendJson(res, 200, { ok: true, user: session.user, expiresAt: session.expiresAt });
        return;
      }

      if (method === 'POST' && path === '/api/v1/auth/logout') {
        const token = extractBearerToken(req);
        if (token) {
          const tokenHash = hashSessionToken(token);
          const session = store.findActiveSessionByTokenHash(tokenHash);
          store.revokeSessionByTokenHash(tokenHash);
          if (session) {
            store.recordAudit({ userId: session.user.id, event: 'LOGOUT', ip, ok: true });
          }
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && path === '/api/v1/auth/change-password') {
        const token = extractBearerToken(req);
        if (!token) {
          sendJson(res, 401, { ok: false, error: 'AUTH_SESSION_EXPIRED' });
          return;
        }
        const session = store.findActiveSessionByTokenHash(hashSessionToken(token));
        if (!session) {
          sendJson(res, 401, { ok: false, error: 'AUTH_SESSION_EXPIRED' });
          return;
        }
        const parsed = authChangePasswordPayloadSchema.parse(await readJsonBody(req));
        const userRecord = store.findUserById(session.user.id);
        if (!userRecord || userRecord.status !== 'ACTIVE') {
          sendJson(res, 403, { ok: false, error: 'AUTH_ACCOUNT_DISABLED' });
          return;
        }
        const currentOk = await verifyPassword(parsed.currentPassword, userRecord.passwordHash);
        if (!currentOk) {
          store.recordAudit({
            userId: session.user.id,
            event: 'CHANGE_PASSWORD',
            ip,
            ok: false,
            reason: 'AUTH_INVALID_CREDENTIALS',
          });
          sendJson(res, 401, { ok: false, error: 'AUTH_INVALID_CREDENTIALS' });
          return;
        }
        const newPasswordHash = await hashPassword(parsed.newPassword);
        const newToken = generateSessionToken();
        const now = Date.now();
        const expiresAt = now + sessionTtlMs;
        const rotatedId = store.rotatePasswordAndReplaceSessions({
          userId: session.user.id,
          sessionId: session.sessionId,
          expectedPasswordHash: userRecord.passwordHash,
          newPasswordHash,
          newTokenHash: hashSessionToken(newToken),
          expiresAt,
          userAgent,
          now,
        });
        if (!rotatedId) {
          sendJson(res, 401, { ok: false, error: 'AUTH_SESSION_EXPIRED' });
          return;
        }
        store.recordAudit({ userId: session.user.id, event: 'CHANGE_PASSWORD', ip, ok: true, now });
        sendJson(res, 200, { ok: true, accessToken: newToken, expiresAt });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'AUTH_NOT_FOUND' });
    } catch (error) {
      if (error instanceof HttpPayloadError) {
        sendJson(res, error.status, { ok: false, error: error.code });
        return;
      }
      if (error instanceof ZodError) {
        sendJson(res, 400, { ok: false, error: mapZodErrorCode(error) });
        return;
      }
      if (error instanceof AuthStoreError) {
        sendJson(res, 409, { ok: false, error: error.code });
        return;
      }
      sendJson(res, 500, { ok: false, error: 'AUTH_SERVER_ERROR' });
    }
  };
}
