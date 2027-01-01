/** 写しに入れる本文を描画できなかった。画面は {@link title} で知らせる。 */
export class ArchiveBodyRenderError extends Error {
  readonly title: string;
  constructor(title: string) {
    super(`archive body cannot be rendered: ${title}`);
    this.name = "ArchiveBodyRenderError";
    this.title = title;
  }
}

/** 描画の失敗を、場面・断片・項目の題名を持つ例外にする。 */
export function renderTitledBody<T>(title: string, render: () => T): T {
  try {
    return render();
  } catch {
    throw new ArchiveBodyRenderError(title);
  }
}
