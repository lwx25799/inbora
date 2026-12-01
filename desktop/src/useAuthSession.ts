import { useCallback, useEffect, useState, type Dispatch, type SetStateAction } from 'react';
import {
  bindUserWorkspace,
  changeAccountPassword,
  checkAuthHealth,
  getAuthState,
  loginAccount,
  logoutAccount,
  registerAccount,
  restoreAuthSession,
  setAuthServerUrl,
  type AuthSessionState,
} from './auth-client';
import {
  desktopInfo,
  explain,
  restoreDesktop,
  setActiveWorkbenchAccount,
  syncRoutingStatus,
  type Inbox,
  type Status,
} from './api';

export type AuthHealthState = 'checking' | 'online' | 'offline';

interface UseAuthSessionParams {
  setRuntime: Dispatch<SetStateAction<string>>;
  setVersion: Dispatch<SetStateAction<string>>;
  setStatus: Dispatch<SetStateAction<Status | null>>;
  setError: Dispatch<SetStateAction<string>>;
  setNotice: (next: string) => void;
  setInbox: Dispatch<SetStateAction<Inbox>>;
  setUnreadCount: Dispatch<SetStateAction<number>>;
  clearSelection: () => void;
  onResetWorkspaceUi?: () => void;
}

export function useAuthSession({
  setRuntime,
  setVersion,
  setStatus,
  setError,
  setNotice,
  setInbox,
  setUnreadCount,
  clearSelection,
  onResetWorkspaceUi,
}: UseAuthSessionParams) {
  const [authEnforced, setAuthEnforced] = useState<boolean | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authState, setAuthState] = useState<AuthSessionState | null>(null);
  const [health, setHealth] = useState<AuthHealthState>('checking');

  const refreshHealth = useCallback(async (serverUrl?: string) => {
    setHealth('checking');
    try {
      await checkAuthHealth(serverUrl);
      setHealth('online');
      return true;
    } catch {
      setHealth('offline');
      return false;
    }
  }, []);

  useEffect(() => {
    let ignore = false;

    async function bootstrap() {
      try {
        const info = await desktopInfo();
        if (ignore) return;
        setVersion(info.version);

        if (info.authEnforced !== true) {
          setAuthEnforced(false);
          const restored = await restoreDesktop();
          if (ignore) return;
          setRuntime(restored.runtime);
          setVersion(restored.version);
          setStatus(restored.status);
          setError(restored.error);
          setAuthReady(true);
          return;
        }

        setAuthEnforced(true);
        for (let attempt = 0; attempt < 20; attempt++) {
          try {
            const restored = await restoreAuthSession<Status>();
            if (ignore) return;
            setAuthState(restored.auth);
            if (restored.auth.authenticated && restored.status) {
              setActiveWorkbenchAccount(null);
              syncRoutingStatus(restored.status);
              setRuntime(restored.status.runtime);
              setStatus(restored.status);
              setError('');
              setHealth('online');
            } else {
              syncRoutingStatus(null);
              setStatus(null);
              void refreshHealth(restored.auth.serverUrl);
            }
            setAuthReady(true);
            return;
          } catch (cause) {
            const code = typeof cause === 'string' ? cause : cause instanceof Error ? cause.message : '';
            if (code === 'DEV_BACKEND_RESTARTING_READ_STATUS' && attempt < 19) {
              await new Promise((resolve) => setTimeout(resolve, 250));
              continue;
            }
            if (ignore) return;
            const fallbackState = await getAuthState().catch(() => null);
            if (ignore) return;
            if (fallbackState) setAuthState(fallbackState);
            syncRoutingStatus(null);
            setStatus(null);
            setError(explain(cause));
            setHealth(code === 'AUTH_SERVER_UNREACHABLE' || code === 'AUTH_SERVER_TIMEOUT' ? 'offline' : 'checking');
            if (code !== 'AUTH_SERVER_UNREACHABLE' && code !== 'AUTH_SERVER_TIMEOUT') {
              void refreshHealth(fallbackState?.serverUrl);
            }
            setAuthReady(true);
            return;
          }
        }
      } catch {
        if (!ignore) {
          setAuthEnforced(false);
          setError('无法读取本地客户端信息，请重新连接。');
          setAuthReady(true);
        }
      }
    }

    void bootstrap();
    return () => {
      ignore = true;
    };
  }, [refreshHealth, setError, setRuntime, setStatus, setVersion]);

  const applyAuthenticatedResult = useCallback(
    (result: { auth: AuthSessionState; status: Status | null }) => {
      setActiveWorkbenchAccount(null);
      clearSelection();
      setInbox({ items: [], total: 0, page: 0, pageSize: 20 });
      setUnreadCount(0);
      onResetWorkspaceUi?.();
      setAuthState(result.auth);
      syncRoutingStatus(result.status);
      if (result.status) {
        setRuntime(result.status.runtime);
        setStatus(result.status);
      } else {
        setStatus(null);
      }
      setHealth('online');
      setError('');
    },
    [clearSelection, onResetWorkspaceUi, setError, setInbox, setRuntime, setStatus, setUnreadCount],
  );

  const login = useCallback(
    async (input: { identifier: string; password: string; remember: boolean; serverUrl?: string }) => {
      const result = await loginAccount<Status>(input);
      applyAuthenticatedResult(result);
    },
    [applyAuthenticatedResult],
  );

  const register = useCallback(
    async (input: {
      username: string;
      email?: string;
      phone?: string;
      password: string;
      remember: boolean;
      serverUrl?: string;
    }) => {
      const result = await registerAccount<Status>(input);
      applyAuthenticatedResult(result);
    },
    [applyAuthenticatedResult],
  );

  const logout = useCallback(async () => {
    const res = await logoutAccount();
    syncRoutingStatus(null);
    clearSelection();
    setInbox({ items: [], total: 0, page: 0, pageSize: 20 });
    setUnreadCount(0);
    onResetWorkspaceUi?.();
    setStatus(null);
    setRuntime('');
    setNotice('');
    setError('');
    setAuthState(res.auth);
    void refreshHealth(res.auth.serverUrl);
  }, [clearSelection, onResetWorkspaceUi, refreshHealth, setError, setInbox, setNotice, setRuntime, setStatus, setUnreadCount]);

  const changePassword = useCallback(async (currentPassword: string, newPassword: string) => {
    const res = await changeAccountPassword({ currentPassword, newPassword });
    setAuthState(res.auth);
  }, []);

  const bindWorkspace = useCallback(
    async (nextRuntime: string | null) => {
      const res = await bindUserWorkspace<Status>(nextRuntime);
      setActiveWorkbenchAccount(null);
      clearSelection();
      setInbox({ items: [], total: 0, page: 0, pageSize: 20 });
      setUnreadCount(0);
      onResetWorkspaceUi?.();
      applyAuthenticatedResult(res);
    },
    [applyAuthenticatedResult, clearSelection, onResetWorkspaceUi, setInbox, setUnreadCount],
  );

  const saveServerUrl = useCallback(
    async (serverUrl: string) => {
      const updated = await setAuthServerUrl(serverUrl);
      setAuthState(updated);
      await refreshHealth(updated.serverUrl);
    },
    [refreshHealth],
  );

  return {
    authEnforced,
    authReady,
    authState,
    health,
    refreshHealth,
    login,
    register,
    logout,
    changePassword,
    bindWorkspace,
    saveServerUrl,
  };
}
