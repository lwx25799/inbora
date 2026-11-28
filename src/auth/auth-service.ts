import type { AuthCommand, AuthSessionState, AuthUser } from '../contracts/auth.js';
import { Blocked, requireSafe } from '../core/contracts.js';
import { HttpAuthProvider, type AuthProvider } from './auth-client.js';
import { AuthClientConfigStore, validateAuthServerUrl } from './server-url.js';
import { AuthSessionStore } from './session-store.js';
import { resolveAuthClientRoot, WorkspaceResolver } from './workspace-resolver.js';

export interface AuthServiceRuntimeHooks {
  connectRuntime(runtime: string, initialize: boolean): Promise<unknown>;
  disconnectRuntime(): Promise<void>;
  hasActiveRuntime(): boolean;
}

export interface AuthServiceOptions {
  authEnforced: boolean;
  clientRoot?: string;
  workspacesRoot?: string;
  provider?: AuthProvider;
  sessionStore?: AuthSessionStore;
  hooks: AuthServiceRuntimeHooks;
}

const SESSION_REVERIFY_TTL_MS = 60_000;

export class AuthService {
  private readonly authEnforced: boolean;
  private readonly configStore: AuthClientConfigStore;
  private readonly sessionStore: AuthSessionStore;
  private readonly workspaceResolver: WorkspaceResolver;
  private readonly provider: AuthProvider;
  private readonly hooks: AuthServiceRuntimeHooks;

  private serverUrl: string;
  private currentUser: AuthUser | null = null;
  private currentToken: string | null = null;
  private currentExpiresAt: number | null = null;
  private currentWorkspaceDir: string | null = null;
  private currentCustomBound = false;
  private rememberSession = true;
  private loggingOut = false;
  private lastVerifiedAt = 0;

  constructor(options: AuthServiceOptions) {
    const clientRoot = resolveAuthClientRoot(options.clientRoot);
    this.authEnforced = options.authEnforced;
    this.configStore = new AuthClientConfigStore(clientRoot);
    this.sessionStore = options.sessionStore ?? new AuthSessionStore(clientRoot);
    this.workspaceResolver = new WorkspaceResolver(clientRoot, options.workspacesRoot);
    this.provider = options.provider ?? new HttpAuthProvider();
    this.hooks = options.hooks;
    this.serverUrl = this.configStore.loadServerUrl();
  }

  isEnforced(): boolean {
    return this.authEnforced;
  }

  isAuthenticated(): boolean {
    return Boolean(
      !this.loggingOut &&
        this.currentUser &&
        this.currentToken &&
        this.currentWorkspaceDir &&
        this.currentExpiresAt &&
        Date.now() < this.currentExpiresAt,
    );
  }

  activeWorkspaceDir(): string | null {
    return this.currentWorkspaceDir;
  }

  getState(): AuthSessionState {
    return {
      authEnforced: this.authEnforced,
      authenticated: this.isAuthenticated(),
      serverUrl: this.serverUrl,
      user: this.isAuthenticated() ? this.currentUser : null,
      expiresAt: this.isAuthenticated() ? this.currentExpiresAt : null,
      workspaceDir: this.isAuthenticated() ? this.currentWorkspaceDir : null,
      customWorkspaceBound: this.isAuthenticated() ? this.currentCustomBound : false,
      rememberSession: this.rememberSession,
    };
  }

  private clearInMemorySession(): void {
    this.currentUser = null;
    this.currentToken = null;
    this.currentExpiresAt = null;
    this.currentWorkspaceDir = null;
    this.currentCustomBound = false;
    this.lastVerifiedAt = 0;
  }

  private async expireAndDisconnect(code: string, deferDisconnect = false): Promise<never> {
    this.loggingOut = true;
    try {
      this.clearInMemorySession();
      await this.sessionStore.clear().catch(() => {});
      if (this.hooks.hasActiveRuntime()) {
        if (deferDisconnect) {
          setImmediate(() => {
            void this.hooks.disconnectRuntime().catch(() => {});
          });
        } else {
          await this.hooks.disconnectRuntime().catch(() => {});
        }
      }
    } finally {
      this.loggingOut = false;
    }
    throw new Blocked(code);
  }

  async ensureSessionActive(options?: { deferDisconnect?: boolean }): Promise<void> {
    const deferDisconnect = options?.deferDisconnect ?? false;
    if (this.loggingOut) throw new Blocked('AUTH_REQUIRED');
    if (!this.currentUser || !this.currentToken || !this.currentWorkspaceDir || !this.currentExpiresAt) {
      throw new Blocked('AUTH_REQUIRED');
    }
    if (Date.now() >= this.currentExpiresAt) {
      await this.expireAndDisconnect('AUTH_SESSION_EXPIRED', deferDisconnect);
    }
    if (Date.now() - this.lastVerifiedAt < SESSION_REVERIFY_TTL_MS) {
      return;
    }
    const tokenAtCall = this.currentToken;
    try {
      const me = await this.provider.me(this.serverUrl, tokenAtCall);
      if (this.loggingOut || this.currentToken !== tokenAtCall) return;
      this.currentUser = me.user;
      this.currentExpiresAt = me.expiresAt;
      this.lastVerifiedAt = Date.now();
    } catch (error) {
      if (this.loggingOut || this.currentToken !== tokenAtCall) return;
      if (error instanceof Blocked && (error.code === 'AUTH_SESSION_EXPIRED' || error.code === 'AUTH_ACCOUNT_DISABLED')) {
        await this.expireAndDisconnect(error.code, deferDisconnect);
      }
      // Transient network errors do not interrupt an already-connected local workspace.
      this.lastVerifiedAt = Date.now() - (SESSION_REVERIFY_TTL_MS - 15_000);
    }
  }

  private async persistIfRequested(remember: boolean): Promise<boolean> {
    if (!remember || !this.currentUser || !this.currentToken || !this.currentExpiresAt) {
      await this.sessionStore.clear().catch(() => {});
      return false;
    }
    try {
      await this.sessionStore.save({
        serverUrl: this.serverUrl,
        accessToken: this.currentToken,
        userId: this.currentUser.id,
        expiresAt: this.currentExpiresAt,
      });
      return true;
    } catch {
      return false;
    }
  }

  private async activateAuthenticatedUser(
    user: AuthUser,
    accessToken: string,
    expiresAt: number,
    remember: boolean,
  ): Promise<{ auth: AuthSessionState; status: unknown }> {
    if (this.hooks.hasActiveRuntime()) {
      await this.hooks.disconnectRuntime();
    }
    const workspace = this.workspaceResolver.resolveForUser(user.id);
    let status: unknown;
    try {
      status = await this.hooks.connectRuntime(workspace.runtimeDir, workspace.needsInitialize);
      this.workspaceResolver.claimOwner(workspace.runtimeDir, user.id);
    } catch (error) {
      this.clearInMemorySession();
      if (this.hooks.hasActiveRuntime()) {
        await this.hooks.disconnectRuntime().catch(() => {});
      }
      throw error;
    }
    this.currentUser = user;
    this.currentToken = accessToken;
    this.currentExpiresAt = expiresAt;
    this.currentWorkspaceDir = workspace.runtimeDir;
    this.currentCustomBound = workspace.customBound;
    this.lastVerifiedAt = Date.now();
    this.rememberSession = await this.persistIfRequested(remember);
    return { auth: this.getState(), status };
  }

  async dispatch(command: AuthCommand): Promise<unknown> {
    switch (command.action) {
      case 'getState':
        return this.getState();

      case 'checkHealth': {
        const targetUrl = command.serverUrl ? validateAuthServerUrl(command.serverUrl) : this.serverUrl;
        const result = await this.provider.health(targetUrl);
        return { ...result, serverUrl: targetUrl };
      }

      case 'setServerUrl': {
        requireSafe(!this.isAuthenticated(), 'AUTH_LOGOUT_REQUIRED');
        this.serverUrl = this.configStore.saveServerUrl(command.serverUrl);
        return this.getState();
      }

      case 'register': {
        const targetUrl = command.serverUrl ? validateAuthServerUrl(command.serverUrl) : this.serverUrl;
        if (command.serverUrl && this.isAuthenticated()) {
          requireSafe(targetUrl === this.serverUrl, 'AUTH_LOGOUT_REQUIRED');
        }
        const res = await this.provider.register(targetUrl, {
          username: command.username,
          ...(command.email?.trim() ? { email: command.email.trim() } : {}),
          ...(command.phone?.trim() ? { phone: command.phone.trim() } : {}),
          password: command.password,
        });
        if (targetUrl !== this.serverUrl) {
          this.serverUrl = this.configStore.saveServerUrl(targetUrl);
        }
        return this.activateAuthenticatedUser(res.user, res.accessToken, res.expiresAt, command.remember !== false);
      }

      case 'login': {
        const targetUrl = command.serverUrl ? validateAuthServerUrl(command.serverUrl) : this.serverUrl;
        if (command.serverUrl && this.isAuthenticated()) {
          requireSafe(targetUrl === this.serverUrl, 'AUTH_LOGOUT_REQUIRED');
        }
        const res = await this.provider.login(targetUrl, {
          identifier: command.identifier,
          password: command.password,
        });
        if (targetUrl !== this.serverUrl) {
          this.serverUrl = this.configStore.saveServerUrl(targetUrl);
        }
        return this.activateAuthenticatedUser(res.user, res.accessToken, res.expiresAt, command.remember !== false);
      }

      case 'restore': {
        if (this.isAuthenticated() && this.currentToken) {
          try {
            const me = await this.provider.me(this.serverUrl, this.currentToken);
            this.currentUser = me.user;
            this.currentExpiresAt = me.expiresAt;
            this.lastVerifiedAt = Date.now();
            if (!this.hooks.hasActiveRuntime() && this.currentWorkspaceDir) {
              const workspace = this.workspaceResolver.resolveForUser(me.user.id);
              const status = await this.hooks.connectRuntime(workspace.runtimeDir, workspace.needsInitialize);
              this.workspaceResolver.claimOwner(workspace.runtimeDir, me.user.id);
              this.currentWorkspaceDir = workspace.runtimeDir;
              this.currentCustomBound = workspace.customBound;
              return { auth: this.getState(), status };
            }
            const status = this.currentWorkspaceDir
              ? await this.hooks.connectRuntime(this.currentWorkspaceDir, false)
              : null;
            return { auth: this.getState(), status };
          } catch (error) {
            if (error instanceof Blocked && (error.code === 'AUTH_SESSION_EXPIRED' || error.code === 'AUTH_ACCOUNT_DISABLED')) {
              await this.sessionStore.clear().catch(() => {});
              this.clearInMemorySession();
              if (this.hooks.hasActiveRuntime()) await this.hooks.disconnectRuntime().catch(() => {});
              return { auth: this.getState(), status: null };
            }
            throw error;
          }
        }

        const saved = await this.sessionStore.load();
        if (!saved) {
          return { auth: this.getState(), status: null };
        }
        let targetUrl: string;
        try {
          targetUrl = validateAuthServerUrl(saved.serverUrl);
        } catch {
          await this.sessionStore.clear().catch(() => {});
          return { auth: this.getState(), status: null };
        }

        try {
          const me = await this.provider.me(targetUrl, saved.accessToken);
          this.serverUrl = targetUrl;
          return await this.activateAuthenticatedUser(me.user, saved.accessToken, me.expiresAt, true);
        } catch (error) {
          if (error instanceof Blocked && (error.code === 'AUTH_SESSION_EXPIRED' || error.code === 'AUTH_ACCOUNT_DISABLED')) {
            await this.sessionStore.clear().catch(() => {});
            this.clearInMemorySession();
            return { auth: this.getState(), status: null };
          }
          throw error;
        }
      }

      case 'logout': {
        this.loggingOut = true;
        const token = this.currentToken;
        const url = this.serverUrl;
        try {
          if (this.hooks.hasActiveRuntime()) {
            await this.hooks.disconnectRuntime();
          }
          this.clearInMemorySession();
          await this.sessionStore.clear().catch(() => {});
          if (token) {
            await this.provider.logout(url, token).catch(() => {});
          }
          return { auth: this.getState() };
        } finally {
          this.loggingOut = false;
        }
      }

      case 'changePassword': {
        requireSafe(this.isAuthenticated() && this.currentToken && this.currentUser, 'AUTH_REQUIRED');
        const rotated = await this.provider.changePassword(this.serverUrl, this.currentToken, {
          currentPassword: command.currentPassword,
          newPassword: command.newPassword,
        });
        this.currentToken = rotated.accessToken;
        this.currentExpiresAt = rotated.expiresAt;
        this.lastVerifiedAt = Date.now();
        if (this.rememberSession) {
          await this.persistIfRequested(true);
        }
        return { auth: this.getState() };
      }

      case 'bindWorkspace': {
        requireSafe(this.isAuthenticated() && this.currentUser, 'AUTH_REQUIRED');
        const userId = this.currentUser.id;
        const previousRuntime = this.currentWorkspaceDir;
        const target = this.workspaceResolver.prepareBindTarget(userId, command.runtime);
        if (this.hooks.hasActiveRuntime()) {
          await this.hooks.disconnectRuntime();
        }
        try {
          const status = await this.hooks.connectRuntime(target.runtimeDir, target.needsInitialize);
          this.workspaceResolver.claimOwner(target.runtimeDir, userId);
          this.workspaceResolver.commitBinding(userId, target.customBound ? target.runtimeDir : null);
          this.currentWorkspaceDir = target.runtimeDir;
          this.currentCustomBound = target.customBound;
          return { auth: this.getState(), status };
        } catch (error) {
          if (this.hooks.hasActiveRuntime()) {
            await this.hooks.disconnectRuntime().catch(() => {});
          }
          if (previousRuntime) {
            await this.hooks.connectRuntime(previousRuntime, false).catch(() => {});
          }
          throw error;
        }
      }
    }
  }
}
