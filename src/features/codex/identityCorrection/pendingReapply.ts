import {
  deleteProjectSetting,
  getProjectSetting,
  setProjectSetting,
} from "@/features/settings/api";
import { CODEX_PENDING_REAPPLY_SETTING_KEY } from "./pendingReapplyKey";

/** 当て直しが済んでいない版の保存の上限（これを超えたら古い方から捨てる）。 */
const MAX_PENDING = 64;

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

/** 壊れた値は空として読む（読めないために撤回や当て直しを止めない）。 */
function parse(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return [
      ...new Set(
        value.filter(
          (item): item is string => typeof item === "string" && item !== "",
        ),
      ),
    ].slice(-MAX_PENDING);
  } catch {
    return [];
  }
}

async function write(projectId: string, ids: readonly string[]) {
  if (ids.length === 0) {
    await deleteProjectSetting(projectId, CODEX_PENDING_REAPPLY_SETTING_KEY);
    return;
  }
  await setProjectSetting(
    projectId,
    CODEX_PENDING_REAPPLY_SETTING_KEY,
    JSON.stringify(ids),
  );
}

/** 当て直しが済んでいない規則の版の ID（古い順）。 */
export function listPendingReapply(projectId: string): Promise<string[]> {
  return serialize(projectId, async () =>
    parse(
      await getProjectSetting(projectId, CODEX_PENDING_REAPPLY_SETTING_KEY),
    ),
  );
}

/** 撤回で作られた版の ID を、当て直しの前に控える（成功したら消す）。 */
export function addPendingReapply(
  projectId: string,
  revisionId: string,
): Promise<void> {
  return serialize(projectId, async () => {
    const current = parse(
      await getProjectSetting(projectId, CODEX_PENDING_REAPPLY_SETTING_KEY),
    );
    if (current.includes(revisionId)) return;
    await write(projectId, [...current, revisionId].slice(-MAX_PENDING));
  });
}

/** 当て直しに成功した版の ID を消す。 */
export function removePendingReapply(
  projectId: string,
  revisionId: string,
): Promise<void> {
  return serialize(projectId, async () => {
    const current = parse(
      await getProjectSetting(projectId, CODEX_PENDING_REAPPLY_SETTING_KEY),
    );
    if (!current.includes(revisionId)) return;
    await write(
      projectId,
      current.filter((id) => id !== revisionId),
    );
  });
}
