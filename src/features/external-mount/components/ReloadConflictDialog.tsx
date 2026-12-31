import { useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useExternalRootStore } from "../externalRootStore";
import { resolveReloadConflict } from "../mountManager";

// 押し続けの繰り返しで、作者の見ない選択が選ばれないようにする。
function ignoreRepeatedActivation(event: React.KeyboardEvent) {
  if (event.repeat && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
  }
}

export function ReloadConflictDialog() {
  const { t } = useTranslation();
  const conflict = useExternalRootStore((s) => s.conflicts[0]);
  const pendingCount = useExternalRootStore((s) => s.conflicts.length);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const conflictKey = conflict
    ? `${conflict.rootId}:${conflict.sceneId}:${conflict.relPath}`
    : "none";

  return (
    // 答えるまで閉じない（閉じて捨てると、次の書き戻しが外の本文を消す）。
    <Dialog open={conflict != null}>
      {/* 初期フォーカスは見出しに置く。打っている最中に開いても、Space・Enter で選ばれないように。
          表示する競合が変わったら key で作り直し、見出しに焦点を戻す。 */}
      <DialogContent
        key={conflictKey}
        className="max-w-md"
        showClose={false}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          titleRef.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle ref={titleRef} tabIndex={-1} className="outline-none">
            {t("externalMount.conflictTitle")}
          </DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          {t("externalMount.conflictBody")}
        </p>
        {pendingCount > 1 && (
          <p className="text-xs text-muted-foreground">
            {t("externalMount.conflictQueue", { count: pendingCount - 1 })}
          </p>
        )}
        <div className="flex gap-2 justify-end">
          <button
            type="button"
            className="rounded border border-border px-3 py-1.5 text-sm hover:bg-accent"
            onKeyDown={ignoreRepeatedActivation}
            onClick={() => void resolveReloadConflict("keep-local")}
          >
            {t("externalMount.keepLocal")}
          </button>
          <button
            type="button"
            className="rounded bg-primary px-3 py-1.5 text-sm text-primary-foreground"
            onKeyDown={ignoreRepeatedActivation}
            onClick={() => void resolveReloadConflict("reload")}
          >
            {t("externalMount.reload")}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
