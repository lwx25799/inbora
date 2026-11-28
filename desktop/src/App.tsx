import { useCallback, useEffect, useRef, useState } from "react";
import { InboxList } from "./InboxList";
import { ReplyDetail } from "./ReplyDetail";
import { DEFAULT_ACCOUNT_ID } from "../../src/contracts/account.js";
import { AppSidebar, type DesktopPageId } from "./components/AppSidebar";
import { AuthScreen } from "./components/AuthScreen";
import { ConnectScreen } from "./components/ConnectScreen";
import { TopBar } from "./components/TopBar";
import { WorkspaceBanners } from "./components/WorkspaceBanners";
import { WorkspaceSheets } from "./components/WorkspaceSheets";
import {
  InboxRightPanel,
  type InboxInspectorTab,
} from "./components/InboxRightPanel";
import { Spinner } from "./components/ui/spinner";
import { PageContent } from "./PageContent";
import type { RuntimeTabId } from "./views/RuntimeView";
import { businessPrompts, samePrompts } from "./settings-form-sync";
import { canContinueReply } from "./reply-editor-draft";
import { useAuthSession } from "./useAuthSession";
import { useBusinessPrompts } from "./useBusinessPrompts";
import {
  buildTopBarNotices,
  focusMainHeading,
  hasBlockingModalOpen,
  isStickyNotice,
  normalizeWorkbenchAccount,
  readInitialTheme,
  UNSAVED_DRAFT_SWITCH_ERROR,
  UNSAVED_DRAFT_WORKSPACE_ERROR,
  useAccountsDirectory,
  usePaletteShortcut,
} from "./useAccountsDirectory";
import { useReplyWorkspace } from "./useReplyWorkspace";
import { useWorkbenchRefresh, type AuditRow } from "./useWorkbenchRefresh";
import {
  explain,
  request,
  requestForAccount,
  runtimeSession,
  setActiveWorkbenchAccount,
  type AccountSummary,
  type ActiveWorkbenchAccount,
  type BusinessPrompts,
  type Inbox,
  type Status,
} from "./api";

export function App() {
  const [runtime, setRuntime] = useState("");
  const [initialize, setInitialize] = useState(false);
  const [consent, setConsent] = useState(false);
  const [version, setVersion] = useState("");
  const [status, setStatus] = useState<Status | null>(null);
  // Default to overview to align with the formal 9-page workbench visual baseline.
  const [page, setPage] = useState<DesktopPageId>("overview");
  const [theme, setTheme] = useState<"light" | "dark">(readInitialTheme);
  const [collapsed, setCollapsed] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth <= 1024 : false,
  );
  const [inspectorOpen, setInspectorOpen] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1120 : true,
  );
  const [inspectorTab, setInspectorTab] = useState<InboxInspectorTab>("customer");
  const [channel, setChannel] = useState<"ALL" | "COMMENT_NOTIFICATION" | "DIRECT_MESSAGE">("ALL");
  const [filter, setFilter] = useState<"ALL" | "UNREAD" | "PENDING" | "MANUAL_ONLY" | "CONFIRMED">(
    "UNREAD",
  );
  const [pageNumber, setPageNumber] = useState(0);
  const [inbox, setInbox] = useState<Inbox>({ items: [], total: 0, page: 0, pageSize: 20 });
  const [inboxSummary, setInboxSummary] = useState<Inbox>({
    items: [],
    total: 0,
    page: 0,
    pageSize: 20,
  });
  const [unreadCount, setUnreadCount] = useState(0);
  const [runtimeTab, setRuntimeTab] = useState<RuntimeTabId>("diagnostics");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [safetyNotice, setSafetyNotice] = useState("");
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [recoveryModalActive, setRecoveryModalActive] = useState(false);
  const [dismissedSyncKey, setDismissedSyncKey] = useState("");
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [overviewAudit, setOverviewAudit] = useState<AuditRow[]>([]);
  const [auditPage, setAuditPage] = useState(0);
  const [activeAccount, setActiveAccount] = useState<ActiveWorkbenchAccount | null>(null);
  const [addAccountOpen, setAddAccountOpen] = useState(false);
  const [detailAccount, setDetailAccount] = useState<AccountSummary | null>(null);
  const [pendingAutoReply, setPendingAutoReply] = useState<boolean | null>(null);
  const autoReplyUpdating = useRef(false);
  const accountSwitchSeq = useRef(0);
  const pendingSwitchRef = useRef<string | null | undefined>(undefined);
  const activeAccountRef = useRef<ActiveWorkbenchAccount | null>(null);
  activeAccountRef.current = activeAccount;
  const hasUnsavedDraftRef = useRef(false);
  const pendingPageFocusRef = useRef<DesktopPageId | null>(null);
  const connected = !!status;

  const setAppNotice = useCallback((next: string) => {
    if (!next) {
      setNotice("");
      return;
    }
    if (isStickyNotice(next)) {
      setSafetyNotice(next);
      setNotice("");
      return;
    }
    setNotice(next);
  }, []);

  const handleRecoveryActiveChange = useCallback((active: boolean) => {
    setRecoveryModalActive(active);
    if (active) setPaletteOpen(false);
  }, []);

  const workspace = useReplyWorkspace({
    connected,
    status,
    runtime,
    inbox,
    error,
    setStatus,
    setError,
    setNotice: setAppNotice,
  });
  hasUnsavedDraftRef.current = workspace.hasUnsavedDraft;

  function updatePrompts(session: string, prompts: BusinessPrompts) {
    setStatus((current) =>
      current && workspace.devRecovery.isCurrent() && runtimeSession(current) === session
        ? { ...current, settings: { ...current.settings, ...prompts } }
        : current,
    );
  }

  const promptsState = useBusinessPrompts({
    status,
    devRecoveryGeneration: workspace.devRecovery.generation,
    devRecoveryRestoring: workspace.devRecovery.restoring,
    updatePrompts,
  });

  useWorkbenchRefresh({
    connected,
    activeAccountRef: activeAccount?.accountRef,
    status,
    selected: workspace.selected,
    channel,
    filter,
    pageNumber,
    page,
    runtimeTab,
    auditPage,
    notice: notice || safetyNotice,
    sendStatus: workspace.send?.status,
    readThread: (alive) => workspace.refreshThread(undefined, alive),
    setStatus,
    setInbox,
    setInboxSummary,
    setUnreadCount,
    setAudit,
    setOverviewAudit,
    setError,
  });

  const { accounts, refreshAccounts, setAccounts } = useAccountsDirectory(connected, status);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    try {
      localStorage.setItem("inbora-theme", theme);
    } catch {
      // Ignore restricted WebView storage errors.
    }
  }, [theme]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 1024px)");
    const syncCollapsed = (matches: boolean) => setCollapsed(matches);
    syncCollapsed(media.matches);
    const onChange = (event: MediaQueryListEvent) => syncCollapsed(event.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  const resetWorkspaceUi = useCallback(() => {
    setActiveAccount(null);
    setPageNumber(0);
    setInboxSummary({ items: [], total: 0, page: 0, pageSize: 20 });
    setAudit([]);
    setOverviewAudit([]);
    setAuditPage(0);
    setPage("overview");
  }, []);

  const auth = useAuthSession({
    setRuntime,
    setVersion,
    setStatus,
    setError,
    setNotice: setAppNotice,
    setInbox,
    setUnreadCount,
    clearSelection: workspace.clearSelection,
    onResetWorkspaceUi: resetWorkspaceUi,
  });

  const flushBeforeDisconnect = useCallback(async () => {
    await workspace.flushDraftBeforeAutoToggle();
    if (workspace.thread?.ownership.isMine && canContinueReply(workspace.thread)) {
      await workspace.closeDialog();
    }
  }, [workspace]);

  usePaletteShortcut(connected, recoveryModalActive, setPaletteOpen);

  useEffect(() => {
    if (pendingPageFocusRef.current !== page) return;
    pendingPageFocusRef.current = null;
    focusMainHeading();
  }, [page]);

  useEffect(() => {
    if (!notice || error || busy) return;
    const timer = setTimeout(() => setNotice(""), 5_000);
    return () => clearTimeout(timer);
  }, [notice, error, busy]);

  async function act(label: string, fn: () => Promise<void>) {
    setBusy(label);
    setError("");
    setAppNotice("");
    try {
      await fn();
    } catch (cause) {
      setError(explain(cause));
    } finally {
      setBusy("");
    }
  }

  function toggleTheme() {
    setTheme((current) => (current === "dark" ? "light" : "dark"));
  }

  async function toggleAuto(enabled: boolean) {
    if (autoReplyUpdating.current) return;
    autoReplyUpdating.current = true;
    setPendingAutoReply(enabled);
    const reqAccountKey = activeAccountRef.current?.accountRef ?? null;
    try {
      await workspace.flushDraftBeforeAutoToggle();
      const nextStatus = await request<Status>({ command: "setAutomaticReply", enabled });
      if ((activeAccountRef.current?.accountRef ?? null) === reqAccountKey) {
        setStatus(nextStatus);
        await workspace.refreshThread();
      }
    } finally {
      autoReplyUpdating.current = false;
      setPendingAutoReply(null);
    }
  }

  async function navigatePage(next: DesktopPageId) {
    if (
      page === "inbox" &&
      next !== "inbox" &&
      workspace.thread?.ownership.isMine &&
      canContinueReply(workspace.thread)
    ) {
      await workspace.closeDialog();
    }
    if (
      next !== page &&
      status?.sync.runId &&
      !status.sync.running &&
      status.sync.results.length > 0 &&
      status.sync.results.every((result) => result.state === "SUCCEEDED")
    ) {
      setDismissedSyncKey(
        `${status.sync.runId}:${status.sync.results.map((result) => `${result.source}:${result.state}:${result.error ?? ""}`).join("|")}`,
      );
    }
    setPage(next);
  }

  async function emergencyStop() {
    await request({ command: "emergencyStop" });
    setStatus((current) =>
      current
        ? {
            ...current,
            paused: true,
            automation: current.automation
              ? { ...current.automation, emergencyStopped: true }
              : current.automation,
          }
        : current,
    );
    setAppNotice("全局急停已生效，后台收取与自动回复已停止；已提交消息仅做结果核对，不会重复发送。");
    await workspace.refreshThread();
  }

  async function selectWorkbenchAccount(
    account: AccountSummary | null,
    options?: { stayOnPage?: boolean },
  ): Promise<boolean> {
    const next = normalizeWorkbenchAccount(account);
    const nextKey = next?.accountRef ?? null;
    const prevKey = activeAccountRef.current?.accountRef ?? null;
    if (nextKey === prevKey && pendingSwitchRef.current === undefined) {
      if (next && !options?.stayOnPage) setPage("inbox");
      return true;
    }
    if (pendingSwitchRef.current === nextKey) return false;
    if (hasUnsavedDraftRef.current) {
      setError(UNSAVED_DRAFT_SWITCH_ERROR);
      return false;
    }
    const seq = ++accountSwitchSeq.current;
    pendingSwitchRef.current = nextKey;
    try {
      const nextStatus = await requestForAccount<Status>(nextKey ?? DEFAULT_ACCOUNT_ID, {
        command: "getStatus",
      });
      if (accountSwitchSeq.current !== seq || hasUnsavedDraftRef.current) {
        if (hasUnsavedDraftRef.current && accountSwitchSeq.current === seq) {
          setError(UNSAVED_DRAFT_SWITCH_ERROR);
        }
        return false;
      }
      if (workspace.thread?.ownership.isMine && canContinueReply(workspace.thread)) {
        await workspace.closeDialog();
        if (accountSwitchSeq.current !== seq || hasUnsavedDraftRef.current) {
          if (hasUnsavedDraftRef.current && accountSwitchSeq.current === seq) {
            setError(UNSAVED_DRAFT_SWITCH_ERROR);
          }
          return false;
        }
      }
      setActiveWorkbenchAccount(next);
      setActiveAccount(next);
      activeAccountRef.current = next;
      setStatus(nextStatus);
      workspace.clearSelection();
      setPageNumber(0);
      setInbox({ items: [], total: 0, page: 0, pageSize: 20 });
      setInboxSummary({ items: [], total: 0, page: 0, pageSize: 20 });
      setUnreadCount(0);
      setAudit([]);
      setOverviewAudit([]);
      setAuditPage(0);
      if (next) {
        if (!options?.stayOnPage) setPage("inbox");
        setAppNotice(`已切换工作台至「${next.displayLabel}」。`);
      } else if (!options?.stayOnPage) {
        setAppNotice("已返回主账号工作台。");
      }
      return true;
    } catch (cause) {
      if (accountSwitchSeq.current === seq) setError(explain(cause));
      return false;
    } finally {
      if (accountSwitchSeq.current === seq && pendingSwitchRef.current === nextKey) {
        pendingSwitchRef.current = undefined;
      }
    }
  }

  function syncInbox() {
    setDismissedSyncKey("");
    const reqAccountKey = activeAccountRef.current?.accountRef ?? null;
    void act("正在同步收件箱…", async () => {
      const nextStatus = await request<Status>({ command: "syncInbox" });
      if ((activeAccountRef.current?.accountRef ?? null) === reqAccountKey) {
        setStatus(nextStatus);
      }
    });
  }

  function updateProviders(next: Status, previous: Status) {
    setStatus((current) => {
      if (
        !current ||
        !workspace.devRecovery.isCurrent() ||
        runtimeSession(current) !== runtimeSession(previous) ||
        runtimeSession(next) !== runtimeSession(previous)
      ) {
        return current;
      }
      const latest = current.modelProviders;
      const incoming = next.modelProviders;
      if (
        latest &&
        (!incoming ||
          incoming.selection.selectionRevision < latest.selection.selectionRevision ||
          (incoming.listRevision ?? -1) < (latest.listRevision ?? -1) ||
          incoming.connections.some((item) =>
            latest.connections.some(
              (known) => known.id === item.id && known.version > item.version,
            ),
          ))
      ) {
        return current;
      }
      return samePrompts(current.settings, previous.settings)
        ? next
        : { ...next, settings: { ...next.settings, ...businessPrompts(current.settings) } };
    });
  }

  if (!status) {
    if (!auth.authReady) {
      return (
        <main className="flex min-h-screen w-full items-center justify-center bg-sidebar text-foreground">
          <div className="flex items-center gap-2.5 text-xs text-muted-foreground">
            <Spinner className="size-4 text-primary" />
            <span>正在检查登录状态与工作区…</span>
          </div>
        </main>
      );
    }
    if (auth.authEnforced) {
      return (
        <AuthScreen
          serverUrl={auth.authState?.serverUrl ?? ""}
          health={auth.health}
          busy={busy}
          error={error}
          version={version}
          theme={theme}
          onToggleTheme={toggleTheme}
          onLogin={(input) => void act("正在登录…", () => auth.login(input))}
          onRegister={(input) => void act("正在注册并创建工作区…", () => auth.register(input))}
          onSaveServerUrl={(url) => void act("保存认证服务端地址…", () => auth.saveServerUrl(url))}
          onCheckHealth={(url) => void auth.refreshHealth(url)}
        />
      );
    }
    return (
      <ConnectScreen
        runtime={runtime}
        initialize={initialize}
        consent={consent}
        busy={busy}
        error={error}
        version={version}
        theme={theme}
        onToggleTheme={toggleTheme}
        onRuntimeChange={setRuntime}
        onInitializeChange={setInitialize}
        onConsentChange={setConsent}
        onConnect={() =>
          void act("连接中", async () => {
            const result = await request<Status>({
              command: "connect",
              runtime,
              initialize,
              consent: true,
            });
            setStatus(result);
            localStorage.setItem("inbora-runtime", result.runtime);
          })
        }
      />
    );
  }

  const block = workspace.sendDisabled();
  const readOnly = workspace.devRecovery.restoring || status.mode === "OBSERVE" || busy === "退出登录";
  const pendingCount = unreadCount;
  const onlineAccountsCount = accounts.filter((item) => item.status === "ACTIVE").length;
  const topBarNotices = buildTopBarNotices(status, inboxSummary);
  const sessionKey = JSON.stringify([runtimeSession(status), workspace.devRecovery.generation]);

  return (
    <div className="app flex h-screen w-screen overflow-hidden bg-sidebar text-foreground">
      <a
        className="skip sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-lg focus:bg-primary focus:px-3 focus:py-1.5 focus:text-xs focus:font-medium focus:text-primary-foreground focus:shadow-md"
        href="#main-content"
      >
        跳至内容
      </a>

      <AppSidebar
        page={page}
        collapsed={collapsed}
        status={status}
        version={version}
        busy={busy}
        pendingCount={pendingCount}
        pendingAutoReply={pendingAutoReply}
        activeAccount={activeAccount}
        accounts={accounts}
        authUser={auth.authState?.user ?? null}
        onSelectPage={(next) => {
          void navigatePage(next).catch((cause) => setError(explain(cause)));
        }}
        onSetCollapsed={setCollapsed}
        onToggleAutoReply={(enabled) => {
          void act("更新自动回复", () => toggleAuto(enabled));
        }}
        onReconnect={() => {
          void act("重新连接内核", workspace.reconnect);
        }}
        onOpenPalette={() => {
          if (!recoveryModalActive && !hasBlockingModalOpen()) setPaletteOpen(true);
        }}
        onOpenAddAccount={() => {
          setAddAccountOpen(true);
        }}
        onQuickSelectAccount={(account) => {
          void selectWorkbenchAccount(account);
        }}
        onLogout={
          auth.authState?.authenticated
            ? () => {
                void act("退出登录", async () => {
                  await flushBeforeDisconnect();
                  if (hasUnsavedDraftRef.current) {
                    setPage("settings");
                    setAppNotice("检测到未保存的回复草稿，请在「系统设置」核对并确认退出登录。");
                    return;
                  }
                  await auth.logout();
                });
              }
            : undefined
        }
      />

      <main
        id="main-content"
        tabIndex={-1}
        className="workspace m-2 ml-0 flex min-w-0 flex-1 flex-col overflow-hidden rounded-2xl border border-border/80 bg-background shadow-xs outline-none"
      >
        <TopBar
          page={page}
          theme={theme}
          status={status}
          busy={busy}
          activeAccount={activeAccount}
          onlineAccountsCount={onlineAccountsCount}
          notices={topBarNotices}
          onSelectNotice={(item) => {
            if (item.eventId) {
              workspace.choose(item.eventId);
              setPage("inbox");
            } else {
              void navigatePage(item.targetPage).catch((cause) => setError(explain(cause)));
            }
          }}
          onReturnPrimaryAccount={() => {
            void selectWorkbenchAccount(null);
          }}
          onSync={syncInbox}
          onToggleTheme={toggleTheme}
          onOpenPalette={() => {
            if (!recoveryModalActive && !hasBlockingModalOpen()) setPaletteOpen(true);
          }}
          onNavigate={(next) => {
            void navigatePage(next).catch((cause) => setError(explain(cause)));
          }}
        />

        <WorkspaceBanners
          status={status}
          busy={busy}
          error={error}
          notice={notice}
          safetyNotice={safetyNotice}
          dismissedSyncKey={dismissedSyncKey}
          act={act}
          updateStatus={setStatus}
          onDismissSync={setDismissedSyncKey}
          onClearSafetyNotice={() => setSafetyNotice("")}
          onClearError={() => setError("")}
          onClearNotice={() => setNotice("")}
          onRecoveryActiveChange={handleRecoveryActiveChange}
        />

        {page === "inbox" ? (
          <div className="inbox-layout flex min-h-0 flex-1 overflow-hidden">
            <InboxList
              inbox={inbox}
              accountRef={activeAccount?.accountRef ?? DEFAULT_ACCOUNT_ID}
              accountUnreadTotal={unreadCount}
              selected={workspace.selected}
              selectedGroup={
                workspace.thread?.event.id === workspace.selected
                  ? workspace.thread.groupKey
                  : undefined
              }
              channel={channel}
              setChannel={setChannel}
              filter={filter}
              setFilter={setFilter}
              pageNumber={pageNumber}
              setPageNumber={setPageNumber}
              choose={workspace.choose}
              markingRead={!!busy}
              markRead={() =>
                void act("正在标记已读…", async () => {
                  await request({ command: "markInboxRead" });
                  setPageNumber(0);
                  setNotice("已全部标为已读。消息和回复记录仍保留。");
                })
              }
            />
            <ReplyDetail
              detailElement={workspace.detailElement}
              dialogElement={workspace.dialogElement}
              thread={workspace.thread}
              status={status}
              setStatus={setStatus}
              selected={workspace.selected}
              choose={workspace.choose}
              busy={busy}
              act={act}
              setNotice={setAppNotice}
              openDialog={workspace.openDialog}
              closeDialog={workspace.closeDialog}
              readOnly={readOnly}
              localDraft={workspace.localDraft}
              saving={workspace.saving}
              dirty={workspace.dirty}
              error={error}
              notice={notice || safetyNotice}
              text={workspace.text}
              suggestionId={workspace.suggestionId}
              setText={workspace.updateEditorText}
              setSuggestionId={workspace.updateEditorSuggestion}
              refreshThread={() => workspace.refreshThread()}
              block={block}
              send={workspace.send}
              sendCurrentText={workspace.sendCurrentText}
              accountLabel={activeAccount?.displayLabel}
              accountPlatform={activeAccount?.platform}
              inspectorOpen={inspectorOpen}
              onToggleInspector={() => setInspectorOpen(open => !open)}
              onOpenKnowledgeTab={() => {
                setInspectorTab("knowledge");
                setInspectorOpen(true);
              }}
            />
            <InboxRightPanel
              open={inspectorOpen}
              activeTab={inspectorTab}
              onTabChange={setInspectorTab}
              onClose={() => setInspectorOpen(false)}
              thread={workspace.thread}
              status={status}
              activeAccountRef={activeAccount?.accountRef ?? DEFAULT_ACCOUNT_ID}
              busy={Boolean(busy)}
              accountLabel={activeAccount?.displayLabel}
              accountPlatform={activeAccount?.platform}
              readOnly={readOnly}
              block={block}
              send={workspace.send}
              onInsertKnowledge={snippet => {
                const next = workspace.text.trimEnd()
                  ? `${workspace.text.trimEnd()}\n${snippet}`
                  : snippet;
                workspace.updateEditorText(next);
                setAppNotice("已将知识片段插入当前编辑框。");
              }}
            />
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <PageContent
              page={page}
              sessionKey={sessionKey}
              status={status}
              runtime={runtime}
              inboxSummary={inboxSummary}
              busy={busy}
              error={error}
              notice={notice}
              theme={theme}
              pendingAutoReply={pendingAutoReply}
              hasUnsavedDraft={workspace.hasUnsavedDraft}
              activeAccount={activeAccount}
              accounts={accounts}
              promptsState={promptsState}
              audit={page === "overview" ? overviewAudit : audit}
              auditPage={auditPage}
              setAuditPage={(next) => {
                setAudit([]);
                setAuditPage(next);
              }}
              runtimeTab={runtimeTab}
              onRuntimeTabChange={setRuntimeTab}
              act={act}
              updateStatus={setStatus}
              updateProviders={updateProviders}
              onNavigate={(next) => {
                void navigatePage(next).catch((cause) => setError(explain(cause)));
              }}
              onSync={syncInbox}
              onSelectEvent={(eventId) => {
                workspace.choose(eventId);
                setPage("inbox");
              }}
              onToggleAuto={toggleAuto}
              onSelectWorkbenchAccount={(account, options) => {
                void selectWorkbenchAccount(account, options);
              }}
              onAccountsChanged={setAccounts}
              onOpenAddAccount={() => {
                setAddAccountOpen(true);
              }}
              onOpenAccountDetail={(account) => {
                setDetailAccount(account);
              }}
              onToggleTheme={toggleTheme}
              onEmergencyStop={() =>
                void emergencyStop().catch((cause) => setError(explain(cause)))
              }
              onReconnect={workspace.reconnect}
              authState={auth.authState}
              onLogout={async () => {
                await flushBeforeDisconnect();
                if (hasUnsavedDraftRef.current) {
                  setError(UNSAVED_DRAFT_WORKSPACE_ERROR);
                  return;
                }
                await auth.logout();
              }}
              onChangePassword={auth.changePassword}
              onBindWorkspace={async (dir) => {
                await flushBeforeDisconnect();
                if (hasUnsavedDraftRef.current) {
                  setError(UNSAVED_DRAFT_WORKSPACE_ERROR);
                  return;
                }
                await auth.bindWorkspace(dir);
              }}
            />
          </div>
        )}
      </main>

      <WorkspaceSheets
        addAccountOpen={addAccountOpen}
        onAddAccountOpenChange={setAddAccountOpen}
        detailAccount={detailAccount}
        onDetailAccountChange={setDetailAccount}
        accounts={accounts}
        runtime={runtime}
        status={status}
        busy={busy}
        onAct={act}
        onStatusUpdated={setStatus}
        onAccountCreated={async (createdNotice, createdAccount) => {
          setAppNotice(createdNotice);
          await refreshAccounts();
          if (createdAccount) {
            void selectWorkbenchAccount(createdAccount, { stayOnPage: true });
          }
        }}
        onAccountsChanged={refreshAccounts}
        onFocusAccount={(account) => selectWorkbenchAccount(account, { stayOnPage: true })}
        palette={{
          open: paletteOpen,
          theme,
          collapsed,
          syncDisabled: Boolean(busy) || status.sync.running,
          onClose: () => setPaletteOpen(false),
          onNavigate: (next) => {
            pendingPageFocusRef.current = next;
            if (next === page) {
              pendingPageFocusRef.current = null;
              focusMainHeading();
              return;
            }
            void navigatePage(next).catch((cause) => {
              if (pendingPageFocusRef.current === next) pendingPageFocusRef.current = null;
              setError(explain(cause));
            });
          },
          onSync: syncInbox,
          onToggleTheme: toggleTheme,
          onToggleCollapsed: () => setCollapsed((current) => !current),
        }}
      />
    </div>
  );
}
