/**
 * ウィンドウクロームの純関数部（設計書 §6.1 / §6.4 / §6.5、Phase 2 S6/S7）。
 *
 * electron を実行時 import しない（型のみ）純粋モジュール。
 * windows.ts が BrowserWindow / Menu / ipcMain へ配線するグルーを担い、
 * ここは vitest node 環境（vitest.electron.config.ts）で単体テストする:
 * - buildMainWindowOptions: §6.1 パリティ表 + window-state 復元優先
 * - applicationMenuPolicy: §6.1 メニュー方針（zoom ロールなし）
 * - createCloseVetoController: §6.4 close veto 非同期プロトコル
 *   （1,500ms タイマ満了パス含む）
 * - isValidPanelLabel / buildPanelUrl / buildPanelWindowOptions:
 *   §6.5 パネル別窓（label 検証 + URL は main が組み立てる）
 */
import type { BrowserWindowConstructorOptions } from "electron";

import type {
  CloseControl,
  CloseReply,
  CloseRequest,
} from "../shared/ipcContract.js";
import { clampBoundsToDisplays } from "./windowState.js";
import type { WindowBounds, WindowStateEntry } from "./windowState.js";

// ─────────────────────────────────────────────────────────────────────────────
// §6.1 メイン窓の生成パリティ（tauri.conf.json → BrowserWindow）
// ─────────────────────────────────────────────────────────────────────────────

/** tauri.conf.json の width/height/min* と同値（§6.1）。 */
export const MAIN_WINDOW_DEFAULTS = {
  width: 800,
  height: 600,
  minWidth: 600,
  minHeight: 400,
} as const;

/**
 * macOS titleBarStyle:"hidden" 時のネイティブ信号機位置。
 * ヘッダバー（TitleBar / HeaderBarLayout）の左端と重ならない控えめな位置。
 * 実機確認は §11 の未決事項（NG なら frame:false へ後退 — §6.1）。
 */
export const TRAFFIC_LIGHT_POSITION = { x: 12, y: 12 } as const;

export interface MainWindowChrome {
  /** BrowserWindow コンストラクタへ渡す共通オプション（webPreferences 除く）。 */
  options: BrowserWindowConstructorOptions;
  /**
   * 復元 state が maximized だった場合 true。maximize() は非表示窓を
   * 表示させる副作用があるため、呼び出し側は show() の直前に maximize する。
   */
  startMaximized: boolean;
}

/**
 * §6.1 パリティ表 + §6.7 window-state 復元を写したオプション組み立て。
 * - win/linux: `frame:false`（decorations:false 相当）
 * - macOS: `titleBarStyle:"hidden"` + trafficLightPosition
 *   （現行 Tauri mac は操作系が空白のため、ネイティブ信号機を残す方が改善）
 * - 全 OS: `transparent:false` + `resizable:true`
 *   （Electron の transparent window は native resize 非対応）
 * - 保存済み bounds はディスプレイ交差判定を通った場合のみ復元
 *   （画面外はデフォルト位置へ。デフォルトサイズより優先 — §6.1）
 */
export function buildMainWindowOptions(input: {
  platform: NodeJS.Platform;
  savedState: WindowStateEntry | undefined;
  displayWorkAreas: readonly WindowBounds[];
}): MainWindowChrome {
  const { platform, savedState, displayWorkAreas } = input;

  const frameOptions: BrowserWindowConstructorOptions =
    platform === "darwin"
      ? {
          titleBarStyle: "hidden",
          trafficLightPosition: { ...TRAFFIC_LIGHT_POSITION },
        }
      : { frame: false };

  const options: BrowserWindowConstructorOptions = {
    ...MAIN_WINDOW_DEFAULTS,
    ...frameOptions,
    resizable: true,
    transparent: false,
    backgroundColor: "#000000",
    show: false,
  };

  const restored = savedState
    ? clampBoundsToDisplays(savedState.bounds, displayWorkAreas)
    : null;
  if (restored) {
    options.x = restored.x;
    options.y = restored.y;
    options.width = Math.max(restored.width, MAIN_WINDOW_DEFAULTS.minWidth);
    options.height = Math.max(restored.height, MAIN_WINDOW_DEFAULTS.minHeight);
  }

  return {
    options,
    // bounds が画面外でも maximized は現在のディスプレイで復元して安全
    startMaximized: savedState?.maximized === true,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// §6.5 パネル別窓（WebviewWindow → BrowserWindow）
// ─────────────────────────────────────────────────────────────────────────────

/**
 * パネル窓 label の検証パターン（§6.5）。Tauri capability の
 * windows scope glob `panel-*` の代替となる侵害時ガード —
 * renderer が任意 label で窓を作れないよう列挙的な文字クラスに絞る。
 */
export const PANEL_LABEL_PATTERN = /^panel-[a-z0-9-]+$/;

export const PANEL_WINDOW_LABEL_PREFIX = "panel-";

export function isValidPanelLabel(label: unknown): label is string {
  return typeof label === "string" && PANEL_LABEL_PATTERN.test(label);
}

/**
 * パネル窓 URL は main が label から組み立てる（renderer 供給 URL 拒否 — §6.5）。
 * - dev: `${ELECTRON_RENDERER_URL}/?window=panel&panel=<id>`
 * - prod: `app://bundle/index.html?window=panel&panel=<id>`（app:// は S8）
 * `<id>` は label から `panel-` プレフィックスを剥がしたもの
 * （renderer 側 parsePanelWindowTarget の受理形式）。
 */
export function buildPanelUrl(
  rendererUrl: string | undefined,
  label: string,
): string {
  const id = label.slice(PANEL_WINDOW_LABEL_PREFIX.length);
  const query = `window=panel&panel=${encodeURIComponent(id)}`;
  if (rendererUrl) {
    return `${rendererUrl.replace(/\/+$/, "")}/?${query}`;
  }
  return `app://bundle/index.html?${query}`;
}

/** feature 層 buildPanelWindowOptions（480×900）と同値のデフォルト。 */
export const PANEL_WINDOW_DEFAULTS = { width: 480, height: 900 } as const;

/** renderer 入力を信用しない寸法サニタイズ（非数・非正は default に落とす）。 */
function sanePanelSize(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.round(value);
}

/**
 * §6.5: opaque + resizable / frame:false / requested サイズ /
 * label 別 window-state 復元（requested より優先）。
 * Electron の transparent window は native resize 非対応なので使用しない。
 * 親子関係は付けない（現行はフローティング独立窓）。
 */
export function buildPanelWindowOptions(input: {
  savedState: WindowStateEntry | undefined;
  displayWorkAreas: readonly WindowBounds[];
  requested: { width?: unknown; height?: unknown; title?: unknown };
}): MainWindowChrome {
  const { savedState, displayWorkAreas, requested } = input;

  const options: BrowserWindowConstructorOptions = {
    width: sanePanelSize(requested.width, PANEL_WINDOW_DEFAULTS.width),
    height: sanePanelSize(requested.height, PANEL_WINDOW_DEFAULTS.height),
    title: typeof requested.title === "string" ? requested.title : "Grimodex",
    frame: false,
    resizable: true,
    transparent: false,
    backgroundColor: "#000000",
    show: false,
  };

  const restored = savedState
    ? clampBoundsToDisplays(savedState.bounds, displayWorkAreas)
    : null;
  if (restored) {
    options.x = restored.x;
    options.y = restored.y;
    options.width = restored.width;
    options.height = restored.height;
  }

  return { options, startMaximized: savedState?.maximized === true };
}

// ─────────────────────────────────────────────────────────────────────────────
// §6.1 メニュー方針
// ─────────────────────────────────────────────────────────────────────────────

export type ApplicationMenuPolicy =
  | { kind: "null" } // win/linux: Menu.setApplicationMenu(null)
  | {
      kind: "roles";
      roles: readonly ("appMenu" | "editMenu" | "windowMenu")[];
    };

/**
 * zoomHotkeysEnabled:false のパリティ: どの分岐でも zoom ロール
 * （viewMenu / zoomIn / zoomOut）を載せない。
 * macOS は Cmd+C/V が死ぬため editMenu/windowMenu の最小メニューが必須で、
 * 先頭スロットは常にアプリメニューに割り当てられるため appMenu ロールを
 * 明示する（Cmd+Q / Cmd+H の維持）。
 */
export function applicationMenuPolicy(
  platform: NodeJS.Platform,
): ApplicationMenuPolicy {
  if (platform === "darwin") {
    return { kind: "roles", roles: ["appMenu", "editMenu", "windowMenu"] };
  }
  return { kind: "null" };
}

// ─────────────────────────────────────────────────────────────────────────────
// §6.4 close veto（onCloseRequested 契約の非同期問い合わせプロトコル）
// ─────────────────────────────────────────────────────────────────────────────

/** 返事を待つ期限。保存の期限でも終了許可でもない。 */
export const CLOSE_VETO_TIMEOUT_MS = 1500;
let nextCloseRequestId = 1;

type CloseVetoPhase = "request" | "continue" | "final";
type CloseVetoCause = "timer" | "unresponsive" | "unavailable";

export interface CloseVetoMark {
  event:
    | "request-skipped"
    | "ask"
    | "reply-late"
    | "resumed"
    | "reply-vetoed"
    | "saving"
    | "probe"
    | "control-ignored"
    | "final-sent"
    | "dialog-open"
    | "dialog-answer"
    | "issued"
    | "cancel";
  requestId?: number;
  phase?: CloseVetoPhase;
  cause?: CloseVetoCause;
  reason?:
    | "unregistered"
    | "veto"
    | "cannot-issue"
    | "no-request"
    | "stale"
    | "not-saving"
    | "issued";
  choice?: "close-anyway" | "wait" | "unavailable";
  action?: "force" | "discard" | "close";
  probe?: number;
  elapsedMs?: number;
}

export function formatCloseVetoMark(mark: CloseVetoMark): string {
  let line = "[close-veto]";
  for (const key of [
    "event",
    "requestId",
    "phase",
    "cause",
    "reason",
    "choice",
    "action",
    "probe",
    "elapsedMs",
  ] as const) {
    if (mark[key] !== undefined) line += ` ${key}=${mark[key]}`;
  }
  return line;
}

export interface CloseVetoHooks {
  cancelled?(): void;
  requestClose(request: CloseRequest): void;
  issue(action: "close" | "discard" | "force"): void;
  canIssue(): boolean;
  confirm(
    signal: AbortSignal,
    kind: "resumable" | "cancelable" | "issued",
  ): Promise<boolean>;
  mark?(mark: CloseVetoMark): void;
}

interface Attempt {
  requestId: number;
  openedAt: number;
  // 確認中や配送不能時にも、どの返事を待っていたかを診断用に残す。
  waitPhase: CloseVetoPhase;
  phase: "request" | "continue" | "saving" | "final" | "unreachable" | "issued";
  discard?: boolean;
  probing?: boolean;
  unavailable?: boolean;
  sent?: boolean;
  // 確認中も phase と probing は待っている返事の照合に使う。
  question?: AbortController;
}

export type CloseVetoController = ReturnType<typeof createCloseVetoController>;

export function createCloseVetoController(hooks: CloseVetoHooks) {
  let current: Attempt | undefined;
  let registered = false;
  let pass = false;
  let issuing = false;
  let hung = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancelled = new Set<number>();
  let retry: ReturnType<typeof setTimeout> | undefined;
  let probe = 0;

  function note(mark: CloseVetoMark, attempt = current) {
    try {
      const requestId = mark.requestId ?? attempt?.requestId;
      hooks.mark?.(
        attempt && requestId === attempt.requestId
          ? { ...mark, requestId, elapsedMs: Date.now() - attempt.openedAt }
          : mark,
      );
    } catch {
      // 印は診断だけ。閉じる判断には使わない。
    }
  }

  function notifyCancelled() {
    clearTimeout(retry);
    if (!registered || !cancelled.size) return;
    // 送信の成功は受領ではない。文書交替・退場では dispose が監視ごと回収する。
    retry = setTimeout(notifyCancelled, CLOSE_VETO_TIMEOUT_MS);
    if (!hooks.canIssue()) return;
    for (const requestId of cancelled) {
      try {
        hooks.requestClose({ requestId, phase: "cancel" });
      } catch {
        // 同じ番号のまま次の照合で再送する。
      }
    }
  }

  function reset() {
    const previous = current;
    current = undefined;
    pass = false;
    clearTimeout(timer);
    previous?.question?.abort();
    return previous;
  }

  function cancel() {
    const previous = reset();
    if (!previous) return;
    try {
      hooks.cancelled?.();
    } catch {
      // 通知の結果によらず取消しを続ける。
    }
    note({ event: "cancel", phase: previous.waitPhase }, previous);
    if (previous.sent) cancelled.add(previous.requestId);
    // 担当不在中の未送信要求を取り消した時も、旧番号の再送を再開する。
    notifyCancelled();
  }

  function issue(attempt: Attempt, action: "force" | "discard" | "close") {
    if (attempt !== current) return;
    if (attempt.unavailable) {
      if (action !== "force" || hooks.canIssue()) return cancel();
    } else if (!hooks.canIssue()) return cancel();
    clearTimeout(timer);
    attempt.phase = "issued";
    attempt.question = undefined;
    issuing = true;
    pass = action === "close";
    try {
      note({ event: "issued", action });
      hooks.issue(action);
      // 本人の同期 close が来なかった。次の操作には通過印を貸さない。
      if (pass) cancel();
    } catch {
      cancel();
    } finally {
      issuing = pass = false;
    }
  }

  // 通過後の別の閉じる操作。確認だけを受け付け、待つ・例外・復帰でも封鎖は解かない。
  function askWhileIssued(attempt: Attempt) {
    if (issuing || attempt.question) return;
    const question = new AbortController();
    attempt.question = question;
    timer = setTimeout(async () => {
      try {
        note({ event: "dialog-open" });
        if (await hooks.confirm(question.signal, "issued")) {
          if (current === attempt && !question.signal.aborted) {
            // 答えを受けた確認窓は閉じている。閉じる途中の dispose で abort しない。
            attempt.question = undefined;
            hooks.issue("force");
          }
        }
      } catch {
        // 発行済みの閉鎖を中断した証拠ではない。
      } finally {
        attempt.question = undefined;
      }
    }, CLOSE_VETO_TIMEOUT_MS);
  }

  async function ask(cause: CloseVetoCause) {
    const attempt = current;
    if (!attempt || attempt.question || attempt.phase === "issued") return;
    if (attempt.unavailable && hooks.canIssue()) return cancel();
    clearTimeout(timer);
    if (attempt.phase === "saving" && !attempt.probing) {
      sendProbe(attempt, false);
      if (attempt !== current || !attempt.probing) return;
    }
    note({ event: "ask", cause, phase: attempt.waitPhase });
    const question = new AbortController();
    attempt.question = question;
    const resumable = attempt.phase !== "unreachable" && !attempt.discard;
    try {
      note({ event: "dialog-open" });
      const close = await hooks.confirm(
        question.signal,
        resumable ? "resumable" : "cancelable",
      );
      if (question.signal.aborted) return;
      // 答えを受けた確認窓は閉じている。この後の cancel で abort しない。
      attempt.question = undefined;
      note(
        { event: "dialog-answer", choice: close ? "close-anyway" : "wait" },
        attempt,
      );
      if (close) return issue(attempt, "force");
    } catch {
      if (question.signal.aborted) return;
      attempt.question = undefined;
      note({ event: "dialog-answer", choice: "unavailable" }, attempt);
    }
    if (current === attempt) cancel();
  }

  function resume(attempt: Attempt) {
    const question = attempt.question;
    if (!question) return;
    attempt.question = undefined;
    question.abort();
    note({ event: "resumed", phase: attempt.waitPhase });
  }

  function sendProbe(attempt: Attempt, startTimer: boolean) {
    attempt.probing = true;
    probe++;
    if (probe === 1 || probe % 10 === 0) note({ event: "probe", probe });
    send({ requestId: attempt.requestId, phase: "continue" }, startTimer);
  }

  function send(
    request: CloseRequest & { phase: CloseVetoPhase },
    startTimer = true,
  ) {
    if (!current) return;
    if (startTimer)
      timer = setTimeout(() => ask("timer"), CLOSE_VETO_TIMEOUT_MS);
    if (!registered) {
      current.phase = "unreachable";
      note({ event: "request-skipped", reason: "unregistered" });
      return;
    }
    current.waitPhase = request.phase;
    current.sent = true;
    try {
      hooks.requestClose(request);
    } catch {
      // 配送できない窓でも、通常の許可は失効させて作者の確認だけを残す。
      if (current?.requestId === request.requestId)
        current.phase = "unreachable";
    }
  }

  return {
    onCloseEvent() {
      if (pass) {
        pass = false;
        return true;
      }
      if (!current) {
        current = {
          requestId: nextCloseRequestId++,
          phase: "request",
          openedAt: Date.now(),
          waitPhase: "request",
        };
        if (!hooks.canIssue()) {
          current.unavailable = true;
          current.phase = "unreachable";
          timer = setTimeout(() => ask("unavailable"), CLOSE_VETO_TIMEOUT_MS);
        } else {
          const attempt = current;
          send({ requestId: attempt.requestId, phase: "request" }, !hung);
          if (
            hung &&
            current === attempt &&
            (attempt.phase === "request" || attempt.phase === "unreachable")
          )
            void ask("unresponsive");
        }
      } else if (current.phase === "issued") askWhileIssued(current);
      return false;
    },
    onReply(reply: CloseReply) {
      const { requestId, phase, veto } = reply;
      if (phase === "cancel") {
        if (registered && !veto && hooks.canIssue())
          cancelled.delete(requestId);
        if (!cancelled.size) clearTimeout(retry);
        return;
      }
      if (
        current?.question &&
        current.phase !== "issued" &&
        current.requestId === requestId
      )
        note({ event: "reply-late", phase });
      if (
        !current ||
        !registered ||
        current.requestId !== requestId ||
        (current.phase !== phase &&
          !(
            current.phase === "saving" &&
            current.probing &&
            phase === "continue"
          ))
      )
        return;
      if (reply.phase === "final" && current.discard !== reply.discard) return;
      if (veto || !hooks.canIssue()) {
        note({
          event: "reply-vetoed",
          phase,
          reason: veto ? "veto" : "cannot-issue",
        });
        return cancel();
      }
      resume(current);
      clearTimeout(timer);
      if (phase === "request") {
        current.phase = "continue";
        send({ requestId, phase: "continue" });
      } else if (phase === "continue") {
        const entering = current.phase !== "saving";
        current.phase = "saving";
        current.probing = false;
        if (entering) {
          probe = 0;
          note({ event: "saving" });
        }
        // unresponsive が届かない環境でも、遅い保存とは区別する。
        timer = setTimeout(() => {
          if (current?.requestId !== requestId || current.phase !== "saving")
            return;
          sendProbe(current, true);
        }, CLOSE_VETO_TIMEOUT_MS);
      } else if (reply.phase === "final")
        issue(current, reply.discard ? "discard" : "close");
    },
    control(control: CloseControl) {
      if (
        !current ||
        current.requestId !== control.requestId ||
        current.phase === "issued"
      ) {
        if (control.phase !== "cancel")
          note({
            event: "control-ignored",
            requestId: control.requestId,
            reason: !current
              ? "no-request"
              : current.requestId !== control.requestId
                ? "stale"
                : "issued",
          });
        return false;
      }
      if (control.phase === "cancel") cancel();
      else {
        if (current.phase !== "saving" || !registered || !hooks.canIssue()) {
          note({
            event: "control-ignored",
            reason: current.phase !== "saving" ? "not-saving" : "cannot-issue",
          });
          return false;
        }
        resume(current);
        clearTimeout(timer);
        current.discard = control.discard;
        current.phase = "final";
        note({ event: "final-sent", phase: "final" });
        send({ ...control, phase: "final" });
      }
      return true;
    },
    setHandlerRegistered(value: boolean) {
      registered = value;
      if (current && current.phase !== "issued" && !current.unavailable)
        cancel();
      else notifyCancelled();
    },
    setUnresponsive(value: boolean) {
      hung = value;
      if (value && !current?.unavailable) void ask("unresponsive");
      else notifyCancelled();
    },
    pending: () => !!current,
    cancel,
    navigating() {
      if (current?.phase !== "issued" && !current?.unavailable) cancel();
    },
    stoppedLoading() {
      if (current?.unavailable && hooks.canIssue()) return cancel();
      notifyCancelled();
    },
    dispose() {
      registered = hung = false;
      if (current?.phase === "issued") reset();
      else cancel();
      clearTimeout(retry);
      cancelled.clear();
    },
  };
}
