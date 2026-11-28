import { DEFAULT_ACCOUNT_ID } from "../../../src/contracts/account.js";
import { getActiveWorkbenchAccount, requestV2, type AccountSummary, type Status } from "../api";
import { AccountDetailSheet } from "./AccountDetailSheet";
import { AddAccountSheet } from "./AddAccountSheet";
import { CommandPalette, type CommandPaletteProps } from "./CommandPalette";

export interface WorkspaceSheetsProps {
  addAccountOpen: boolean;
  onAddAccountOpenChange: (open: boolean) => void;
  detailAccount: AccountSummary | null;
  onDetailAccountChange: (account: AccountSummary | null) => void;
  accounts?: AccountSummary[] | undefined;
  runtime: string;
  status: Status;
  busy: string;
  onAct: (label: string, fn: () => Promise<void>) => Promise<void>;
  onStatusUpdated: (status: Status) => void;
  onAccountCreated: (notice: string, account?: AccountSummary) => Promise<void>;
  onAccountsChanged: () => Promise<void>;
  onFocusAccount: (account: AccountSummary) => Promise<boolean> | boolean | void;
  palette: CommandPaletteProps;
}

export function WorkspaceSheets({
  addAccountOpen,
  onAddAccountOpenChange,
  detailAccount,
  onDetailAccountChange,
  accounts,
  runtime,
  status,
  busy,
  onAct,
  onStatusUpdated,
  onAccountCreated,
  onAccountsChanged,
  onFocusAccount,
  palette,
}: WorkspaceSheetsProps) {
  const liveDetailAccount = detailAccount
    ? (accounts?.find(item => item.accountRef === detailAccount.accountRef) ?? null)
    : null;
  return (
    <>
      <AddAccountSheet
        open={addAccountOpen}
        onOpenChange={onAddAccountOpenChange}
        runtime={runtime}
        disabled={Boolean(busy) || Boolean(status.automation?.emergencyStopped)}
        emergencyStopped={Boolean(status.automation?.emergencyStopped || status.paused)}
        browserState={status.browser.state}
        accounts={accounts}
        onOpenDouyinLogin={async (target) => {
          const switched = await onFocusAccount(target);
          if (switched === false) return false;
          if ((getActiveWorkbenchAccount()?.accountRef ?? DEFAULT_ACCOUNT_ID) !== target.accountRef) {
            return false;
          }
          let opened = false;
          await onAct("打开抖音登录窗口", async () => {
            const nextStatus = await requestV2<Status>(
              { kind: "ACCOUNT", accountRef: target.accountRef },
              {
                command: "browser",
                open: true,
                mode: "headed",
                loginRecovery: true,
                manualVisible: true,
              },
              crypto.randomUUID(),
            );
            if ((getActiveWorkbenchAccount()?.accountRef ?? DEFAULT_ACCOUNT_ID) === target.accountRef) {
              onStatusUpdated(nextStatus);
            }
            opened = true;
          });
          return opened;
        }}
        onAccountCreated={onAccountCreated}
      />
      <AccountDetailSheet
        open={Boolean(liveDetailAccount)}
        onOpenChange={open => {
          if (!open) onDetailAccountChange(null);
        }}
        account={liveDetailAccount}
        status={status}
        busy={busy}
        onUpdated={onAccountsChanged}
        onFocusAccount={onFocusAccount}
      />
      <CommandPalette {...palette} />
    </>
  );
}
