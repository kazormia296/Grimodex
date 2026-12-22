/**
 * A toast that has to survive a renderer reload: a failed operation that tears
 * the window down would otherwise lose its explanation. The caller translates;
 * the next load only shows the text once.
 */
const KEY = "grimodex.noticeAfterReload";

export interface NoticeAfterReload {
  title: string;
  description: string;
}

export function leaveNoticeForReload(notice: NoticeAfterReload): void {
  try {
    window.sessionStorage.setItem(KEY, JSON.stringify(notice));
  } catch {
    // Without storage the notice is only lost, never the reload.
  }
}

export function takeNoticeLeftForReload(): NoticeAfterReload | null {
  try {
    const raw = window.sessionStorage.getItem(KEY);
    if (raw === null) return null;
    window.sessionStorage.removeItem(KEY);
    return JSON.parse(raw) as NoticeAfterReload;
  } catch {
    return null;
  }
}
