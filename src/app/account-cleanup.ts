import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { loadCommentReplyMapping, loadDmReplyMapping, loadMapping } from '../config/runtime.js';
import { isSecondaryWebBrowserAccount, type AccountId, type AccountSummary } from '../contracts/account.js';
import { pathsOverlap, resolveWebProfileDir } from '../storage/account-store.js';

const SAFE_MEDIA_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|webp)$/u;
const PENDING_CLEANUPS_FILE = 'pending-account-cleanups.json';
const LOCK_RETRY_DELAYS_MS = [100, 250] as const;
const RETRYABLE_LOCK_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES']);
const pendingMemoryCleanups = new Map<string, PendingAccountCleanup[]>();

export interface PendingAccountCleanup {
  accountId: AccountId;
  dirs: string[];
  files: string[];
}

function isWithinDir(parentDir: string, targetPath: string): boolean {
  const parent = resolve(parentDir);
  const target = resolve(targetPath);
  const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
  return target.toLowerCase().startsWith(prefix.toLowerCase());
}

function safeRealpath(targetPath: string): string | null {
  try {
    return realpathSync(targetPath);
  } catch {
    return null;
  }
}

function hasSymlinkAncestor(rootDir: string, targetPath: string): boolean {
  const root = resolve(rootDir);
  const target = resolve(targetPath);
  const rel = relative(root, target);
  if (!rel || rel.startsWith('..') || rel === '.') return true;
  const parts = rel.split(/[\\/]/u).filter(Boolean);
  try {
    if (lstatSync(root).isSymbolicLink()) return true;
    let cursor = root;
    for (let i = 0; i < parts.length - 1; i++) {
      cursor = join(cursor, parts[i]!);
      if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function overlapsProtected(targetPath: string, protectedPaths: readonly string[]): boolean {
  const resolved = resolve(targetPath);
  const real = safeRealpath(resolved);
  for (const item of protectedPaths) {
    if (pathsOverlap(resolved, item)) return true;
    if (real) {
      const realItem = safeRealpath(item) ?? resolve(item);
      if (pathsOverlap(real, realItem)) return true;
    }
  }
  return false;
}

async function rmWithRetry(
  targetPath: string,
  options: { recursive?: boolean; force?: boolean },
): Promise<boolean> {
  if (!existsSync(targetPath)) return false;
  for (let attempt = 0; attempt <= LOCK_RETRY_DELAYS_MS.length; attempt++) {
    try {
      await rm(targetPath, { force: true, ...options });
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return false;
      if (!code || !RETRYABLE_LOCK_CODES.has(code) || attempt === LOCK_RETRY_DELAYS_MS.length) {
        throw error;
      }
      await new Promise(done => setTimeout(done, LOCK_RETRY_DELAYS_MS[attempt]));
    }
  }
  return false;
}

async function safeDeleteManagedTarget(
  runtimeRoot: string,
  parentDir: string,
  targetPath: string,
  recursive: boolean,
  protectedPaths: readonly string[],
): Promise<'removed' | 'missing' | 'pending'> {
  if (!isWithinDir(parentDir, targetPath)) return 'missing';
  let stat;
  try {
    stat = lstatSync(targetPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'pending';
  }
  if (hasSymlinkAncestor(runtimeRoot, targetPath)) return 'pending';
  if (overlapsProtected(targetPath, protectedPaths)) return 'pending';
  const realParent = safeRealpath(parentDir);
  const realDirname = safeRealpath(dirname(targetPath));
  if (!realParent || !realDirname || (realDirname.toLowerCase() !== realParent.toLowerCase() && !isWithinDir(realParent, realDirname))) {
    return 'pending';
  }
  if (stat.isSymbolicLink()) {
    try {
      const removed = await rmWithRetry(targetPath, { recursive: false, force: true });
      return removed ? 'removed' : 'missing';
    } catch {
      return 'pending';
    }
  }
  const realTarget = safeRealpath(targetPath);
  if (!realTarget || (realTarget.toLowerCase() !== realParent.toLowerCase() && !isWithinDir(realParent, realTarget))) {
    return 'pending';
  }
  try {
    const removed = await rmWithRetry(targetPath, { recursive, force: true });
    return removed ? 'removed' : 'missing';
  } catch {
    return 'pending';
  }
}

function mergePendingCleanups(...groups: PendingAccountCleanup[][]): PendingAccountCleanup[] {
  const byAccount = new Map<AccountId, { dirs: Set<string>; files: Set<string> }>();
  for (const group of groups) {
    for (const item of group) {
      let bucket = byAccount.get(item.accountId);
      if (!bucket) {
        bucket = { dirs: new Set(), files: new Set() };
        byAccount.set(item.accountId, bucket);
      }
      for (const dir of item.dirs) bucket.dirs.add(dir);
      for (const file of item.files) bucket.files.add(file);
    }
  }
  return [...byAccount.entries()]
    .filter(([, b]) => b.dirs.size > 0 || b.files.size > 0)
    .map(([accountId, b]) => ({ accountId, dirs: [...b.dirs], files: [...b.files] }));
}

function readPendingCleanupsFile(runtimeRoot: string): PendingAccountCleanup[] {
  const mem = pendingMemoryCleanups.get(resolve(runtimeRoot).toLowerCase()) ?? [];
  const filePath = join(runtimeRoot, PENDING_CLEANUPS_FILE);
  if (!existsSync(filePath)) return mergePendingCleanups(mem);
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return mergePendingCleanups(mem);
    const disk = raw.filter((item): item is PendingAccountCleanup => (
      Boolean(item)
      && typeof item === 'object'
      && typeof (item as PendingAccountCleanup).accountId === 'string'
      && Array.isArray((item as PendingAccountCleanup).dirs)
      && Array.isArray((item as PendingAccountCleanup).files)
    ));
    return mergePendingCleanups(disk, mem);
  } catch {
    return mergePendingCleanups(mem);
  }
}

async function writePendingCleanupsFile(runtimeRoot: string, entries: PendingAccountCleanup[]): Promise<boolean> {
  const key = resolve(runtimeRoot).toLowerCase();
  if (entries.length === 0) pendingMemoryCleanups.delete(key);
  else pendingMemoryCleanups.set(key, entries);
  const filePath = join(runtimeRoot, PENDING_CLEANUPS_FILE);
  try {
    if (entries.length === 0) {
      await rmWithRetry(filePath, { recursive: false, force: true });
      return true;
    }
    await writeFile(filePath, JSON.stringify(entries, null, 2), { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function collectAccountCleanupTargets({
  runtimeRoot,
  account,
  primaryAccountId,
  mediaFileNames,
}: {
  runtimeRoot: string;
  account: AccountSummary;
  primaryAccountId: AccountId;
  mediaFileNames: readonly string[];
}): PendingAccountCleanup {
  const dirs = new Set<string>();
  const files = new Set<string>();
  if (account.id && account.id !== '.' && account.id !== '..' && basename(account.id) === account.id) {
    const accountDir = resolve(runtimeRoot, 'accounts', account.id);
    if (isWithinDir(join(runtimeRoot, 'accounts'), accountDir)) dirs.add(accountDir);
    const avatarDigest = createHash('sha256').update(account.id).digest('hex');
    const hashedAvatarDir = resolve(runtimeRoot, 'avatars', avatarDigest);
    if (isWithinDir(join(runtimeRoot, 'avatars'), hashedAvatarDir)) dirs.add(hashedAvatarDir);
    const legacyAvatarDir = resolve(runtimeRoot, 'avatars', account.id);
    if (isWithinDir(join(runtimeRoot, 'avatars'), legacyAvatarDir)) dirs.add(legacyAvatarDir);
  }
  if (account.id === primaryAccountId) {
    dirs.add(resolve(runtimeRoot, 'profile'));
  } else if (isSecondaryWebBrowserAccount(account.id, account.platform)) {
    const profileDir = resolveWebProfileDir(runtimeRoot, account.id, account.profileRef);
    const profilesBase = join(runtimeRoot, 'profiles');
    const accountBase = join(runtimeRoot, 'accounts', account.id);
    if (isWithinDir(profilesBase, profileDir) || isWithinDir(accountBase, profileDir)) {
      dirs.add(profileDir);
    }
  }
  const mediaRoot = resolve(runtimeRoot, 'media-assets');
  for (const name of mediaFileNames) {
    if (!SAFE_MEDIA_FILE_RE.test(name) || basename(name) !== name) continue;
    const mediaPath = resolve(mediaRoot, name);
    if (isWithinDir(mediaRoot, mediaPath)) files.add(mediaPath);
  }
  return { accountId: account.id, dirs: [...dirs], files: [...files] };
}

export async function recordPendingAccountCleanup(
  runtimeRoot: string,
  entry: PendingAccountCleanup,
): Promise<boolean> {
  if (entry.dirs.length === 0 && entry.files.length === 0) return true;
  const existing = readPendingCleanupsFile(runtimeRoot).filter(item => item.accountId !== entry.accountId);
  existing.push(entry);
  return writePendingCleanupsFile(runtimeRoot, existing);
}

export function hasPendingCleanupOverlap(runtimeRoot: string, candidatePaths: readonly string[]): boolean {
  const entries = readPendingCleanupsFile(runtimeRoot);
  for (const entry of entries) {
    for (const dir of entry.dirs) {
      if (!existsSync(dir)) continue;
      if (candidatePaths.some(candidate => pathsOverlap(dir, candidate))) return true;
    }
  }
  return false;
}

function parentRootForManagedDir(runtimeRoot: string, dirPath: string): string | null {
  const accountsRoot = resolve(runtimeRoot, 'accounts');
  if (isWithinDir(accountsRoot, dirPath)) return accountsRoot;
  const avatarsRoot = resolve(runtimeRoot, 'avatars');
  if (isWithinDir(avatarsRoot, dirPath)) return avatarsRoot;
  const profilesRoot = resolve(runtimeRoot, 'profiles');
  if (isWithinDir(profilesRoot, dirPath)) return profilesRoot;
  const primaryProfile = resolve(runtimeRoot, 'profile');
  if (resolve(dirPath).toLowerCase() === primaryProfile.toLowerCase()) return resolve(runtimeRoot);
  return null;
}

export async function flushPendingAccountCleanups(
  runtimeRoot: string,
  protectedPaths: readonly string[] = [],
  extraEntry?: PendingAccountCleanup,
): Promise<{ pendingAccounts: AccountId[]; removedPaths: number; warningCodes: string[] }> {
  const entries = extraEntry && (extraEntry.dirs.length > 0 || extraEntry.files.length > 0)
    ? mergePendingCleanups(readPendingCleanupsFile(runtimeRoot), [extraEntry])
    : readPendingCleanupsFile(runtimeRoot);
  if (entries.length === 0) return { pendingAccounts: [], removedPaths: 0, warningCodes: [] };
  const remainingEntries: PendingAccountCleanup[] = [];
  const warningCodes = new Set<string>();
  const mediaRoot = resolve(runtimeRoot, 'media-assets');
  let removedPaths = 0;

  for (const entry of entries) {
    const nextDirs: string[] = [];
    const nextFiles: string[] = [];
    for (const dirPath of entry.dirs) {
      const parentDir = parentRootForManagedDir(runtimeRoot, dirPath);
      if (!parentDir) continue;
      const result = await safeDeleteManagedTarget(runtimeRoot, parentDir, dirPath, true, protectedPaths);
      if (result === 'removed') removedPaths++;
      if (result === 'pending') nextDirs.push(dirPath);
    }
    for (const filePath of entry.files) {
      const result = await safeDeleteManagedTarget(runtimeRoot, mediaRoot, filePath, false, protectedPaths);
      if (result === 'removed') removedPaths++;
      if (result === 'pending') nextFiles.push(filePath);
    }
    if (nextDirs.length > 0 || nextFiles.length > 0) {
      warningCodes.add('ACCOUNT_FILE_CLEANUP_LOCKED');
      remainingEntries.push({ accountId: entry.accountId, dirs: nextDirs, files: nextFiles });
    }
  }

  const persisted = await writePendingCleanupsFile(runtimeRoot, remainingEntries);
  if (!persisted && remainingEntries.length > 0) {
    warningCodes.add('ACCOUNT_FILE_CLEANUP_LOCKED');
  }
  return {
    pendingAccounts: remainingEntries.map(item => item.accountId),
    removedPaths,
    warningCodes: [...warningCodes],
  };
}

/** Checks whether an isolated Douyin account directory contains valid reply or legacy calibration files. */
export async function hasCalibratedDouyinMapping(accountRoot: string): Promise<boolean> {
  const [dm, comment, legacy] = await Promise.all([
    loadDmReplyMapping(accountRoot).catch(() => null),
    loadCommentReplyMapping(accountRoot).catch(() => null),
    loadMapping(accountRoot).catch(() => null),
  ]);
  return Boolean(dm || comment || legacy);
}

/** Removes account-scoped profile, workspace, avatar, and media files without touching shared DB or credentials. */
export async function cleanupDeletedAccountFiles({
  runtimeRoot,
  account,
  primaryAccountId,
  mediaFileNames,
  protectedPaths = [],
}: {
  runtimeRoot: string;
  account: AccountSummary;
  primaryAccountId: AccountId;
  mediaFileNames: readonly string[];
  protectedPaths?: readonly string[];
}): Promise<{ removedPaths: number; warningCodes: string[]; cleanupPending: boolean }> {
  const entry = collectAccountCleanupTargets({ runtimeRoot, account, primaryAccountId, mediaFileNames });
  const persisted = await recordPendingAccountCleanup(runtimeRoot, entry);
  const flushed = await flushPendingAccountCleanups(runtimeRoot, protectedPaths, persisted ? undefined : entry);
  return {
    removedPaths: flushed.removedPaths,
    warningCodes: flushed.warningCodes,
    cleanupPending: flushed.pendingAccounts.includes(account.id),
  };
}
