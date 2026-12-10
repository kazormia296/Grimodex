import { createStore } from "zustand";
import { subscribeCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { useProjectStore } from "@/features/project/projectStore";
import { isSameChronicleScope, type ChronicleScope } from "./chronicleScope";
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
  private titleOnly?: { from: number; to: number };
  private pending = new Map<EventTitleEdit, number>();

  constructor(
    { title, version }: TitleVersion,
    private readonly publish: () => void,
  ) {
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
      base: previous?.order === this ? previous.base : this.confirmed,
    };
    return this.latest;
  }

  discard(edit: EventTitleEdit) {
    if (this.latest === edit) this.latest = undefined;
  }

  keep(edit: EventTitleEdit, read: TitleVersion) {
    if (edit !== this.latest) return;
    this.observe(read);
    edit.base = read;
    this.publish();
  }

  unchanged(base: number, version: number) {
    const confirmed = this.confirmed;
    if (base !== confirmed.version || version <= base) return;
    this.saved = { title: confirmed.title, version };
    for (const [edit, pendingBase] of this.pending) {
      if (edit.base.title === confirmed.title && pendingBase === base)
        this.pending.set(edit, version);
    }
  }

  start(edit: EventTitleEdit) {
    if (edit !== this.latest) return false;
    this.pending.set(edit, this.confirmed.version);
    this.publish();
    return true;
  }

  writingFrom(edit: EventTitleEdit, baseVersion: number) {
    if (this.pending.get(edit) !== baseVersion) {
      this.pending.set(edit, baseVersion);
      this.publish();
    }
  }

  finish(edit: EventTitleEdit) {
    this.pending.delete(edit);
    this.publish();
  }

  decision(edit: EventTitleEdit) {
    if (edit !== this.latest || edit.title === this.confirmed.title)
      return "skip";
    return edit.base.title === this.confirmed.title ? "write" : "conflict";
  }

  succeed(edit: EventTitleEdit, base: number, version: number) {
    this.titleOnly = {
      from: this.titleOnly?.to === base ? this.titleOnly.from : base,
      to: version,
    };
    const receipt = { title: edit.title, version };
    if (!this.saved || this.saved.version < version) this.saved = receipt;
    if (
      this.latest &&
      this.latest.base.version < version &&
      this.latest.base.title === edit.base.title
    ) {
      const base =
        this.confirmed.title === edit.title ? this.confirmed : receipt;
      this.latest.base = base;
      if (this.pending.has(this.latest))
        this.pending.set(this.latest, base.version);
    }
  }

  project(row: EventRow): EventRow {
    const title = this.displayedTitle;
    const version =
      this.titleOnly && row.version >= this.titleOnly.from
        ? Math.max(row.version, this.titleOnly.to)
        : row.version;
    return title === row.title && version === row.version
      ? row
      : { ...row, title, version };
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

/** パネルが外れても、退役中の AutoSave は同じ所有者と編集順を使う。 */
class TitleOrders extends Map<string, EventTitleOrder> {
  readonly revision = createStore(() => 0);
  readonly writeChains = new Map<string, Promise<unknown>>();
  readonly publish = () => this.revision.setState((n) => n + 1);
}
const inactive = new TitleOrders();
let active: { scope: ChronicleScope; orders: TitleOrders } | undefined;
function releaseScope() {
  active?.orders.clear();
  active = undefined;
}
subscribeCurrentWorkspaceIdentity((identity) => {
  if (
    active &&
    (identity?.path !== active.scope.workspacePath ||
      identity.openRevision !== active.scope.openRevision)
  )
    releaseScope();
});
useProjectStore.subscribe((state) => {
  if (active && state.currentProjectId !== active.scope.projectId)
    releaseScope();
});
export function eventTitleOrders(scope: ChronicleScope | null) {
  if (!scope) return inactive;
  if (!active || !isSameChronicleScope(scope, active.scope)) {
    releaseScope();
    active = { scope, orders: new TitleOrders() };
  }
  return active.orders;
}
