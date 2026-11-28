import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assertPrivateRuntimeRoot } from '../config/runtime.js';
import { authUserIdSchema } from '../contracts/auth.js';
import { Blocked, requireSafe } from '../core/contracts.js';

export function resolveAuthClientRoot(override?: string): string {
  const raw = override?.trim() || process.env.INBORA_AUTH_CLIENT_ROOT?.trim() || join(process.env.LOCALAPPDATA ?? '', 'inbora');
  requireSafe(Boolean(override?.trim() || process.env.INBORA_AUTH_CLIENT_ROOT?.trim() || process.env.LOCALAPPDATA), 'LOCALAPPDATA_REQUIRED');
  return assertPrivateRuntimeRoot(raw);
}

export function resolveWorkspacesRoot(clientRoot: string, override?: string): string {
  const raw = override?.trim() || process.env.INBORA_WORKSPACES_ROOT?.trim() || join(clientRoot, 'workspaces');
  return assertPrivateRuntimeRoot(raw);
}

const bindingsFileSchema = z
  .object({
    version: z.literal(1),
    bindings: z.record(authUserIdSchema, z.string().min(1)),
  })
  .strict();

const workspaceOwnerSchema = z
  .object({
    version: z.literal(1),
    userId: authUserIdSchema,
  })
  .strict();

const OWNER_MARKER_FILE = '.inbora-workspace-owner.json';

function bindingKey(userId: string): string {
  return authUserIdSchema.parse(userId);
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, filePath);
}

function isWithinDirectory(parentDir: string, candidateDir: string): boolean {
  const rel = relative(resolve(parentDir), resolve(candidateDir));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export interface ResolvedWorkspace {
  runtimeDir: string;
  customBound: boolean;
  needsInitialize: boolean;
}

export class WorkspaceResolver {
  private readonly bindingsPath: string;
  private readonly workspacesDir: string;

  constructor(clientRoot: string, workspacesOverride?: string) {
    const safeClientRoot = resolveAuthClientRoot(clientRoot);
    this.workspacesDir = resolveWorkspacesRoot(safeClientRoot, workspacesOverride);
    this.bindingsPath = join(safeClientRoot, 'workspace-bindings.json');
  }

  private readBindings(): Record<string, string> {
    if (!existsSync(this.bindingsPath)) return {};
    try {
      const parsed = bindingsFileSchema.parse(JSON.parse(readFileSync(this.bindingsPath, 'utf8')));
      return { ...parsed.bindings };
    } catch {
      return {};
    }
  }

  private writeBindings(bindings: Record<string, string>): void {
    writeJsonAtomic(this.bindingsPath, { version: 1, bindings });
  }

  private readOwner(runtimeDir: string): { userId: string } | null {
    const markerPath = join(runtimeDir, OWNER_MARKER_FILE);
    if (!existsSync(markerPath)) return null;
    try {
      const parsed = workspaceOwnerSchema.parse(JSON.parse(readFileSync(markerPath, 'utf8')));
      return { userId: parsed.userId };
    } catch {
      throw new Blocked('AUTH_WORKSPACE_MISMATCH');
    }
  }

  private assertOwnershipAllowed(runtimeDir: string, userId: string, isBindTarget = false): void {
    const canonicalDir = existsSync(runtimeDir) ? realpathSync.native(runtimeDir) : resolve(runtimeDir);
    const validId = authUserIdSchema.parse(userId);
    const owner = this.readOwner(canonicalDir);

    if (owner) {
      if (owner.userId !== validId) {
        throw new Blocked('AUTH_WORKSPACE_MISMATCH');
      }
      return;
    }

    if (isBindTarget) {
      const canonicalWorkspaces = existsSync(this.workspacesDir)
        ? realpathSync.native(this.workspacesDir)
        : resolve(this.workspacesDir);
      if (isWithinDirectory(canonicalWorkspaces, canonicalDir)) {
        const expectedAuto = resolve(this.defaultDirForUser(validId));
        if (resolve(canonicalDir).toLowerCase() !== expectedAuto.toLowerCase()) {
          throw new Blocked('AUTH_WORKSPACE_MISMATCH');
        }
      }
    }
  }

  claimOwner(runtimeDir: string, userId: string): void {
    const validId = authUserIdSchema.parse(userId);
    const canonicalDir = realpathSync.native(assertPrivateRuntimeRoot(runtimeDir));
    const existing = this.readOwner(canonicalDir);
    if (existing) {
      requireSafe(existing.userId === validId, 'AUTH_WORKSPACE_MISMATCH');
      return;
    }
    writeJsonAtomic(join(canonicalDir, OWNER_MARKER_FILE), {
      version: 1,
      userId: validId,
    });
  }

  defaultDirForUser(userId: string): string {
    const validId = authUserIdSchema.parse(userId);
    return assertPrivateRuntimeRoot(join(this.workspacesDir, validId));
  }

  resolveForUser(userId: string): ResolvedWorkspace {
    const validId = authUserIdSchema.parse(userId);
    const key = bindingKey(validId);
    const bindings = this.readBindings();
    const custom = bindings[key];
    if (custom) {
      try {
        const safeCustom = assertPrivateRuntimeRoot(custom);
        if (existsSync(join(safeCustom, 'runtime.json'))) {
          this.assertOwnershipAllowed(safeCustom, validId, true);
          return {
            runtimeDir: safeCustom,
            customBound: true,
            needsInitialize: false,
          };
        }
      } catch {
        // Invalid or foreign bound path falls back to auto-generated workspace.
      }
    }
    const autoDir = this.defaultDirForUser(validId);
    if (existsSync(autoDir)) {
      this.assertOwnershipAllowed(autoDir, validId, false);
    }
    return {
      runtimeDir: autoDir,
      customBound: false,
      needsInitialize: !existsSync(join(autoDir, 'runtime.json')),
    };
  }

  prepareBindTarget(userId: string, runtimeDir: string | null): ResolvedWorkspace {
    const validId = authUserIdSchema.parse(userId);
    if (runtimeDir === null) {
      const autoDir = this.defaultDirForUser(validId);
      if (existsSync(autoDir)) {
        this.assertOwnershipAllowed(autoDir, validId, false);
      }
      return {
        runtimeDir: autoDir,
        customBound: false,
        needsInitialize: !existsSync(join(autoDir, 'runtime.json')),
      };
    }

    const safeDir = assertPrivateRuntimeRoot(resolve(runtimeDir));
    if (!existsSync(join(safeDir, 'runtime.json')) || !existsSync(join(safeDir, 'poc.sqlite'))) {
      throw new Blocked('AUTH_WORKSPACE_BIND_NOT_FOUND');
    }
    this.assertOwnershipAllowed(safeDir, validId, true);
    return {
      runtimeDir: safeDir,
      customBound: true,
      needsInitialize: false,
    };
  }

  commitBinding(userId: string, runtimeDir: string | null): void {
    const key = bindingKey(userId);
    const bindings = this.readBindings();
    if (runtimeDir === null) {
      delete bindings[key];
    } else {
      bindings[key] = assertPrivateRuntimeRoot(resolve(runtimeDir));
    }
    this.writeBindings(bindings);
  }

  bindCustomWorkspace(userId: string, runtimeDir: string | null): ResolvedWorkspace {
    const target = this.prepareBindTarget(userId, runtimeDir);
    this.commitBinding(userId, target.customBound ? target.runtimeDir : null);
    return target;
  }
}
