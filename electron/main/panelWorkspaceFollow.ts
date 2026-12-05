/**
 * パネル別窓を主窓の作品に乗せる（DR-JF-14、問 115）。
 *
 * 別窓は起動の時に `open_workspace` を呼ぶ。Native に渡すと同じ作品が開き直されて束縛が替わり、主窓が
 * launcher へ移る。そのため別窓の呼びには Main が主窓の open の応答で答え、主窓の切替の間は別窓を普通に
 * 閉じて、後で開き直す。
 */
import type { WorkspaceLifecycleView } from "./workspaceLifecycleView.js";

/** 別窓の「閉じる」（保存してから閉じる）を待つ上限。切れた窓は残して切替へ進む。 */
export const PANEL_CLOSE_TIMEOUT_MS = 10_000;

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
  closeTimeoutMs?: number;
}): PanelWorkspaceFollow {
  const { windows, readLifecycle } = options;
  const closeTimeoutMs = options.closeTimeoutMs ?? PANEL_CLOSE_TIMEOUT_MS;
  let retained: RetainedOpen | null = null;
  const closedLabels = new Set<string>();
  const switches = new Set<Promise<void>>();
  // 重なった切替があれば、最後に終わる切替が開き直す。
  let reopenRequested = false;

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

  const answerOpen = async (args: unknown): Promise<PanelWorkspaceEnvelope> => {
    while (switches.size > 0) await Promise.all(switches);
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
      if (windows.panelLabelOf(win) === null) return null;
      if (command !== "open_workspace")
        return { ok: false, error: PANEL_COMMAND_REFUSED };
      return answerOpen(args);
    },

    async beginMainSwitch() {
      let finish: () => void = () => {};
      const running = new Promise<void>((resolve) => {
        finish = resolve;
      });
      switches.add(running);
      const before = await readReadyView();
      await Promise.all(
        windows.openLabels().map(async (label) => {
          try {
            if (await windows.close(label, closeTimeoutMs))
              closedLabels.add(label);
          } catch (error) {
            console.warn(`[panel-workspace] could not close ${label}`, error);
          }
        }),
      );
      return {
        async settle({ command, path, envelope }) {
          try {
            const opened =
              command === "open_workspace" && envelope.ok
                ? retainedOpenFrom(path, envelope.value)
                : null;
            let reopen = false;
            if (opened) {
              retained = opened;
              reopen = true;
            } else if (before) {
              // Failed or not admitted: bring the panels back only when the
              // old workspace is provably still the current one.
              reopen =
                (await readReadyView())?.bindingToken === before.bindingToken;
            }
            if (reopen) reopenRequested = true;
            switches.delete(running);
            finish();
            if (reopenRequested && switches.size === 0) {
              reopenRequested = false;
              reopenClosed();
            }
          } finally {
            switches.delete(running);
            finish();
          }
        },
      };
    },
  };
}
