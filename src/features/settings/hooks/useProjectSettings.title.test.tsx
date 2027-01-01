// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectCategory } from "../categories/ProjectCategory";
import {
  _resetProjectMetadataWritesForTests,
  flushProjectMetadataWrites,
  scheduleProjectMetadataWrite,
} from "./projectMetadataWriteQueue";
import { useProjectSettings } from "./useProjectSettings";

const { updateProject } = vi.hoisted(() => ({
  updateProject: vi.fn(async (id: string, patch: { title?: string }) => {
    if (patch.title === "") throw new Error("empty title");
    return { id };
  }),
}));

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/features/project/api", () => ({
  updateProject,
  getProject: vi.fn(async (id: string) => ({
    id,
    title: "元の題",
    language: "ja",
    aiPolicy: {},
    updatedAt: "2026-12-19T00:00:00Z",
  })),
}));
vi.mock("@/features/project/projectStore", () => ({
  useCurrentProjectId: () => "p1",
  getCurrentProjectId: () => "p1",
  useProjectStore: {
    getState: () => ({ projects: [], refreshProjects: vi.fn() }),
    subscribe: () => () => {},
  },
}));
vi.mock("./projectMetadataWriteQueue", { spy: true });
vi.mock("../categories/TimelapseSettings", () => ({
  TimelapseSettings: () => null,
}));
vi.mock("@/prompts/englishLoaderPort", () => ({
  registerEnglishPromptLoader: vi.fn(),
  loadRegisteredEnglishPrompts: vi.fn(),
}));

afterEach(() => {
  cleanup();
  _resetProjectMetadataWritesForTests();
  vi.useRealTimers();
  vi.clearAllMocks();
});

async function openTitle() {
  render(<ProjectCategory />);
  const input = await screen.findByDisplayValue<HTMLInputElement>("元の題");
  input.focus();
  return input;
}

function scheduledTitles() {
  return vi
    .mocked(scheduleProjectMetadataWrite)
    .mock.calls.filter(([write]) => write.field === "title")
    .map(([write]) => write.value);
}

it("作品名を空にしても、空の題を保存の予約に入れない", async () => {
  const { result } = renderHook(() => useProjectSettings());
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  act(() => result.current.updateField("title", ""));
  expect(scheduleProjectMetadataWrite).not.toHaveBeenCalledWith(
    expect.objectContaining({ field: "title", value: "" }),
  );
});

it("全選択して削除した後は、打ち直した題だけを表示して予約する", async () => {
  const user = userEvent.setup();
  const input = await openTitle();
  input.select();
  await user.keyboard("{Delete}");
  expect(input.value).toBe("");
  await user.keyboard("新");
  expect(input.value).toBe("新");
  expect(scheduledTitles()).toEqual(["新"]);
});

it.each([false, true])(
  "最後まで消して離れると、焦点が入った時の題に戻して保存する（途中の保存済み: %s）",
  async (persisted) => {
    const input = await openTitle();
    const user = userEvent.setup();
    await user.keyboard("{End}{Backspace}{Backspace}");
    expect(input.value).toBe("元");
    if (persisted) {
      await waitFor(() =>
        expect(updateProject).toHaveBeenCalledWith("p1", { title: "元" }),
      );
    }
    await user.keyboard("{Backspace}");
    expect(input.value).toBe("");
    await user.tab();
    expect(input.value).toBe("元の題");
    expect(scheduledTitles()).toEqual(["元の", "元", "元の題"]);
    await act(flushProjectMetadataWrites);
    expect(updateProject).toHaveBeenCalledTimes(persisted ? 2 : 1);
    expect(updateProject).toHaveBeenLastCalledWith("p1", { title: "元の題" });
  },
);

it("再び焦点が入ったときは、未確定の題ではなく直近の保存済みの題に戻す", async () => {
  const input = await openTitle();
  fireEvent.change(input, { target: { value: "確定" } });
  await act(flushProjectMetadataWrites);
  fireEvent.change(input, { target: { value: "未確定" } });
  fireEvent.blur(input);
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "" } });
  fireEvent.blur(input);
  expect(input.value).toBe("確定");
  await act(flushProjectMetadataWrites);
  expect(updateProject).toHaveBeenLastCalledWith("p1", { title: "確定" });
});

it("保存が競合しても未保存の下書きに続きを打てる", async () => {
  const input = await openTitle();
  vi.useFakeTimers();
  fireEvent.change(input, { target: { value: "A" } });
  fireEvent.change(input, { target: { value: "AB" } });
  updateProject.mockRejectedValueOnce(new Error("PROJECT_VERSION_MISMATCH"));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  vi.useRealTimers();
  expect(input.value).toBe("AB");
  expect(screen.getByText("未保存")).toBeVisible();
  await userEvent.type(input, "C");
  expect(input.value).toBe("ABC");
  expect(scheduledTitles()).toEqual(["A", "AB", "ABC"]);
  expect(screen.getByText("未保存")).toBeVisible();
  await act(flushProjectMetadataWrites);
  expect(screen.queryByText("未保存")).toBeNull();
});

it("書き込みエラーの後、同じ予約の再送が成功すると未保存を外す", async () => {
  const input = await openTitle();
  updateProject.mockRejectedValueOnce(new Error("disk full"));
  fireEvent.change(input, { target: { value: "新" } });
  await act(async () => {
    await expect(flushProjectMetadataWrites()).rejects.toThrow("disk full");
  });
  expect(input.value).toBe("新");
  expect(screen.getByText("未保存")).toBeVisible();
  await act(flushProjectMetadataWrites);
  expect(screen.queryByText("未保存")).toBeNull();
  expect(scheduledTitles()).toEqual(["新"]);
  expect(updateProject).toHaveBeenCalledTimes(2);
});

it("題が空のままでも切替前の保存を妨げない", async () => {
  const input = await openTitle();
  fireEvent.change(input, { target: { value: "" } });
  await act(flushProjectMetadataWrites);
  expect(updateProject).not.toHaveBeenCalled();
});

it("日本語の変換中に全部消しても元の題を差し込まない", async () => {
  const input = await openTitle();
  fireEvent.compositionStart(input);
  for (const data of ["", "しん", "新"]) {
    fireEvent.compositionUpdate(input, { data });
    fireEvent.input(input, { target: { value: data }, isComposing: true });
    expect(input.value).toBe(data);
  }
  fireEvent.compositionEnd(input, { data: "新" });
  expect(input.value).toBe("新");
  expect(scheduledTitles()).toEqual(["しん", "新"]);
});
