// @vitest-environment happy-dom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GENERIC_IMPORT_RESPONSE_VERSION as version } from "@/prompts/shared/importMaterial";
import { AiImportRun, type AiImportReply } from "../ai/aiImportRun";
import { AiImportFlow } from "./AiImportFlow";

const mocks = vi.hoisted(() => ({
  gate: { presentation: "enabled", tooltip: null as string | null },
  current: true,
  listeners: new Set<() => void>(),
  classify: vi.fn(),
  partition: vi.fn(),
  extract: vi.fn(),
  apply: vi.fn(),
  confirm: vi.fn(async () => undefined),
}));
vi.mock("react-i18next", async (original) => ({
  ...(await original<typeof import("react-i18next")>()),
  useTranslation: () => ({ t }),
}));
const t = (key: string, values?: Record<string, unknown>): string =>
  values ? `${key} ${JSON.stringify(values)}` : key;
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));
vi.mock("@/features/ai-policy/useAiGate", () => ({
  useAiGate: () => mocks.gate,
}));
vi.mock("@/features/license/gate", () => ({ blockIfUnlicensed: () => false }));
vi.mock("@/features/project/projectCreateConfirm", () => ({
  confirmBeforeProjectCreate: mocks.confirm,
  ProjectCreateDeclinedError: class extends Error {},
}));
const subscribe = (listener: () => void) => {
  mocks.listeners.add(listener);
  return () => mocks.listeners.delete(listener);
};
vi.mock("@/features/project/projectStore", () => ({
  getCurrentProjectLanguage: () => "ja",
  useProjectStore: { subscribe: (listener: () => void) => subscribe(listener) },
}));
vi.mock("@/features/workspace/store", () => ({
  useWorkspaceStore: {
    subscribe: (listener: () => void) => subscribe(listener),
  },
}));
vi.mock("../ai/aiImportSend", () => ({
  aiImportRecipients: () => ["OpenAI / gpt-x"],
  captureAiImportAuthority: () => ({ projectId: "p1" }),
  isAiImportAuthorityCurrent: () => mocks.current,
  createAiImportSendPort: () => ({
    classify: mocks.classify,
    partition: mocks.partition,
    extract: mocks.extract,
  }),
}));
vi.mock("../ai/applyAiImport", () => ({
  applyAiImport: mocks.apply,
  AiImportPublishUnknownError: class extends Error {},
}));

const replied = (value: object): AiImportReply => ({
  status: "replied",
  text: JSON.stringify({ version, ...value }),
  model: null,
});

async function pickFile() {
  const onComplete = vi.fn();
  const onBusyChange = vi.fn();
  const view = render(
    <AiImportFlow
      onClose={vi.fn()}
      onComplete={onComplete}
      onBusyChange={onBusyChange}
    />,
  );
  fireEvent.change(screen.getByTestId("ai-import-folder"), {
    target: {
      files: [
        new File(["神崎零は左利き。"], "設定.txt"),
        new File(["秘密"], "送らない.txt"),
      ],
    },
  });
  await screen.findByText("import.ai.start");
  return { ...view, onComplete, onBusyChange };
}
const click = (name: string | RegExp) =>
  fireEvent.click(screen.getByRole("button", { name }));

describe("AiImportFlow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listeners.clear();
    mocks.current = true;
    mocks.gate = { presentation: "enabled", tooltip: null };
    mocks.classify.mockImplementation(async ({ files }) =>
      replied({
        files: files.map(({ key }: { key: string }) => ({
          key,
          role: "settings",
        })),
      }),
    );
    mocks.extract.mockResolvedValue(
      replied({
        codex: [
          {
            type: "character",
            name: "神崎零",
            aliases: [],
            description: "左利き。",
            evidence: [1],
            sources: [{ startLine: 1, endLine: 1 }],
          },
        ],
        notes: [],
        snippets: [],
        scenes: [],
        threads: [],
        foreshadows: [],
      }),
    );
    mocks.apply.mockResolvedValue({
      projectId: "p2",
      scenes: 0,
      codex: 1,
      notes: 0,
      snippets: 0,
      threads: 0,
      foreshadows: 0,
    });
  });

  it("開始を押すまで送らず、外したファイルは送らず、選んだ候補だけを保存する", async () => {
    const { onComplete } = await pickFile();
    expect(screen.getByText(/OpenAI \/ gpt-x/u)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: /送らない/u }));
    expect(mocks.classify).not.toHaveBeenCalled();

    click("import.ai.start");
    const save = await screen.findByRole("button", {
      name: /import\.ai\.save /,
    });
    const sent = JSON.stringify([
      mocks.classify.mock.calls,
      mocks.extract.mock.calls,
    ]);
    expect(sent).toContain("設定.txt");
    expect(sent).not.toMatch(/送らない|秘密/u);
    expect(mocks.apply).not.toHaveBeenCalled();

    fireEvent.click(save);
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.apply.mock.calls[0]![0].selected).toMatchObject({
      codex: [{ name: "神崎零", description: "左利き。" }],
      notes: [],
    });
  });

  it("方針がオフなら開始できない", async () => {
    mocks.gate = { presentation: "hidden", tooltip: null };
    await pickFile();
    expect(
      screen.getByRole("button", { name: "import.ai.start" }),
    ).toHaveProperty("disabled", true);
    expect(screen.getByText("import.ai.policyOff")).toBeTruthy();
  });

  it("作品が切り替わると、残りを送らず、保存もできない", async () => {
    let answer!: (reply: AiImportReply) => void;
    mocks.classify.mockReturnValue(
      new Promise<AiImportReply>((resolve) => (answer = resolve)),
    );
    await pickFile();
    click("import.ai.start");
    await waitFor(() => expect(mocks.listeners.size).toBe(1));
    mocks.current = false;
    act(() => mocks.listeners.forEach((listener) => listener()));
    expect(screen.getByRole("alert").textContent).toBe(
      "import.ai.stoppedBySwitch",
    );
    await act(async () => answer(replied({ files: [] })));
    expect(mocks.extract).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: /save/u })).toBeNull();
  });

  it("画面を閉じると、残りを送らない", async () => {
    let answer!: (reply: AiImportReply) => void;
    mocks.classify.mockReturnValue(
      new Promise<AiImportReply>((resolve) => (answer = resolve)),
    );
    const { unmount, onBusyChange } = await pickFile();
    click("import.ai.start");
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(true));
    unmount();
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
    await act(async () =>
      answer(replied({ files: [{ key: "F0001", role: "settings" }] })),
    );
    expect(mocks.extract).not.toHaveBeenCalled();
  });

  it("結果を候補にまとめられない時は、理由を示して閉じられる", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = vi
      .spyOn(AiImportRun.prototype, "result")
      .mockImplementationOnce(() => {
        throw new Error("broken");
      });
    await pickFile();
    click("import.ai.start");
    expect((await screen.findByRole("alert")).textContent).toBe(
      "import.ai.resultFailed",
    );
    expect(screen.getByRole("button", { name: "import.close" })).toBeTruthy();
    result.mockRestore();
    log.mockRestore();
  });

  it("保存に失敗したら候補に戻り、選び直して再び保存できる", async () => {
    mocks.apply.mockRejectedValueOnce(new Error("disk"));
    const { onComplete } = await pickFile();
    click("import.ai.start");
    fireEvent.click(
      await screen.findByRole("button", { name: /import\.ai\.save / }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "import.ai.saveFailed",
    );
    click(/import\.ai\.save /);
    await waitFor(() => expect(onComplete).toHaveBeenCalledTimes(1));
  });

  it("中止してすぐ始め直しても、前の返事が届くまで次を送らず、結果も混ざらない", async () => {
    let answer!: (reply: AiImportReply) => void;
    mocks.classify.mockReturnValueOnce(
      new Promise<AiImportReply>((resolve) => (answer = resolve)),
    );
    await pickFile();
    click("import.ai.start");
    await waitFor(() => expect(mocks.classify).toHaveBeenCalledTimes(1));
    click("import.ai.stop");
    click("import.ai.start");
    await act(async () => undefined);
    expect(mocks.classify).toHaveBeenCalledTimes(1);
    await act(async () => answer(replied({ files: [] })));
    await screen.findByRole("button", { name: /import\.ai\.save / });
    expect(mocks.classify).toHaveBeenCalledTimes(2);
  });

  it("保存中に作品が切り替わって失敗したら、再保存できない画面に閉じ込めない", async () => {
    mocks.apply.mockImplementationOnce(async () => {
      mocks.current = false;
      throw new Error("switched");
    });
    await pickFile();
    click("import.ai.start");
    fireEvent.click(
      await screen.findByRole("button", { name: /import\.ai\.save / }),
    );
    expect((await screen.findByRole("alert")).textContent).toBe(
      "import.ai.stoppedBySwitch",
    );
    expect(screen.getByRole("button", { name: "import.close" })).toBeTruthy();
  });
});
