import type { AccountSummary, Status } from "../api";
import { AccountDetailSheet } from "./AccountDetailSheet";
import { AddAccountSheet } from "./AddAccountSheet";
import { CommandPalette, type CommandPaletteProps } from "./CommandPalette";

export interface WorkspaceSheetsProps {
  addAccountOpen: boolean;
  onAddAccountOpenChange: (open: boolean) => void;
  detailAccount: AccountSummary | null;
  onDetailAccountChange: (account: AccountSummary | null) => void;
  runtime: string;
  status: Status;
  busy: string;
  onOpenDouyinLogin: () => Promise<void>;
  onAccountCreated: (notice: string, account?: AccountSummary) => Promise<void>;
  onAccountsChanged: () => Promise<void>;
  onFocusAccount: (account: AccountSummary) => void;
  palette: CommandPaletteProps;
}

export function WorkspaceSheets({
  addAccountOpen,
  onAddAccountOpenChange,
  detailAccount,
  onDetailAccountChange,
  runtime,
  status,
  busy,
  onOpenDouyinLogin,
  onAccountCreated,
  onAccountsChanged,
  onFocusAccount,
  palette,
}: WorkspaceSheetsProps) {
  return (
    <>
      <AddAccountSheet
        open={addAccountOpen}
        onOpenChange={onAddAccountOpenChange}
        runtime={runtime}
        disabled={Boolean(busy) || Boolean(status.automation?.emergencyStopped)}
        browserState={status.browser.state}
        onOpenDouyinLogin={onOpenDouyinLogin}
        onAccountCreated={onAccountCreated}
      />
      <AccountDetailSheet
        open={Boolean(detailAccount)}
        onOpenChange={open => {
          if (!open) onDetailAccountChange(null);
        }}
        account={detailAccount}
        status={status}
        busy={busy}
        onUpdated={onAccountsChanged}
        onFocusAccount={onFocusAccount}
      />
      <CommandPalette {...palette} />
    </>
  );
}
