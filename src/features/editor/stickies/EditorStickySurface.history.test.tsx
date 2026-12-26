// @vitest-environment happy-dom
import { act, render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createBrowserMock } from "@/lib/browser-mock";
import { EditorStickySurface } from "./EditorStickySurface";
import { useEditorStickyStore } from "./editorStickyStore";
import type { EditorSticky } from "./editorStickyTypes";

interface Step {
  undo(): Promise<void>;
  redo(): Promise<void>;
}

const { invoke, push, card } = vi.hoisted(() => ({
  invoke: vi.fn(),
  push: vi.fn<(step: Step) => void>(),
  card: vi.fn<(props: { onDelete(row: EditorSticky): Promise<void> }) => null>(
    () => null,
  ),
}));
vi.mock("@/lib/tauri", () => ({ invoke }));
vi.mock("@/features/project/projectStore", () => ({
  useCurrentProjectId: () => "p",
}));
vi.mock("@/store/globalHistoryStore", () => ({
  useGlobalHistoryStore: { getState: () => ({ push, isReplaying: false }) },
}));
vi.mock("./EditorStickyCard", () => ({ EditorStickyCard: card }));

it("再度の取り消しには保存待ちを終えて削除した版を渡す", async ({
  onTestFinished,
}) => {
  const mock = await createBrowserMock();
  onTestFinished(() => mock.close());
  invoke.mockImplementation(mock.invoke);
  const key = { kind: "snippet", id: "s" } as const;
  const store = useEditorStickyStore.getState;
  const current = () => store().getForDocument("p", key)[0];
  const row = await store().create("p", key, {
    inlineOffset: 0,
    blockOffset: 0,
  });
  expect(row.version).toBe(0);
  expect(invoke.mock.calls[0][1].payload).not.toHaveProperty("previousVersion");
  render(
    <EditorStickySurface
      editor={null}
      documentKey={key}
      fontSize={16}
      verticalMode={false}
    >
      <div />
    </EditorStickySurface>,
  );
  await act(() => card.mock.calls[0][0].onDelete(row));
  const [step] = push.mock.calls[0];
  await act(() => step.undo());
  expect(current().version).toBe(1);
  await act(async () => {
    const pending = store().update(row.id, "p", key, { body: "追記" }, 1);
    await step.redo();
    expect((await pending).version).toBe(2);
  });
  expect(current()).toBeUndefined();
  await act(() => step.undo());
  const versions = invoke.mock.calls
    .filter(([command]) => command === "editor_sticky_create")
    .map(([, args]) => args.payload.previousVersion);
  expect(versions).toEqual([undefined, 0, 2]);
  expect(current().version).toBe(3);
});
