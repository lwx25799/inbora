import type { Dispatch, SetStateAction } from "react";
import type * as React from "react";
import { DEFAULT_ACCOUNT_ID } from "../../src/contracts/account.js";
import type { DesktopPageId } from "@/components/AppSidebar";
import { AccountsView } from "@/views/AccountsView";
import { AnalyticsView } from "@/views/AnalyticsView";
import { AutomationView } from "@/views/AutomationView";
import { KnowledgePageView } from "@/views/KnowledgePageView";
import { ModelsPageView } from "@/views/ModelsPageView";
import { OverviewView } from "@/views/OverviewView";
import { RuntimeView, type RuntimeTabId } from "@/views/RuntimeView";
import { SystemSettingsView } from "@/views/SystemSettingsView";
import type { useBusinessPrompts } from "@/useBusinessPrompts";
import type { AuditRow } from "@/useWorkbenchRefresh";
import type { AuthSessionState } from "@/auth-client";
import type {
  AccountSummary,
  ActiveWorkbenchAccount,
  DiagnosticsSnapshot,
  Inbox,
  Status,
} from "@/api";

export interface PageContentProps {
  page: Exclude<DesktopPageId, "inbox">;
  sessionKey: string;
  status: Status;
  diagnostics?: DiagnosticsSnapshot | null | undefined;
  runtime: string;
  inboxSummary: Inbox;
  busy: string;
  error: string;
  notice: string;
  theme: "light" | "dark";
  pendingAutoReply: boolean | null;
  hasUnsavedDraft: boolean;
  activeAccount: ActiveWorkbenchAccount | null;
  accounts?: AccountSummary[];
  promptsState: ReturnType<typeof useBusinessPrompts>;
  audit: AuditRow[];
  auditPage: number;
  setAuditPage: Dispatch<SetStateAction<number>>;
  runtimeTab: RuntimeTabId;
  onRuntimeTabChange: (tab: RuntimeTabId) => void;
  act: (label: string, fn: () => Promise<void>) => Promise<void>;
  updateStatus: (status: Status) => void;
  updateProviders: (next: Status, previous: Status) => void;
  onNavigate: (page: DesktopPageId) => void;
  onSync: () => void;
  onSelectEvent: (eventId: string) => void;
  onToggleAuto: (enabled: boolean) => Promise<void>;
  onToggleAccountAuto?: ((accountRef: string, enabled: boolean) => Promise<void>) | undefined;
  onResourceTierChanged?: (() => void | Promise<void>) | undefined;
  onSelectWorkbenchAccount: (account: AccountSummary | null, options?: { stayOnPage?: boolean }) => void;
  onAccountsChanged?: ((accounts: AccountSummary[]) => void) | undefined;
  onOpenAddAccount?: (() => void) | undefined;
  onOpenAccountDetail?: ((account: AccountSummary) => void) | undefined;
  onToggleTheme: () => void;
  onEmergencyStop: () => void;
  onReconnect: () => Promise<void>;
  authState?: AuthSessionState | null | undefined;
  onLogout?: (() => Promise<void>) | undefined;
  onChangePassword?: ((currentPassword: string, newPassword: string) => Promise<void>) | undefined;
  onBindWorkspace?: ((runtime: string | null) => Promise<void>) | undefined;
}

export function PageContent({
  page,
  sessionKey,
  status,
  diagnostics,
  runtime,
  inboxSummary,
  busy,
  error,
  notice,
  theme,
  pendingAutoReply,
  hasUnsavedDraft,
  activeAccount,
  accounts = [],
  promptsState,
  audit,
  auditPage,
  setAuditPage,
  runtimeTab,
  onRuntimeTabChange,
  act,
  updateStatus,
  updateProviders,
  onNavigate,
  onSync,
  onSelectEvent,
  onToggleAuto,
  onToggleAccountAuto,
  onResourceTierChanged,
  onSelectWorkbenchAccount,
  onAccountsChanged,
  onOpenAddAccount,
  onOpenAccountDetail,
  onToggleTheme,
  onEmergencyStop,
  onReconnect,
  authState,
  onLogout,
  onChangePassword,
  onBindWorkspace,
}: PageContentProps): React.ReactElement | null {
  switch (page) {
    case "overview":
      return (
        <OverviewView
          status={status}
          inbox={inboxSummary}
          busy={busy}
          pendingAutoReply={pendingAutoReply}
          activeAccountRef={activeAccount?.accountRef ?? DEFAULT_ACCOUNT_ID}
          accounts={accounts}
          audit={audit}
          scheduler={diagnostics?.scheduler ?? null}
          onNavigate={onNavigate}
          onSync={onSync}
          onSelectEvent={onSelectEvent}
          onToggleAuto={(enabled) => act("更新自动回复", () => onToggleAuto(enabled))}
          onToggleAccountAuto={
            onToggleAccountAuto
              ? (accountRef, enabled) => act("更新自动回复", () => onToggleAccountAuto(accountRef, enabled))
              : undefined
          }
          onOpenAddAccount={onOpenAddAccount}
          onOpenAccountDetail={onOpenAccountDetail}
        />
      );
    case "accounts":
      return (
        <AccountsView
          key={sessionKey}
          status={status}
          busy={busy}
          act={act}
          update={updateStatus}
          activeAccount={activeAccount}
          activeAccountRef={activeAccount?.accountRef}
          accounts={accounts}
          scheduler={diagnostics?.scheduler ?? null}
          onResourceTierChanged={onResourceTierChanged}
          onAccountsChanged={onAccountsChanged}
          onOpenAddAccount={onOpenAddAccount}
          onOpenAccountDetail={onOpenAccountDetail}
          onSelectWorkbenchAccount={onSelectWorkbenchAccount}
          onNavigate={onNavigate}
        />
      );
    case "automation":
      return (
        <AutomationView
          key={sessionKey}
          status={status}
          busy={busy}
          error={error}
          notice={notice}
          act={act}
          update={updateStatus}
          promptsState={promptsState}
          toggleAuto={onToggleAuto}
          pendingAutoReply={pendingAutoReply}
        />
      );
    case "knowledge":
      return <KnowledgePageView key={sessionKey} status={status} busy={busy} />;
    case "models":
      return (
        <ModelsPageView
          key={sessionKey}
          status={status}
          updateProviders={updateProviders}
        />
      );
    case "runtime":
      return (
        <RuntimeView
          status={status}
          audit={audit}
          auditPage={auditPage}
          setAuditPage={setAuditPage}
          tab={runtimeTab}
          onTabChange={onRuntimeTabChange}
          accounts={accounts}
          scheduler={diagnostics?.scheduler ?? null}
          fleetBrowserResources={diagnostics?.fleetBrowserResources ?? null}
        />
      );
    case "analytics":
      return (
        <AnalyticsView
          key={sessionKey}
          activeAccountRef={activeAccount?.accountRef ?? DEFAULT_ACCOUNT_ID}
        />
      );
    case "settings":
      return (
        <SystemSettingsView
          key={sessionKey}
          status={status}
          runtime={runtime}
          busy={busy}
          hasUnsavedDraft={hasUnsavedDraft}
          theme={theme}
          onToggleTheme={onToggleTheme}
          act={act}
          update={updateStatus}
          stop={onEmergencyStop}
          reconnect={onReconnect}
          authState={authState}
          onLogout={onLogout}
          onChangePassword={onChangePassword}
          onBindWorkspace={onBindWorkspace}
        />
      );
    default:
      return null;
  }
}
