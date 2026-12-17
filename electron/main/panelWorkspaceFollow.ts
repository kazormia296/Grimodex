/**
 * パネル別窓を主窓の作品に乗せる（DR-JF-14、問 115）。
 *
 * 別窓は起動の時に `open_workspace` を呼ぶ。Native に渡すと同じ作品が開き直されて束縛が替わり、主窓が
 * launcher へ移る。そのため別窓の呼びには Main が主窓の open の応答で答え、主窓の切替の間は別窓を普通に
 * 閉じて、後で開き直す。
 *
 * 開き直すのは、切替がすべて終わり、直近の open の束縛が今も有効な時だけ。新しく作った作品（open が
 * `isExisting: false`）は、主窓がその path の信頼を保存した後にする。先に起動した別窓は未信頼と判定して
 * 確認を出すため。主窓の保存は open の応答の後なので、保存の成功のたびに確かめ直す。
 */
import type { WorkspaceLifecycleView } from "./workspaceLifecycleView.js";
import { raceDeadline, TIMED_OUT } from "./workspaceSwitchOutcome.js";

/** 別窓の「閉じる」（保存してから閉じる）を待つ上限。切れた窓が残れば、切替を中止する。 */
export const PANEL_CLOSE_TIMEOUT_MS = 10_000;
/** 切替の決着後に設定と束縛の照合を待つ合計の上限。 */
export const PANEL_SETTLE_DEADLINE_MS = 5_000;

const PANEL_COMMAND_REFUSED =
  "PANEL_WINDOW_WORKSPACE_REFUSED: only the main window can switch or restore the workspace";
const PANEL_OPEN_REFUSED =
  "PANEL_WINDOW_WORKSPACE_REFUSED: the main window does not have this workspace open";

export interface PanelWindowControl {
  /** 別窓なら label。主窓や登録の無い窓は null。 */
  panelLabelOf(win: unknown): string | null;
  openLabels(): string[];
  /** 普通の「閉じる」を要求し、timeoutMs の内に閉じたら true。 */
  close(label: string, timeoutMs: number): Promise<boolean>;
  reopen(label: string): void;
}

export type PanelWorkspaceEnvelope =
  | { ok: true; value: unknown }
  | { ok: false; error: string };

export interface MainWorkspaceSwitch {
  readonly blocked: boolean;
  /** 切替の結果が決まった後に 1 回だけ呼ぶ。例外は投げない。 */
  settle(outcome: {
    command: string;
    path: unknown;
    envelope: { ok: boolean; value?: unknown };
  }): Promise<void>;
}

export interface PanelWorkspaceFollow {
  /** 別窓の呼びなら Main の答え。主窓の呼びは null。切替系の command にだけ使う。 */
  answerPanel(
    command: string,
    args: unknown,
    win: unknown,
  ): Promise<PanelWorkspaceEnvelope | null>;
  /** 主窓の切替の前に、別窓を閉じる。 */
  beginMainSwitch(): Promise<MainWorkspaceSwitch>;
  /** 全体設定の保存が成功した後に呼ぶ。例外は投げない。 */
  afterSettingsSaved(): Promise<void>;
}

interface RetainedOpen {
  readonly path: string;
  readonly workspace: Record<string, unknown>;
  readonly bindingToken: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function retainedOpenFrom(path: unknown, value: unknown): RetainedOpen | null {
  const result = asRecord(value);
  if (result?.status !== "ready" && result?.status !== "migrated") return null;
  const workspace = asRecord(result.workspace);
  const lifecycle = asRecord(result.lifecycle);
  if (
    typeof path !== "string" ||
    !workspace ||
    typeof lifecycle?.bindingToken !== "string"
  )
    return null;
  return { path, workspace, bindingToken: lifecycle.bindingToken };
}

export function createPanelWorkspaceFollow(options: {
  windows: PanelWindowControl;
  readLifecycle: () => Promise<WorkspaceLifecycleView | null>;
  /** 全体設定の `trustedWorkspaces`。 */
  readTrustedWorkspaces: () => Promise<readonly unknown[]>;
  closeTimeoutMs?: number;
}): PanelWorkspaceFollow {
  const { windows, readLifecycle, readTrustedWorkspaces } = options;
  const closeTimeoutMs = options.closeTimeoutMs ?? PANEL_CLOSE_TIMEOUT_MS;
  let retained: RetainedOpen | null = null;
  let reopenEpoch = 0;
  const closedLabels = new Set<string>();
  const switches = new Set<Promise<void>>();
  // 閉じる要求を出した別窓。起動中の open を待たせると、保存してから閉じる手順がその open の終わりを
  // 待ったまま進まないので、待たせずに断る。切替がすべて終わるまで残す。
  const closing = new Set<string>();
  let announceClosing: () => void = () => {};
  let nextClosing = new Promise<void>((resolve) => {
    announceClosing = resolve;
  });

  const markClosing = (labels: readonly string[]): void => {
    for (const label of labels) closing.add(label);
    const wake = announceClosing;
    nextClosing = new Promise<void>((resolve) => {
      announceClosing = resolve;
    });
    wake();
  };

  const endSwitch = (running: Promise<void>, finish: () => void): void => {
    switches.delete(running);
    if (switches.size === 0) closing.clear();
    finish();
  };

  const readReadyView = async (): Promise<WorkspaceLifecycleView | null> => {
    try {
      const view = await readLifecycle();
      return view?.status === "ready" && view.activation === "ready"
        ? view
        : null;
    } catch (error) {
      console.warn("[panel-workspace] lifecycle read failed", error);
      return null;
    }
  };

  const reopenClosed = (): void => {
    const labels = [...closedLabels];
    closedLabels.clear();
    for (const label of labels) {
      try {
        windows.reopen(label);
      } catch (error) {
        console.warn(`[panel-workspace] could not reopen ${label}`, error);
      }
    }
  };

  const isTrusted = async (path: string): Promise<boolean> => {
    try {
      return (await readTrustedWorkspaces()).includes(path);
    } catch (error) {
      console.warn("[panel-workspace] settings read failed", error);
      return false;
    }
  };

  const reopenIfReady = async (isCurrent = () => true): Promise<void> => {
    const target = retained;
    if (!target || switches.size > 0 || closedLabels.size === 0) return;
    if (
      target.workspace.isExisting === false &&
      (!(await isTrusted(target.path)) || !isCurrent())
    )
      return;
    // The binding is checked last: a restore may finish during the settings read.
    if ((await readReadyView())?.bindingToken !== target.bindingToken) return;
    // A switch may have started while reading.
    if (!isCurrent() || retained !== target || switches.size > 0) return;
    reopenClosed();
  };

  const answerOpen = async (
    label: string,
    args: unknown,
  ): Promise<PanelWorkspaceEnvelope> => {
    while (switches.size > 0) {
      if (closing.has(label)) return { ok: false, error: PANEL_OPEN_REFUSED };
      await Promise.race([Promise.all(switches), nextClosing]);
    }
    const candidate = retained;
    const view = candidate ? await readReadyView() : null;
    if (
      !candidate ||
      !view ||
      candidate !== retained ||
      switches.size > 0 ||
      asRecord(args)?.path !== candidate.path ||
      view.bindingToken !== candidate.bindingToken
    )
      return { ok: false, error: PANEL_OPEN_REFUSED };
    return {
      ok: true,
      value: {
        status: "ready",
        workspace: { ...candidate.workspace, isExisting: true },
        lifecycle: {
          schemaVersion: 1,
          revision: view.revision,
          status: "ready",
          bindingToken: view.bindingToken,
          activation: "ready",
        },
      },
    };
  };

  return {
    async answerPanel(command, args, win) {
      const label = windows.panelLabelOf(win);
      if (label === null) return null;
      if (command !== "open_workspace")
        return { ok: false, error: PANEL_COMMAND_REFUSED };
      return answerOpen(label, args);
    },

    async beginMainSwitch() {
      let finish: () => void = () => {};
      const running = new Promise<void>((resolve) => {
        finish = resolve;
      });
      switches.add(running);
      // 印は、最初の await へ進む前に付ける。
      const targets = windows.openLabels();
      markClosing(targets);
      const closed = await Promise.all(
        targets.map(async (label) => {
          // 開いている窓が、同じ label の古い開き直しの予約に代わる。
          closedLabels.delete(label);
          try {
            if (await windows.close(label, closeTimeoutMs)) {
              closedLabels.add(label);
              // 旧い窓は閉じた。待ちの間に同じ label で開いた窓は、拒まずに切替の後まで待たせる。
              closing.delete(label);
              return true;
            }
          } catch (error) {
            console.warn(`[panel-workspace] could not close ${label}`, error);
          }
          return false;
        }),
      );
      const stillOpen = new Set(windows.openLabels());
      return {
        blocked: targets.some(
          (label, index) => !closed[index] && stillOpen.has(label),
        ),
        async settle({ command, path, envelope }) {
          try {
            const opened =
              command === "open_workspace" && envelope.ok
                ? retainedOpenFrom(path, envelope.value)
                : null;
            if (opened) retained = opened;
          } finally {
            endSwitch(running, finish);
          }
          // Failed, not admitted or restored switches reopen only when the
          // retained open's binding is still the current one.
          const epoch = ++reopenEpoch;
          const deadlineAt = performance.now() + PANEL_SETTLE_DEADLINE_MS;
          // 期限のタイマーより先に読みが完了する場合も、再開前に時刻を照合する。
          const isCurrent = () =>
            epoch === reopenEpoch && performance.now() < deadlineAt;
          const result = await raceDeadline(
            reopenIfReady(isCurrent),
            PANEL_SETTLE_DEADLINE_MS,
          );
          if (result === TIMED_OUT && epoch === reopenEpoch) reopenEpoch++;
        },
      };
    },

    afterSettingsSaved: reopenIfReady,
  };
}
