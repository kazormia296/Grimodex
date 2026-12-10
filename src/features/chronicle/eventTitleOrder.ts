import type { EventRow } from "./api";

type TitleVersion = Pick<EventRow, "title" | "version">;

export interface EventTitleEdit {
  order: EventTitleOrder;
  base: TitleVersion;
  title: string;
}

/** 一つの scope の一つの実イベント。表示行を保存済みの証拠にはしない。 */
export class EventTitleOrder {
  private raw: TitleVersion;
  private saved?: TitleVersion;
  private latest?: EventTitleEdit;
  private pending = new Map<EventTitleEdit, number>();

  constructor({ title, version }: TitleVersion) {
    this.raw = { title, version };
  }

  observe({ title, version }: TitleVersion) {
    if (version > this.raw.version) this.raw = { title, version };
  }

  get confirmed() {
    return this.saved && this.saved.version > this.raw.version
      ? this.saved
      : this.raw;
  }

  edit(title: string, previous?: EventTitleEdit): EventTitleEdit {
    this.latest = {
      order: this,
      title,
      base: previous?.base ?? this.confirmed,
    };
    return this.latest;
  }

  discard(edit: EventTitleEdit) {
    if (this.latest === edit) this.latest = undefined;
  }

  start(edit: EventTitleEdit) {
    if (edit !== this.latest) return false;
    this.pending.set(edit, this.confirmed.version);
    return true;
  }

  writingFrom(edit: EventTitleEdit, baseVersion: number) {
    this.pending.set(edit, baseVersion);
  }

  finish(edit: EventTitleEdit) {
    this.pending.delete(edit);
  }

  decision(edit: EventTitleEdit) {
    if (edit !== this.latest || edit.title === this.confirmed.title)
      return "skip";
    return edit.base.title === this.confirmed.title ? "write" : "conflict";
  }

  succeed(edit: EventTitleEdit, version: number) {
    this.saved = { title: edit.title, version };
    if (
      this.latest &&
      this.latest.base.version < version &&
      this.latest.base.title === edit.base.title
    ) {
      this.latest.base = this.saved;
    }
  }

  get displayedTitle() {
    const confirmed = this.confirmed;
    // 一覧が先行稿を読んでも、その書込みの応答までは後続稿とのつながりを残す。
    let known = false;
    let title = confirmed.title;
    for (const [edit, baseVersion] of this.pending) {
      known ||=
        (edit.base.title === confirmed.title &&
          baseVersion >= confirmed.version) ||
        edit.title === confirmed.title;
      if (known) title = edit.title;
    }
    return title;
  }
}
