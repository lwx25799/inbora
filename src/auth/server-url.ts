import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DEFAULT_AUTH_SERVER_URL } from '../contracts/auth.js';
import { Blocked } from '../core/contracts.js';

function isPrivateOrLoopbackIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => (/^\d{1,3}$/u.test(p) ? Number(p) : -1));
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums as [number, number, number, number];
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isLinkLocalOrUnspecified(host: string): boolean {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1).toLowerCase() : host.toLowerCase();
  if (bare === '0.0.0.0' || bare === '::') return true;
  if (bare.startsWith('169.254.')) return true;
  if (bare.startsWith('fe80:')) return true;
  return false;
}

export function validateAuthServerUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Blocked('AUTH_SERVER_URL_INVALID');
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Blocked('AUTH_SERVER_URL_INVALID');
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Blocked('AUTH_SERVER_URL_INVALID');
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || isLinkLocalOrUnspecified(host)) {
    throw new Blocked('AUTH_SERVER_URL_INVALID');
  }

  if (parsed.protocol === 'https:') {
    return parsed.origin;
  }

  if (parsed.protocol === 'http:') {
    const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
    const isLoopback = bare === 'localhost' || bare === '::1' || isPrivateOrLoopbackIpv4(bare);
    if (!isLoopback) {
      throw new Blocked('AUTH_SERVER_URL_INVALID');
    }
    return parsed.origin;
  }

  throw new Blocked('AUTH_SERVER_URL_INVALID');
}

const clientConfigSchema = z
  .object({
    version: z.literal(1),
    serverUrl: z.string().min(1),
  })
  .strict();

export class AuthClientConfigStore {
  private readonly filePath: string;

  constructor(clientRoot: string) {
    this.filePath = join(resolve(clientRoot), 'auth-client.json');
  }

  loadServerUrl(): string {
    if (existsSync(this.filePath)) {
      try {
        const parsed = clientConfigSchema.parse(JSON.parse(readFileSync(this.filePath, 'utf8')));
        return validateAuthServerUrl(parsed.serverUrl);
      } catch {
        // Fall through to env or default.
      }
    }
    const envUrl = process.env.INBORA_AUTH_SERVER_URL?.trim();
    if (envUrl) {
      try {
        return validateAuthServerUrl(envUrl);
      } catch {
        // Ignore invalid env override and fall back to safe local default.
      }
    }
    return DEFAULT_AUTH_SERVER_URL;
  }

  saveServerUrl(serverUrl: string): string {
    const validated = validateAuthServerUrl(serverUrl);
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, serverUrl: validated }, null, 2), {
      encoding: 'utf8',
      mode: 0o600,
    });
    renameSync(tmp, this.filePath);
    return validated;
  }
}
