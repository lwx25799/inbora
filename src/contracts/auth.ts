import { z } from 'zod';

export const DEFAULT_AUTH_SERVER_URL = 'http://127.0.0.1:18790';

const USERNAME_PATTERN = /^(?=.*[a-zA-Z])[a-zA-Z0-9][a-zA-Z0-9._-]{2,31}$/u;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const CN_PHONE_PATTERN = /^1[3-9]\d{9}$/u;
const E164_PHONE_PATTERN = /^\+[1-9]\d{6,14}$/u;
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]/u;

export function normalizeUsername(raw: string): { value: string; norm: string } {
  const value = raw.trim();
  return { value, norm: value.toLowerCase() };
}

export function normalizeEmail(raw: string): { value: string; norm: string } {
  const value = raw.trim();
  return { value, norm: value.toLowerCase() };
}

export function normalizePhone(raw: string): { value: string; norm: string } {
  const compact = raw.trim().replace(/[\s()-]+/gu, '');
  const value = compact.startsWith('00') && compact.length > 4 ? `+${compact.slice(2)}` : compact;
  const norm = value.startsWith('+86') && CN_PHONE_PATTERN.test(value.slice(3)) ? value.slice(3) : value;
  return { value, norm };
}

export function isValidPhone(raw: string): boolean {
  const { norm } = normalizePhone(raw);
  return CN_PHONE_PATTERN.test(norm) || E164_PHONE_PATTERN.test(norm);
}

export function isStrongPassword(raw: string): boolean {
  if (raw.length < 8 || raw.length > 128 || CONTROL_CHARS_PATTERN.test(raw)) return false;
  const hasLetter = /[a-zA-Z]/u.test(raw);
  const hasDigitOrSymbol = /[0-9!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?`~]/u.test(raw);
  return hasLetter && hasDigitOrSymbol;
}

export const authUserIdSchema = z.uuid({ version: 'v4' });

export const usernameSchema = z
  .string()
  .transform((value) => value.trim())
  .refine((value) => USERNAME_PATTERN.test(value), 'INVALID_USERNAME');

export const emailSchema = z
  .string()
  .transform((value) => value.trim())
  .refine((value) => value.length > 0 && value.length <= 128 && EMAIL_PATTERN.test(value), 'INVALID_EMAIL');

export const phoneSchema = z
  .string()
  .transform((value) => normalizePhone(value).value)
  .refine((value) => isValidPhone(value), 'INVALID_PHONE');

export const passwordSchema = z
  .string()
  .refine((value) => isStrongPassword(value), 'AUTH_PASSWORD_WEAK');

export const identifierSchema = z
  .string()
  .transform((value) => value.trim())
  .refine(
    (value) => value.length >= 3 && value.length <= 128 && !CONTROL_CHARS_PATTERN.test(value),
    'INVALID_IDENTIFIER',
  );

export const authServerUrlInputSchema = z
  .string()
  .transform((value) => value.trim())
  .refine((value) => value.length >= 8 && value.length <= 512 && !CONTROL_CHARS_PATTERN.test(value), 'AUTH_SERVER_URL_INVALID');

export const authUserSchema = z
  .object({
    id: authUserIdSchema,
    username: z.string().min(3).max(32),
    email: z.string().min(3).max(128).nullable(),
    phone: z.string().min(7).max(20).nullable(),
    createdAt: z.number().int().nonnegative(),
    lastLoginAt: z.number().int().nonnegative().nullable(),
  })
  .strict();

export type AuthUser = z.infer<typeof authUserSchema>;

export const authSessionStateSchema = z
  .object({
    authEnforced: z.boolean(),
    authenticated: z.boolean(),
    serverUrl: z.string().min(1),
    user: authUserSchema.nullable(),
    expiresAt: z.number().int().nonnegative().nullable(),
    workspaceDir: z.string().min(1).nullable(),
    customWorkspaceBound: z.boolean(),
    rememberSession: z.boolean(),
  })
  .strict();

export type AuthSessionState = z.infer<typeof authSessionStateSchema>;

export const authRegisterPayloadSchema = z
  .object({
    username: usernameSchema,
    email: z.string().optional().transform((value) => (value?.trim() ? value.trim() : undefined)),
    phone: z.string().optional().transform((value) => (value?.trim() ? value.trim() : undefined)),
    password: passwordSchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    if (!data.email && !data.phone) {
      ctx.addIssue({ code: 'custom', message: 'AUTH_CONTACT_REQUIRED', path: ['email'] });
      return;
    }
    if (data.email !== undefined && !emailSchema.safeParse(data.email).success) {
      ctx.addIssue({ code: 'custom', message: 'INVALID_EMAIL', path: ['email'] });
    }
    if (data.phone !== undefined && !phoneSchema.safeParse(data.phone).success) {
      ctx.addIssue({ code: 'custom', message: 'INVALID_PHONE', path: ['phone'] });
    }
  });

export type AuthRegisterPayload = z.infer<typeof authRegisterPayloadSchema>;

export const authLoginPayloadSchema = z
  .object({
    identifier: identifierSchema,
    password: z.string().min(1).max(128),
  })
  .strict();

export type AuthLoginPayload = z.infer<typeof authLoginPayloadSchema>;

export const authChangePasswordPayloadSchema = z
  .object({
    currentPassword: z.string().min(1).max(128),
    newPassword: passwordSchema,
  })
  .strict();

export type AuthChangePasswordPayload = z.infer<typeof authChangePasswordPayloadSchema>;

export const authCommandSchema = z.discriminatedUnion('action', [
  z.object({ command: z.literal('auth'), action: z.literal('getState') }).strict(),
  z
    .object({
      command: z.literal('auth'),
      action: z.literal('checkHealth'),
      serverUrl: authServerUrlInputSchema.optional(),
    })
    .strict(),
  z
    .object({
      command: z.literal('auth'),
      action: z.literal('setServerUrl'),
      serverUrl: authServerUrlInputSchema,
    })
    .strict(),
  z
    .object({
      command: z.literal('auth'),
      action: z.literal('register'),
      username: usernameSchema,
      email: z.string().optional(),
      phone: z.string().optional(),
      password: passwordSchema,
      remember: z.boolean().optional(),
      serverUrl: authServerUrlInputSchema.optional(),
    })
    .strict()
    .superRefine((data, ctx) => {
      const hasEmail = Boolean(data.email?.trim());
      const hasPhone = Boolean(data.phone?.trim());
      if (!hasEmail && !hasPhone) {
        ctx.addIssue({ code: 'custom', message: 'AUTH_CONTACT_REQUIRED', path: ['email'] });
        return;
      }
      if (hasEmail && !emailSchema.safeParse(data.email).success) {
        ctx.addIssue({ code: 'custom', message: 'INVALID_EMAIL', path: ['email'] });
      }
      if (hasPhone && !phoneSchema.safeParse(data.phone).success) {
        ctx.addIssue({ code: 'custom', message: 'INVALID_PHONE', path: ['phone'] });
      }
    }),
  z
    .object({
      command: z.literal('auth'),
      action: z.literal('login'),
      identifier: identifierSchema,
      password: z.string().min(1).max(128),
      remember: z.boolean().optional(),
      serverUrl: authServerUrlInputSchema.optional(),
    })
    .strict(),
  z.object({ command: z.literal('auth'), action: z.literal('restore') }).strict(),
  z.object({ command: z.literal('auth'), action: z.literal('logout') }).strict(),
  z
    .object({
      command: z.literal('auth'),
      action: z.literal('changePassword'),
      currentPassword: z.string().min(1).max(128),
      newPassword: passwordSchema,
    })
    .strict(),
  z
    .object({
      command: z.literal('auth'),
      action: z.literal('bindWorkspace'),
      runtime: z.string().min(1).max(1000).nullable(),
    })
    .strict(),
]);

export type AuthCommand = z.infer<typeof authCommandSchema>;
