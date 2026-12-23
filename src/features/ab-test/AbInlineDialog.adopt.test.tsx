// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useAiSettingsStore } from "@/features/chat/store";
import { DEFAULT_AI_SETTINGS } from "@/features/chat/types";
import { useSettingsStore } from "@/features/settings/settingsStore";
import i18next from "@/lib/i18n";
import { seedWritableProject } from "@/test-utils/writableProject";
import type { AbComparePanel } from "./AbComparePanel";
import { AbInlineDialog } from "./AbInlineDialog";

const h = vi.hoisted(() => ({
  stream: vi.fn(),
  chosen: vi.fn(),
  create: vi.fn(async () => ({ id: "record" })),
}));
vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(),
  listen: async () => () => {},
}));
vi.mock("@/features/editor/beat/streamInlineAiText", () => ({
  streamInlineAiText: h.stream,
}));
vi.mock("./api", () => ({ createAbRun: h.create, setAbRunChosen: h.chosen }));
vi.mock("@/features/ai-audit/api", () => ({
  snapshotAiAuditWorkspacePath: () => "/workspace",
  beginAiAuditExecutionInWorkspace: async () => ({
    executionId: crypto.randomUUID(),
  }),
  cacheHitAiAuditExecution: vi.fn(),
}));

let panel: Parameters<typeof AbComparePanel>[0];
let adoption: Promise<void>;
vi.mock("./AbComparePanel", async (original) => {
  const { AbComparePanel } =
    await original<typeof import("./AbComparePanel")>();
  return {
    AbComparePanel: (props: typeof panel) => {
      panel = props;
      return (
        <AbComparePanel
          {...props}
          onAdopt={(id) => {
            adoption = Promise.resolve(props.onAdopt(id));
            adoption.catch(() => {});
          }}
        />
      );
    },
  };
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const onAdopt = vi.fn();
const onOpenChange = vi.fn();
const a = { ok: true, text: "案A" };
const b = { ok: true, text: "案B" };
const failed = { ok: false, error: "失敗" };

beforeEach(() => {
  vi.clearAllMocks();
  onAdopt.mockReset();
  h.chosen.mockReset().mockResolvedValue(undefined);
  h.stream.mockReset().mockResolvedValueOnce(a).mockResolvedValueOnce(b);
  publishCurrentProjectId("project");
  seedWritableProject();
  useAiSettingsStore.setState({
    settings: { ...DEFAULT_AI_SETTINGS, model: "model-a" },
    hasApiKey: true,
  });
  useSettingsStore.setState({ cache: { "abTest.defaultModelB": "model-b" } });
});

afterEach(() => {
  cleanup();
  publishCurrentProjectId(null);
});

function button(key: string) {
  return screen.getByRole("button", { name: i18next.t(`abTest.${key}`) });
}

function choose(index: number) {
  const button = screen.getAllByRole("button", {
    name: i18next.t("abTest.adopt"),
  })[index];
  expect(button).toBeEnabled();
  fireEvent.click(button);
  return adoption;
}

async function runDialog(three = false) {
  render(
    <AbInlineDialog
      open
      projectId="project"
      messages={[{ role: "user", content: "続き" }]}
      onAdopt={onAdopt}
      onOpenChange={onOpenChange}
    />,
  );
  if (three) fireEvent.click(button("addSlot"));
  fireEvent.click(button("run"));
  await screen.findByText(a.text);
  expect(button("run")).toBeEnabled();
}

function holdHistory(index: number) {
  const wait = gate();
  h.chosen.mockReturnValueOnce(wait.promise);
  const pending = choose(index);
  expect(h.chosen).toHaveBeenCalledOnce();
  return async () =>
    act(async () => {
      wait.release();
      await pending;
    });
}

function editVariant() {
  fireEvent.change(document.querySelector("textarea")!, {
    target: { value: "追記" },
  });
}

async function startRetry() {
  const wait = gate();
  const calls = h.stream.mock.calls.length;
  h.stream.mockImplementationOnce(async () => {
    await wait.promise;
    return { ok: true, text: "再生成" };
  });
  fireEvent.click(button("run"));
  await waitFor(() => expect(h.stream).toHaveBeenCalledTimes(calls + 1));
  expect(button("running")).toBeDisabled();
  return async () => {
    wait.release();
    await screen.findByText("再生成");
  };
}

it("履歴の待ちの間に同じ枠を連打しても、受け付けるのは一回", async () => {
  await runDialog();
  const finish = holdHistory(0);
  await choose(0);
  await finish();
  expect(h.chosen).toHaveBeenCalledOnce();
  expect(onAdopt).toHaveBeenCalledOnce();
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
});

it("履歴の待ちの間に別の枠を選んでも、最初の候補だけを渡す", async () => {
  await runDialog();
  const finish = holdHistory(0);
  await choose(1);
  expect.soft(panel.chosenId).toBe(panel.columns[0].id);
  expect.soft(screen.getByText(i18next.t("abTest.chosenBadge"))).toBeVisible();
  expect.soft(onAdopt).not.toHaveBeenCalled();
  await finish();
  expect
    .soft(h.chosen)
    .toHaveBeenCalledExactlyOnceWith("project", "record", panel.columns[0].id);
  expect(onAdopt.mock.calls.map(([text]) => text)).toEqual([a.text]);
});

it.each(["変更", "削除", "再実行の途中", "再実行の完了"])(
  "履歴の待ちの間に選んだ枠が変われば渡さない（%s）",
  async (step) => {
    await runDialog();
    const finish = holdHistory(step === "再実行の途中" ? 0 : 1);
    let complete: (() => Promise<void>) | undefined;
    if (step === "変更") editVariant();
    if (step === "削除") fireEvent.click(button("removeSlot"));
    if (step === "再実行の途中") {
      editVariant();
      complete = await startRetry();
    }
    if (step === "再実行の完了") {
      fireEvent.click(button("run"));
      await waitFor(() => expect(h.create).toHaveBeenCalledTimes(2));
      expect(h.stream).toHaveBeenCalledTimes(2);
    }
    await choose(0);
    await finish();
    expect(onAdopt).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    await complete?.();
    await choose(0);
    expect(onAdopt).toHaveBeenCalledOnce();
    expect(onAdopt.mock.calls[0][0]).toBe(a.text);
  },
);

it("onAdopt の応答を待つ間も二つ目の選択を受け付けない", async () => {
  await runDialog();
  const wait = gate();
  onAdopt.mockReturnValueOnce(wait.promise.then(() => false));
  const pending = choose(0);
  await waitFor(() => expect(onAdopt).toHaveBeenCalledOnce());
  await choose(1);
  wait.release();
  await pending;
  expect(h.chosen).toHaveBeenCalledOnce();
  expect(onAdopt).toHaveBeenCalledOnce();
  expect(onOpenChange).not.toHaveBeenCalled();
  await choose(1);
  expect(onAdopt.mock.calls.map(([text]) => text)).toEqual([a.text, b.text]);
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
});

it("ほかの枠だけを変更しても、選んだ候補を渡す", async () => {
  await runDialog();
  const finish = holdHistory(0);
  editVariant();
  await finish();
  expect(onAdopt.mock.calls.map(([text]) => text)).toEqual([a.text]);
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
});

it.each(["同期 false", "非同期 false"])("%s なら閉じない", async (mode) => {
  await runDialog();
  onAdopt.mockReturnValueOnce(
    mode === "同期 false" ? false : Promise.resolve(false),
  );
  await choose(0);
  expect(onOpenChange).not.toHaveBeenCalled();
  await choose(0);
  expect(onAdopt).toHaveBeenCalledTimes(2);
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
});

it.each(["同期 true", "非同期 true", "値なし"])(
  "%s なら一度だけ閉じる",
  async (mode) => {
    await runDialog();
    if (mode === "同期 true") onAdopt.mockReturnValueOnce(true);
    if (mode === "非同期 true") onAdopt.mockResolvedValueOnce(true);
    await choose(0);
    expect(onAdopt).toHaveBeenCalledOnce();
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  },
);

it("履歴の書込みが失敗しても採用でき、受付が残らない", async () => {
  await runDialog();
  h.chosen.mockRejectedValueOnce(new Error("履歴"));
  await choose(0);
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  await choose(1);
  expect(onAdopt.mock.calls.map(([text]) => text)).toEqual([a.text, b.text]);
});

it("実行中に再利用した枠は今までどおり採用できる", async () => {
  await runDialog();
  editVariant();
  const finish = await startRetry();
  await choose(0);
  expect(onAdopt.mock.calls.map(([text]) => text)).toEqual([a.text]);
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  await finish();
});

it("実行中に採用した再利用枠は、待ちの間にその実行が終わったら渡さない", async () => {
  h.stream.mockResolvedValueOnce(failed);
  await runDialog(true);
  expect(screen.getByText(failed.error)).toBeInTheDocument();
  const finishRun = await startRetry();
  const finishHistory = holdHistory(0);
  await finishRun();
  await finishHistory();
  expect(h.stream).toHaveBeenCalledTimes(4);
  expect(onAdopt).not.toHaveBeenCalled();
  expect(onOpenChange).not.toHaveBeenCalled();
});

it("選べない枠を押した後も、別の枠を選べる", async () => {
  h.stream.mockReset().mockResolvedValueOnce(a).mockResolvedValueOnce(failed);
  await runDialog();
  await panel.onAdopt(panel.columns[1].id);
  expect(onAdopt).not.toHaveBeenCalled();
  expect(h.chosen).not.toHaveBeenCalled();
  expect(onOpenChange).not.toHaveBeenCalled();
  await choose(0);
  expect(onAdopt).toHaveBeenCalledOnce();
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
});

it("採用の処理が拒否されたら閉じず、受付が残らない", async () => {
  await runDialog();
  onAdopt.mockRejectedValueOnce(new Error("拒否"));
  await expect(choose(0)).rejects.toThrow("拒否");
  expect(onOpenChange).not.toHaveBeenCalled();
  await choose(0);
  expect(onAdopt).toHaveBeenCalledTimes(2);
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
});
