import { z } from 'zod';
import { authUserSchema, type AuthUser } from '../contracts/auth.js';
import { Blocked } from '../core/contracts.js';

export interface AuthSessionResult {
  user: AuthUser;
  accessToken: string;
  expiresAt: number;
}

export interface AuthMeResult {
  user: AuthUser;
  expiresAt: number;
}

export interface AuthHealthResult {
  ok: true;
  service: string;
  version: number;
}

export interface AuthPasswordRotationResult {
  accessToken: string;
  expiresAt: number;
}

export interface AuthProvider {
  health(serverUrl: string): Promise<AuthHealthResult>;
  register(
    serverUrl: string,
    payload: { username: string; email?: string; phone?: string; password: string },
  ): Promise<AuthSessionResult>;
  login(serverUrl: string, payload: { identifier: string; password: string }): Promise<AuthSessionResult>;
  me(serverUrl: string, accessToken: string): Promise<AuthMeResult>;
  logout(serverUrl: string, accessToken: string): Promise<void>;
  changePassword(
    serverUrl: string,
    accessToken: string,
    payload: { currentPassword: string; newPassword: string },
  ): Promise<AuthPasswordRotationResult>;
}

const MAX_RESPONSE_BYTES = 32 * 1024;
const REQUEST_TIMEOUT_MS = 10_000;

const ALLOWED_SERVER_ERROR_CODES = new Set([
  'INVALID_COMMAND',
  'INVALID_USERNAME',
  'INVALID_EMAIL',
  'INVALID_PHONE',
  'INVALID_IDENTIFIER',
  'AUTH_CONTACT_REQUIRED',
  'AUTH_PASSWORD_WEAK',
  'AUTH_USERNAME_TAKEN',
  'AUTH_EMAIL_TAKEN',
  'AUTH_PHONE_TAKEN',
  'AUTH_INVALID_CREDENTIALS',
  'AUTH_RATE_LIMITED',
  'AUTH_ACCOUNT_DISABLED',
  'AUTH_SESSION_EXPIRED',
  'AUTH_PAYLOAD_TOO_LARGE',
  'AUTH_NOT_FOUND',
  'AUTH_SERVER_ERROR',
]);

const healthResponseSchema = z
  .object({
    ok: z.literal(true),
    service: z.string().min(1),
    version: z.number().int().positive(),
  })
  .strict();

const sessionResponseSchema = z
  .object({
    ok: z.literal(true),
    user: authUserSchema,
    accessToken: z.string().min(20).max(512),
    expiresAt: z.number().int().positive(),
  })
  .strict();

const meResponseSchema = z
  .object({
    ok: z.literal(true),
    user: authUserSchema,
    expiresAt: z.number().int().positive(),
  })
  .strict();

const rotatePasswordResponseSchema = z
  .object({
    ok: z.literal(true),
    accessToken: z.string().min(20).max(512),
    expiresAt: z.number().int().positive(),
  })
  .strict();

const errorResponseSchema = z.object({
  ok: z.literal(false),
  error: z.string().min(1),
});

async function requestJson<T>(
  url: string,
  init: RequestInit,
  schema: z.ZodType<T>,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new Blocked('AUTH_SERVER_TIMEOUT');
    }
    throw new Blocked('AUTH_SERVER_UNREACHABLE');
  }

  const text = await response.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new Blocked('AUTH_SERVER_INVALID_RESPONSE');
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(text);
  } catch {
    throw new Blocked('AUTH_SERVER_INVALID_RESPONSE');
  }

  if (!response.ok) {
    const errObj = errorResponseSchema.safeParse(parsedBody);
    if (errObj.success && ALLOWED_SERVER_ERROR_CODES.has(errObj.data.error)) {
      throw new Blocked(errObj.data.error);
    }
    if (response.status === 401) throw new Blocked('AUTH_SESSION_EXPIRED');
    throw new Blocked('AUTH_SERVER_INVALID_RESPONSE');
  }

  const parsed = schema.safeParse(parsedBody);
  if (!parsed.success) {
    throw new Blocked('AUTH_SERVER_INVALID_RESPONSE');
  }
  return parsed.data;
}

export class HttpAuthProvider implements AuthProvider {
  health(serverUrl: string): Promise<AuthHealthResult> {
    return requestJson(`${serverUrl}/api/v1/health`, { method: 'GET' }, healthResponseSchema);
  }

  register(
    serverUrl: string,
    payload: { username: string; email?: string; phone?: string; password: string },
  ): Promise<AuthSessionResult> {
    return requestJson(
      `${serverUrl}/api/v1/auth/register`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      sessionResponseSchema,
    );
  }

  login(serverUrl: string, payload: { identifier: string; password: string }): Promise<AuthSessionResult> {
    return requestJson(
      `${serverUrl}/api/v1/auth/login`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      sessionResponseSchema,
    );
  }

  me(serverUrl: string, accessToken: string): Promise<AuthMeResult> {
    return requestJson(
      `${serverUrl}/api/v1/auth/me`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
      },
      meResponseSchema,
    );
  }

  async logout(serverUrl: string, accessToken: string): Promise<void> {
    await requestJson(
      `${serverUrl}/api/v1/auth/logout`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      },
      z.object({ ok: z.literal(true) }),
    );
  }

  changePassword(
    serverUrl: string,
    accessToken: string,
    payload: { currentPassword: string; newPassword: string },
  ): Promise<AuthPasswordRotationResult> {
    return requestJson(
      `${serverUrl}/api/v1/auth/change-password`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      },
      rotatePasswordResponseSchema,
    );
  }
}
