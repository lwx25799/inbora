import { invoke } from '@tauri-apps/api/core';
import type { AuthCommand, AuthSessionState } from '../../src/contracts/auth.js';

export type { AuthCommand, AuthSessionState, AuthUser } from '../../src/contracts/auth.js';

export interface AuthActionResult<TStatus = unknown> {
  auth: AuthSessionState;
  status: TStatus | null;
}

export interface AuthHealthResult {
  ok: true;
  service: string;
  version: number;
  serverUrl: string;
}

function invokeAuth<T>(body: AuthCommand): Promise<T> {
  return invoke<T>('client_request', { body });
}

export function getAuthState(): Promise<AuthSessionState> {
  return invokeAuth<AuthSessionState>({ command: 'auth', action: 'getState' });
}

export function checkAuthHealth(serverUrl?: string): Promise<AuthHealthResult> {
  return invokeAuth<AuthHealthResult>({
    command: 'auth',
    action: 'checkHealth',
    ...(serverUrl?.trim() ? { serverUrl: serverUrl.trim() } : {}),
  });
}

export function setAuthServerUrl(serverUrl: string): Promise<AuthSessionState> {
  return invokeAuth<AuthSessionState>({
    command: 'auth',
    action: 'setServerUrl',
    serverUrl: serverUrl.trim(),
  });
}

export function registerAccount<TStatus = unknown>(input: {
  username: string;
  email?: string;
  phone?: string;
  password: string;
  remember?: boolean;
  serverUrl?: string;
}): Promise<AuthActionResult<TStatus>> {
  return invokeAuth<AuthActionResult<TStatus>>({
    command: 'auth',
    action: 'register',
    username: input.username,
    ...(input.email?.trim() ? { email: input.email.trim() } : {}),
    ...(input.phone?.trim() ? { phone: input.phone.trim() } : {}),
    password: input.password,
    remember: input.remember ?? true,
    ...(input.serverUrl?.trim() ? { serverUrl: input.serverUrl.trim() } : {}),
  });
}

export function loginAccount<TStatus = unknown>(input: {
  identifier: string;
  password: string;
  remember?: boolean;
  serverUrl?: string;
}): Promise<AuthActionResult<TStatus>> {
  return invokeAuth<AuthActionResult<TStatus>>({
    command: 'auth',
    action: 'login',
    identifier: input.identifier,
    password: input.password,
    remember: input.remember ?? true,
    ...(input.serverUrl?.trim() ? { serverUrl: input.serverUrl.trim() } : {}),
  });
}

export function restoreAuthSession<TStatus = unknown>(): Promise<AuthActionResult<TStatus>> {
  return invokeAuth<AuthActionResult<TStatus>>({ command: 'auth', action: 'restore' });
}

export function logoutAccount(): Promise<{ auth: AuthSessionState }> {
  return invokeAuth<{ auth: AuthSessionState }>({ command: 'auth', action: 'logout' });
}

export function changeAccountPassword(input: {
  currentPassword: string;
  newPassword: string;
}): Promise<{ auth: AuthSessionState }> {
  return invokeAuth<{ auth: AuthSessionState }>({
    command: 'auth',
    action: 'changePassword',
    currentPassword: input.currentPassword,
    newPassword: input.newPassword,
  });
}

export function bindUserWorkspace<TStatus = unknown>(runtime: string | null): Promise<AuthActionResult<TStatus>> {
  return invokeAuth<AuthActionResult<TStatus>>({
    command: 'auth',
    action: 'bindWorkspace',
    runtime: runtime?.trim() ? runtime.trim() : null,
  });
}
