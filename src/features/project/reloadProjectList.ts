import { useProjectStore } from "./projectStore";

const RETRY_MS = 750;

/**
 * 作品の一覧（画面と、AI を止める判定が読む控え）を読み直す。
 * 読めなければ投げる。受け口は、同じ知らせをもう一度扱う。
 */
export async function reloadProjectListOrThrow(): Promise<void> {
  const before = useProjectStore.getState().projects;
  await useProjectStore.getState().refreshProjects();
  if (useProjectStore.getState().projects === before) {
    throw new Error("project list was not reloaded");
  }
}

/** 1 回読み直す。読めなければ、呼び手を待たせずに読めるまで続ける。 */
export async function reloadProjectListEventually(
  isCurrent: () => boolean,
): Promise<void> {
  try {
    await reloadProjectListOrThrow();
  } catch {
    if (!isCurrent()) return;
    setTimeout(() => {
      if (isCurrent()) void reloadProjectListEventually(isCurrent);
    }, RETRY_MS);
  }
}
