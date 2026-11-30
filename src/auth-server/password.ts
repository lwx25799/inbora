import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;
const SALT_BYTES = 16;

// Precomputed dummy hash ("InboraDummy#00") to equalize timing when a user does not exist.
const DUMMY_SALT = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
let cachedDummyHash: Buffer | null = null;

async function deriveScrypt(password: string, salt: Buffer, n = SCRYPT_N, r = SCRYPT_R, p = SCRYPT_P): Promise<Buffer> {
  return (await new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, KEY_LENGTH, { N: n, r, p, maxmem: 64 * 1024 * 1024 }, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  })) ?? (scryptAsync(password, salt, KEY_LENGTH) as Promise<Buffer>);
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const derived = await deriveScrypt(password, salt);
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p) || n < 1024 || r < 1 || p < 1) {
    return false;
  }
  const salt = Buffer.from(parts[4]!, 'hex');
  const expected = Buffer.from(parts[5]!, 'hex');
  if (salt.length < 8 || expected.length !== KEY_LENGTH) return false;
  const derived = await deriveScrypt(password, salt, n, r, p);
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

export async function verifyDummyPassword(password: string): Promise<void> {
  const derived = await deriveScrypt(password, DUMMY_SALT);
  if (!cachedDummyHash) cachedDummyHash = Buffer.alloc(KEY_LENGTH, 0x5a);
  timingSafeEqual(derived, cachedDummyHash);
}

export function generateSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function maskIdentifier(identifier: string): string {
  const trimmed = identifier.trim();
  if (!trimmed) return '***';
  const at = trimmed.indexOf('@');
  if (at > 0) {
    const local = trimmed.slice(0, at);
    const domain = trimmed.slice(at);
    return `${local.slice(0, 1)}***${domain}`;
  }
  if (/^\+?\d{7,15}$/u.test(trimmed)) {
    return `${trimmed.slice(0, 3)}****${trimmed.slice(-4)}`;
  }
  return `${trimmed.slice(0, 2)}***`;
}
