import { SlidersHorizontalIcon } from "lucide-react";
import type { PublicModelConnection } from "../../../src/contracts/model-providers.js";
import { ModelConnectionEditor } from "../ModelConnectionEditor";
import type { ChangeModelProviders } from "../ModelProviderSettings";
import {
  Sheet,
  SheetDescription,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "./ui/sheet";

export interface ModelEditorSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionKey: string;
  connection?: PublicModelConnection;
  change: ChangeModelProviders;
  onCreated: (id: string) => void;
  onClose: () => void;
  budgetExhausted: boolean;
  stopped: boolean;
  refreshing: boolean;
  connectionWriting?: boolean;
  selectionRevision: number;
}

export function ModelEditorSheet({
  open,
  onOpenChange,
  sessionKey,
  connection,
  change,
  onCreated,
  onClose,
  budgetExhausted,
  stopped,
  refreshing,
  connectionWriting = false,
  selectionRevision,
}: ModelEditorSheetProps) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPopup side="right" className="max-w-[540px]">
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2 font-heading">
            <SlidersHorizontalIcon className="size-4.5 text-primary" />
            {connection ? `配置模型连接 · ${connection.name}` : "新增模型连接"}
          </SheetTitle>
          <SheetDescription>
            支持配置云端公网接口地址、测通验证与密钥保存；连接凭据仅留存于本机运行目录。
          </SheetDescription>
        </SheetHeader>
        <SheetPanel>
          {open && (
            <ModelConnectionEditor
              key={sessionKey}
              connection={connection}
              change={change}
              onCreated={onCreated}
              onClose={onClose}
              budgetExhausted={budgetExhausted}
              stopped={stopped}
              hidden={false}
              refreshing={refreshing}
              connectionWriting={connectionWriting}
              selectionRevision={selectionRevision}
            />
          )}
        </SheetPanel>
      </SheetPopup>
    </Sheet>
  );
}
