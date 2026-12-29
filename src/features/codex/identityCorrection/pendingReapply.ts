import {
  deleteProjectSetting,
  getProjectSetting,
  setProjectSetting,
} from "@/features/settings/api";
import { captureWorkspaceWriteScope } from "@/features/concurrency/mutationAuthority";
import { captureRuleWorkspace } from "../reviewWorkspace";
import { CODEX_PENDING_REAPPLY_SETTING_KEY } from "./pendingReapplyKey";

/** 当て直しが済んでいない版の保存の上限（これを超えたら古い方から捨てる）。 */
const MAX_PENDING = 64;

/** 当て直しが必要になった操作。失敗の知らせの文（撤回しました／覚えました）を分ける。 */
export type PendingReapplyKind = "retire" | "learn";

export interface PendingReapply {
  readonly id: string;
  readonly kind: PendingReapplyKind;
}

/** 同じ作品への読み書きを 1 本ずつにする（読んで書く間に別の更新が挟まらないように）。 */
const queues = new Map<string, Promise<unknown>>();

function serialize<T>(projectId: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(projectId) ?? Promise.resolve();
  const next = previous.then(task, task);
  queues.set(
    projectId,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

function parseEntry(item: unknown): PendingReapply | null {
  // 文字列だけの形（撤回だけを控えていた形）は、撤回の控えとして読む。
  if (typeof item === "string") {
    return item === "" ? null : { id: item, kind: "retire" };
  }
  if (!item || typeof item !== "object") return null;
  const { id, kind } = item as { id?: unknown; kind?: unknown };
  if (typeof id !== "string" || id === "") return null;
  return { id, kind: kind === "learn" ? "learn" : "retire" };
}

/** 壊れた値は空として読む（読めないために撤回や当て直しを止めない）。 */
function parse(raw: string | null): PendingReapply[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    const byId = new Map<string, PendingReapply>();
    for (const item of value) {
      const entry = parseEntry(item);
      if (entry && !byId.has(entry.id)) byId.set(entry.id, entry);
    }
    return [...byId.values()].slice(-MAX_PENDING);
  } catch {
    return [];
  }
}

async function write(projectId: string, entries: readonly PendingReapply[]) {
  if (entries.length === 0) {
    await deleteProjectSetting(projectId, CODEX_PENDING_REAPPLY_SETTING_KEY);
    return;
  }
  await setProjectSetting(
    projectId,
    CODEX_PENDING_REAPPLY_SETTING_KEY,
    JSON.stringify(entries),
  );
}

/** 当て直しが済んでいない規則の版の ID と種類（古い順）。 */
export function listPendingReapply(
  projectId: string,
): Promise<PendingReapply[]> {
  return serialize(projectId, async () =>
    parse(
      await getProjectSetting(projectId, CODEX_PENDING_REAPPLY_SETTING_KEY),
    ),
  );
}

// 作品設定の順番待ちと読み込みをまたぐ。撤回は確認画面の外からも行う。
function capturePendingWrite(projectId: string) {
  const workspace = captureWorkspaceWriteScope(projectId);
  const review = captureRuleWorkspace(projectId);
  return (kind: PendingReapplyKind) =>
    kind === "learn" && review ? review() : workspace.isCurrent();
}

/** 撤回や覚えるで作られた版の ID を、当て直しの前に控える（成功したら消す）。 */
export function addPendingReapply(
  projectId: string,
  revisionId: string,
  kind: PendingReapplyKind,
): Promise<void> {
  const isCurrent = capturePendingWrite(projectId);
  return serialize(projectId, async () => {
    const current = parse(
      await getProjectSetting(projectId, CODEX_PENDING_REAPPLY_SETTING_KEY),
    );
    if (!isCurrent(kind) || current.some((entry) => entry.id === revisionId))
      return;
    await write(
      projectId,
      [...current, { id: revisionId, kind }].slice(-MAX_PENDING),
    );
  });
}

/** 当て直しに成功した版の ID を消す。 */
export function removePendingReapply(
  projectId: string,
  revisionId: string,
): Promise<void> {
  const isCurrent = capturePendingWrite(projectId);
  return serialize(projectId, async () => {
    const current = parse(
      await getProjectSetting(projectId, CODEX_PENDING_REAPPLY_SETTING_KEY),
    );
    const pending = current.find((entry) => entry.id === revisionId);
    if (!pending || !isCurrent(pending.kind)) return;
    await write(
      projectId,
      current.filter((entry) => entry.id !== revisionId),
    );
  });
}
