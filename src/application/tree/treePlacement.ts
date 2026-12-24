import i18next from "i18next";
import { toast } from "sonner";
import { getProjectRevision } from "@/application/project/currentProjectAuthority";
import { getWorkspaceBindingRevision } from "@/runtime/workspaceIdentity";

export class TreePlacementRefused extends Error {}

export function notifyTreePlacementFailure(): void {
  toast.error(i18next.t("mobileWorkspace.scenes.actionFailed"));
}

export function capturePlacementScope(): () => boolean {
  const project = getProjectRevision();
  const workspace = getWorkspaceBindingRevision();
  return () =>
    project === getProjectRevision() &&
    workspace === getWorkspaceBindingRevision();
}

// 構成案の確定後に読み直せなかった場合は、次の変更枠で採番前に読み直す。
let refresh: (() => Promise<void>) | undefined;
export function setPlacementRefresh(reload?: () => Promise<void>): void {
  const current = capturePlacementScope();
  refresh =
    reload &&
    (async () => {
      if (current()) await reload();
      refresh = undefined;
    });
}
export const pendingPlacementRefresh = () => refresh;

let tail: Promise<boolean> | undefined;
let pendingMove: Promise<boolean> | undefined;
export const pendingTreeMove = () => pendingMove;

/** 採番から再読込・履歴登録までを、作者と構成案の受付順で実行する。 */
export async function runTreePlacement<T>(
  kind: "move" | "plan" | "replay",
  operation: () => Promise<T>,
): Promise<T> {
  const previous = tail;
  let finish!: (success: boolean) => void;
  const done = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  tail = done;
  let committed = false;
  if (kind === "move") pendingMove = done;
  const current = capturePlacementScope();
  try {
    if (previous) await previous;
    if (!current()) throw new TreePlacementRefused();
    const value = await operation();
    committed = true;
    return value;
  } finally {
    if (tail === done) tail = undefined;
    if (pendingMove === done) pendingMove = undefined;
    finish(committed);
  }
}
