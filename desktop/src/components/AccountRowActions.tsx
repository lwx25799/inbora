import { DEFAULT_ACCOUNT_ID } from '../../../src/contracts/account.js';
import {
  isOfficialApiPlatform,
  isSecondaryWebBrowserAccount,
  type AccountSummary,
} from '../api';

const hintCls = 'hint text-xs leading-relaxed text-muted-foreground';
const btnOutlineCls =
  'inline-flex h-8 shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-lg border border-input bg-popover px-3 text-xs font-medium text-foreground shadow-xs/5 transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-55 dark:bg-input/32 dark:hover:bg-input/64';
const btnPrimaryCls =
  'inline-flex h-8 shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-lg border border-primary bg-primary px-3 text-xs font-medium text-primary-foreground shadow-xs transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-55';
const btnDangerCls =
  'inline-flex h-8 shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-lg border border-destructive bg-destructive px-3 text-xs font-medium text-destructive-foreground shadow-xs transition-colors hover:bg-destructive/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-55';

export interface AccountRowActionsProps {
  account: AccountSummary;
  disabled: boolean;
  activeAccountRef?: string | undefined;
  expandedOfficial: boolean;
  webConnectorState?: string | undefined;
  confirmDisconnect: boolean;
  confirmDelete: boolean;
  onToggleExpandedOfficial: () => void;
  onSelectWorkbenchAccount?: ((account: AccountSummary | null, options?: { stayOnPage?: boolean }) => void) | undefined;
  onRequestDisconnect: () => void;
  onCancelDisconnect: () => void;
  onConfirmDisconnect: () => void;
  onRequestDelete: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => void;
  onRetryClose: () => void;
  onReactivate: () => void;
}

/** Pure element builder + component for per-account row actions, keeping shallow VDOM test harnesses working. */
export function renderAccountRowActions({
  account,
  disabled,
  activeAccountRef,
  expandedOfficial,
  webConnectorState,
  confirmDisconnect,
  confirmDelete,
  onToggleExpandedOfficial,
  onSelectWorkbenchAccount,
  onRequestDisconnect,
  onCancelDisconnect,
  onConfirmDisconnect,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onRetryClose,
  onReactivate,
}: AccountRowActionsProps) {
  const isSecondaryWeb = isSecondaryWebBrowserAccount(account.id, account.platform);
  const isOfficial = isOfficialApiPlatform(account.platform);

  if (confirmDelete) {
    return (
      <div className="mt-1 flex flex-col gap-2 rounded-lg border border-destructive/35 bg-destructive/8 p-3">
        <p className={hintCls}>
          {account.id === DEFAULT_ACCOUNT_ID
            ? '确认物理删除该主账号及相关本地数据与浏览器资料？此操作不可恢复，若有未完成或待核验发送记录将被拦截。'
            : '确认物理删除该账号及相关本地数据与浏览器资料？此操作不可恢复，若有未完成或待核验发送记录将被拦截。'}
        </p>
        <div className="row flex flex-wrap items-center gap-2">
          <button type="button" className={btnDangerCls} disabled={disabled} onClick={onConfirmDelete}>
            确认删除账号
          </button>
          <button type="button" className={btnOutlineCls} disabled={disabled} onClick={onCancelDelete}>
            取消
          </button>
        </div>
      </div>
    );
  }

  if (account.id !== DEFAULT_ACCOUNT_ID && account.status === 'ACTIVE' && confirmDisconnect) {
    return (
      <div className="mt-1 flex flex-col gap-2 rounded-lg border border-destructive/25 bg-destructive/5 p-3">
        <p className={hintCls}>确认解绑？历史消息与发送收据将完整保留。</p>
        <div className="row flex flex-wrap items-center gap-2">
          <button type="button" className={btnDangerCls} disabled={disabled} onClick={onConfirmDisconnect}>
            确认解绑
          </button>
          <button type="button" className={btnOutlineCls} onClick={onCancelDisconnect}>
            取消
          </button>
        </div>
      </div>
    );
  }

  if (account.status === 'ACTIVE') {
    return (
      <div className="row flex flex-wrap items-center gap-2 pt-0.5">
        {isOfficial && (
          <button type="button" className={btnOutlineCls} disabled={disabled} onClick={onToggleExpandedOfficial}>
            {expandedOfficial ? '收起接入管理' : '管理接入'}
          </button>
        )}
        {(isOfficial || isSecondaryWeb) && onSelectWorkbenchAccount && (
          <button
            type="button"
            className={activeAccountRef === account.accountRef ? btnPrimaryCls : btnOutlineCls}
            disabled={disabled}
            onClick={() => onSelectWorkbenchAccount(activeAccountRef === account.accountRef ? null : account)}
          >
            {activeAccountRef === account.accountRef ? '返回主账号工作台' : '切换工作台'}
          </button>
        )}
        {account.id !== DEFAULT_ACCOUNT_ID && (
          <button type="button" className={btnOutlineCls} disabled={disabled} onClick={onRequestDisconnect}>
            解绑账号
          </button>
        )}
        <button type="button" className={btnOutlineCls} disabled={disabled} onClick={onRequestDelete}>
          删除账号
        </button>
      </div>
    );
  }

  if (account.status === 'DISCONNECTED') {
    return (
      <div className="row flex flex-wrap items-center gap-2 pt-0.5">
        {(isOfficial || isSecondaryWeb) && (
          isSecondaryWeb && webConnectorState === 'CLOSING' ? (
            <button type="button" className={btnOutlineCls} disabled={disabled} onClick={onRetryClose}>
              重试关闭
            </button>
          ) : (
            <button type="button" className={btnOutlineCls} disabled={disabled} onClick={onReactivate}>
              重新启用
            </button>
          )
        )}
        <button type="button" className={btnOutlineCls} disabled={disabled} onClick={onRequestDelete}>
          删除账号
        </button>
      </div>
    );
  }

  return (
    <div className="row flex flex-wrap items-center gap-2 pt-0.5">
      <button type="button" className={btnOutlineCls} disabled={disabled} onClick={onRequestDelete}>
        删除账号
      </button>
    </div>
  );
}

export function AccountRowActions(props: AccountRowActionsProps) {
  return renderAccountRowActions(props);
}
