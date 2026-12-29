/**
 * 実 Chromium で動かす Matrix の列ヘッダー横スクロール同期・章メニューのテスト。
 *
 * gate 対象 (4d947fbe "列ヘッダーを横スクロールに追従させ"): body を横スクロール
 * すると、別コンテナ(overflowX:hidden の headerRef)に居る列ヘッダーが scroll
 * リスナ (MatrixTable.tsx:105-113) 経由で body.scrollLeft を mirror し、列ヘッダー
 * セルが body セルと x 整列を保つ — という invariant。happy-dom は flex/overflow の
 * 実寸も scroll extent も計算せず、virtualizer も空配列を返すため単体では検証不能。
 * 差分検証済み: sync リスナを潰すと 2 本目(追従)が落ちる。
 *
 * 重要: test-setup-browser.ts は @tanstack/react-virtual を global mock している
 * (全 item レンダ・windowing 無効)。それだと「実 virtualizer が実 scroll element を
 * 測って windowing する」部分が coverage theater になるため、このファイルだけ
 * 実物で上書きする。windowing assertion (rendered < 全列) がその番人を兼ねる。
 */
import { vi } from "vitest";
// test-setup-browser.ts の global mock を、このファイルだけ実物で上書きする
// （browser mode では vi.unmock が mocker registry と競合するため importOriginal 経由）。
vi.mock(
  "@tanstack/react-virtual",
  async (importOriginal) => await importOriginal(),
);

import { describe, it, expect, beforeEach } from "vitest";
import type { ComponentProps } from "react";
import { render, act, fireEvent, screen } from "@testing-library/react";
import { userEvent } from "vitest/browser";
import { gridBeatScope } from "@/features/editor/beat/gridBeatMutationQueue";
import { hasUnresolvedMatrixBeatDrafts } from "@/lib/editorQuiescence";
import { makeNodeData } from "@/test-utils/nodeFixture";
import { getBeatDraft } from "./beatDraft";
import { MatrixTable } from "./MatrixTable";
import { useMatrixStore } from "./matrixStore";
import type { MatrixRow } from "./lib/deriveRows";
import type { MatrixColumnOrHeader } from "./lib/deriveColumns";
import type { CellInfo } from "./lib/deriveCells";

const COLS = 30; // COL_WIDTH=80 → 全幅 2400px、host 600px で横溢れ
const columns = Array.from({ length: COLS }, (_, i) => ({
  key: `c${i}`,
  entry: { id: `e${i}`, name: `列${i}`, type: "character" },
  isSectionHeader: false,
})) as unknown as MatrixColumnOrHeader[];

const rows = Array.from({ length: 3 }, (_, i) => ({
  node: {
    id: `s${i}`,
    title: `シーン${i}`,
    povCharacterId: null,
    locationId: null,
  },
  depth: 0,
  isFolder: false,
})) as unknown as MatrixRow[];

const cellMap = new Map<string, CellInfo>();
const beatPovCache = new Set<string>();
const noop = () => {};
const asyncNoop = async () => {};

const raf = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
// virtualizer の計測 state 更新を act 内で flush（act 警告回避 + 再レンダ反映）
const settle = async () => {
  await act(async () => {
    await raf();
    await raf();
  });
};

function renderMatrix(
  overrides: Partial<ComponentProps<typeof MatrixTable>> = {},
) {
  return render(
    <div
      style={{
        position: "fixed",
        top: 0,
        left: 0,
        width: 600,
        height: 400,
        display: "flex",
        flexDirection: "column",
      }}
    >
      <MatrixTable
        rows={rows}
        columns={columns}
        cellMap={cellMap}
        beatPovCache={beatPovCache}
        displayMode="dot"
        showMode="codex-characters"
        onOpenScene={noop}
        onPin={asyncNoop}
        onRemovePin={asyncNoop}
        onAddBeat={asyncNoop}
        onAddScene={asyncNoop}
        onRenameNode={noop}
        onRevealInScenes={noop}
        onRevealInGrid={noop}
        {...overrides}
      />
    </div>,
  );
}

function renderMatrixInWorkspace(
  backgroundEnabled: boolean,
  glassEnabled: boolean,
) {
  return render(
    <div
      className="app-shell"
      style={{
        position: "fixed",
        inset: 0,
        width: 600,
        height: 400,
      }}
    >
      <main id="main-content" style={{ width: "100%", height: "100%" }}>
        <div
          data-editor-ambient
          data-background-enabled={backgroundEnabled ? "true" : "false"}
        />
        <div
          data-workspace-glass-root
          data-workspace-fluid-glass={glassEnabled ? "true" : "false"}
          style={{ width: "100%", height: "100%" }}
        >
          <section
            data-ambient-glass-surface="panel"
            className="gx-panel"
            style={{
              width: "100%",
              height: "100%",
              display: "flex",
              flexDirection: "column",
            }}
          >
            <MatrixTable
              rows={rows}
              columns={columns}
              cellMap={cellMap}
              beatPovCache={beatPovCache}
              displayMode="dot"
              showMode="codex-characters"
              onOpenScene={noop}
              onPin={asyncNoop}
              onRemovePin={asyncNoop}
              onAddBeat={asyncNoop}
              onAddScene={asyncNoop}
              onRenameNode={noop}
              onRevealInScenes={noop}
              onRevealInGrid={noop}
            />
          </section>
        </div>
      </main>
    </div>,
  );
}

function computedBackgroundAlpha(element: HTMLElement): number {
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("2D canvas is unavailable");
  context.clearRect(0, 0, 1, 1);
  context.fillStyle = getComputedStyle(element).backgroundColor;
  context.fillRect(0, 0, 1, 1);
  return context.getImageData(0, 0, 1, 1).data[3] / 255;
}

const left = (el: Element) => el.getBoundingClientRect().left;

beforeEach(() => {
  useMatrixStore.setState({
    collapsedRowIds: new Set<string>(),
    pinnedColumnIds: [],
    collapsedTypeSections: [],
    activeCustomSetId: null,
  });
});

it.each([
  ["header", "Add beat to this scene"],
  ["cell", "Add beat (with @列1)"],
])("%s のビート追加は開いただけでは下書きを作らない", async (target, label) => {
  const onAddBeat = vi.fn(asyncNoop);
  renderMatrix({ onAddBeat });
  await settle();
  const trigger =
    target === "cell"
      ? screen.getByTestId("mx-cell-0-1")
      : screen.getByText("シーン0");
  await act(() => userEvent.click(trigger, { button: "right" }));
  const item = screen.getByRole("button", { name: label });
  await act(() => userEvent.click(item, { position: { x: 10, y: 10 } }));
  await settle();
  expect(item).not.toBeInTheDocument();
  const input = screen.getByRole("textbox");
  expect(input).toHaveValue(target === "cell" ? "@列1 " : "");
  expect(onAddBeat).not.toHaveBeenCalled();
  const column = target === "cell" ? columns[1].key : null;
  const field = JSON.stringify([gridBeatScope("s0"), column]);
  expect(getBeatDraft(field)).toBeUndefined();
});

describe("MatrixTable 章メニュー (real Chromium)", () => {
  const chapter = makeNodeData({
    id: "ch1",
    title: "第1章",
    nodeType: "folder",
  });

  it("章セルの + は外側クリックで場面を保存し、ビート稿を作らない", async () => {
    const onAddScene = vi.fn(asyncNoop);
    const onAddBeat = vi.fn(asyncNoop);
    renderMatrix({
      rows: [{ node: chapter, depth: 0, isFolder: true }],
      onAddScene,
      onAddBeat,
    });
    await settle();
    await userEvent.hover(screen.getByTestId("mx-cell-0-1"));
    await act(() => userEvent.click(screen.getByRole("button", { name: "+" })));
    const input = screen.getByRole("textbox");
    expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
    await act(() => userEvent.keyboard("note"));
    expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
    expect(onAddScene).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.mouseDown(document.body);
    });
    expect(input).not.toBeInTheDocument();
    expect(onAddScene).toHaveBeenCalledExactlyOnceWith("ch1", "e1", "note");
    expect(onAddBeat).not.toHaveBeenCalled();
    expect(hasUnresolvedMatrixBeatDrafts()).toBe(false);
  });

  async function chooseItem(target: "cell" | "header", label: string) {
    const onAddScene = vi.fn(asyncNoop);
    const onRenameNode = vi.fn();
    const onRevealInScenes = vi.fn();
    renderMatrix({
      rows: [{ node: chapter, depth: 0, isFolder: true }],
      onAddScene,
      onRenameNode,
      onRevealInScenes,
    });
    await settle();
    const trigger =
      target === "cell"
        ? screen.getByTestId("mx-cell-0-1")
        : screen.getByText(chapter.title);
    await act(() => userEvent.click(trigger, { button: "right" }));
    const item = screen.getByRole("button", { name: label });
    // 狭い viewport でもメニューの画面内にある部分をクリックする。
    await act(() => userEvent.click(item, { position: { x: 10, y: 10 } }));
    expect(item).not.toBeInTheDocument();
    return { onAddScene, onRenameNode, onRevealInScenes };
  }

  it.each([
    ["cell", "Add scene to 第1章 (with @列1)", "e1"],
    ["cell", "Add scene to 第1章 (no association)", null],
    ["header", "Add scene to 第1章", null],
  ] as const)("%s: %s から入力して確定する", async (target, label, entryId) => {
    const { onAddScene } = await chooseItem(target, label);
    expect(onAddScene).not.toHaveBeenCalled();
    const input = screen.getByRole("textbox");
    expect(input).toBeVisible();
    await act(() => userEvent.fill(input, "場面の概要"));
    await act(() => userEvent.keyboard("{Enter}"));
    expect(onAddScene).toHaveBeenCalledExactlyOnceWith(
      "ch1",
      entryId,
      "場面の概要",
    );
    expect(input).not.toBeInTheDocument();
  });

  it.each([
    [
      "cell",
      "Open chapter folder in Scenes panel",
      "onRevealInScenes",
      ["ch1"],
    ],
    ["header", "Show in Scenes panel", "onRevealInScenes", ["ch1"]],
    ["header", "Rename chapter", "onRenameNode", ["ch1", "第1章"]],
  ] as const)(
    "%s: %s は入力欄を開かない",
    async (target, label, action, args) => {
      const callbacks = await chooseItem(target, label);
      expect(callbacks[action]).toHaveBeenCalledExactlyOnceWith(...args);
      expect(callbacks.onAddScene).not.toHaveBeenCalled();
      expect(screen.queryByRole("textbox")).toBeNull();
    },
  );

  it.each(["Collapse", "Expand"])("%s は入力欄を開かない", async (label) => {
    const { toggleRowCollapsed } = useMatrixStore.getState();
    const toggle = vi.fn(toggleRowCollapsed);
    useMatrixStore.setState({
      collapsedRowIds: new Set(label === "Expand" ? [chapter.id] : []),
      toggleRowCollapsed: toggle,
    });
    try {
      const { onAddScene } = await chooseItem("header", label);
      expect(toggle).toHaveBeenCalledExactlyOnceWith(chapter.id);
      expect(onAddScene).not.toHaveBeenCalled();
      expect(screen.queryByRole("textbox")).toBeNull();
    } finally {
      act(() => useMatrixStore.setState({ toggleRowCollapsed }));
    }
  });
});

describe("MatrixTable 列ヘッダー横スクロール同期 (real Chromium)", () => {
  it("実 virtualizer が windowing し、スクロール前は header/body セルが x 整列", async () => {
    const { container } = renderMatrix();
    await settle();

    // 実 virtualizer の番人: mock(全レンダ)なら 30 個出て落ちる
    const heads = container.querySelectorAll('[data-testid^="mx-colhead-"]');
    expect(heads.length).toBeGreaterThan(0);
    expect(heads.length).toBeLessThan(COLS);

    const body = container.querySelector<HTMLElement>(
      '[data-testid="mx-body"]',
    )!;
    const header = container.querySelector<HTMLElement>(
      '[data-testid="mx-header"]',
    )!;
    expect(body.scrollLeft).toBe(0);
    expect(header.scrollLeft).toBe(0);

    // 同一列(index 5)の header セルと body セルが x 整列
    const head5 = container.querySelector('[data-testid="mx-colhead-5"]')!;
    const cell5 = container.querySelector('[data-testid="mx-cell-0-5"]')!;
    expect(Math.abs(left(head5) - left(cell5))).toBeLessThanOrEqual(1);
  });

  it("body を横スクロールすると列ヘッダーが追従し x 整列を保つ", async () => {
    const { container } = renderMatrix();
    await settle();

    const body = container.querySelector<HTMLElement>(
      '[data-testid="mx-body"]',
    )!;
    const header = container.querySelector<HTMLElement>(
      '[data-testid="mx-header"]',
    )!;

    // body を 160px 横スクロール → scroll リスナで header が mirror するはず
    await act(async () => {
      body.scrollLeft = 160;
      body.dispatchEvent(new Event("scroll"));
      await raf();
      await raf();
    });

    // sync 本体 (4d947fbe の gate): header が body の scrollLeft を mirror
    expect(header.scrollLeft).toBe(160);

    // スクロール後も同一列の header/body セルが x 整列 (col 5 は依然レンダ範囲内)
    const head5 = container.querySelector('[data-testid="mx-colhead-5"]')!;
    const cell5 = container.querySelector('[data-testid="mx-cell-0-5"]')!;
    expect(head5).toBeTruthy();
    expect(cell5).toBeTruthy();
    expect(Math.abs(left(head5) - left(cell5))).toBeLessThanOrEqual(1);
  });

  it("Glass 時だけ sticky ヘッダーと行ラベルを frosted fill にする", async () => {
    const { container } = renderMatrixInWorkspace(true, true);
    await settle();

    const host = container.querySelector<HTMLElement>(
      '[data-ambient-glass-surface="panel"]',
    )!;
    const columnHeader = container.querySelector<HTMLElement>(
      '[data-matrix-sticky-surface="column-header"]',
    )!;
    const rowHeader = container.querySelector<HTMLElement>(
      '[data-matrix-sticky-surface="row-header"]',
    )!;

    expect(columnHeader).toBeTruthy();
    expect(rowHeader).toBeTruthy();
    expect(computedBackgroundAlpha(columnHeader)).toBeCloseTo(0.7, 1);
    expect(computedBackgroundAlpha(rowHeader)).toBeCloseTo(0.7, 1);
    expect(getComputedStyle(columnHeader).backdropFilter).toBe("none");
    expect(getComputedStyle(rowHeader).backdropFilter).toBe("none");
    expect(getComputedStyle(host).backdropFilter).toContain("blur(14px)");

    const body = container.querySelector<HTMLElement>(
      '[data-testid="mx-body"]',
    )!;
    const stickyLeft = left(rowHeader);
    await act(async () => {
      body.scrollLeft = 160;
      body.dispatchEvent(new Event("scroll"));
      await raf();
      await raf();
    });
    expect(Math.abs(left(rowHeader) - stickyLeft)).toBeLessThanOrEqual(1);
  });

  it.each([
    { backgroundEnabled: false, glassEnabled: true },
    { backgroundEnabled: true, glassEnabled: false },
  ])(
    "背景または Glass が無効なら sticky 面を不透明に戻す ($backgroundEnabled/$glassEnabled)",
    async ({ backgroundEnabled, glassEnabled }) => {
      const { container } = renderMatrixInWorkspace(
        backgroundEnabled,
        glassEnabled,
      );
      await settle();

      const columnHeader = container.querySelector<HTMLElement>(
        '[data-matrix-sticky-surface="column-header"]',
      )!;
      const rowHeader = container.querySelector<HTMLElement>(
        '[data-matrix-sticky-surface="row-header"]',
      )!;

      expect(computedBackgroundAlpha(columnHeader)).toBe(1);
      expect(computedBackgroundAlpha(rowHeader)).toBe(1);
    },
  );
});
