// 送信の直前の確認：方針が壊れた・未読込の作品では AI 分岐を送らない。
// 方針の門（policyGuard）と作品の store は実物を使う。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";

const mockInvoke = vi.hoisted(() => vi.fn());

vi.mock("@/lib/tauri", () => ({ invoke: mockInvoke }));
vi.mock("@/features/ai-usage/recordAiUsage", () => ({
  recordAiUsage: vi.fn(),
}));

import { publishCurrentProjectId } from "@/application/project/currentProjectAuthority";
import { useProjectStore } from "@/features/project/projectStore";
import { useWorkspaceStore } from "@/features/workspace/store";
import type { Project } from "@/features/project/api";
import { generateAiBranchCards } from "./mapAiApi";

const PROJECT_ID = "project-map";

function setProjectPolicy(aiPolicy: string | null | undefined) {
  publishCurrentProjectId(PROJECT_ID);
  useProjectStore.setState({
    currentProjectId: PROJECT_ID,
    projects:
      aiPolicy === undefined ? [] : [{ id: PROJECT_ID, aiPolicy } as Project],
  });
}

const sends = () =>
  mockInvoke.mock.calls.filter(([command]) => command === "send_chat_message")
    .length;

beforeEach(() => {
  mockInvoke.mockReset();
  mockInvoke.mockImplementation(async (command: string) => {
    if (command === "send_chat_message") {
      return {
        blocks: [{ type: "text", content: "## 案\n本文" }],
        stopReason: "end_turn",
      };
    }
    if (command === "ai_audit_append_batch") {
      return { insertedCount: 1, tailSequence: 1, tailHash: "hash" };
    }
    return undefined;
  });
  vi.spyOn(toast, "error").mockImplementation(() => "");
  useWorkspaceStore.setState({
    activeWorkspacePath: "/workspace",
    workspaceSwitchInProgress: false,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  publishCurrentProjectId(null);
});

describe("generateAiBranchCards と利用方針", () => {
  it.each([
    ["方針が壊れた作品", "{broken"],
    ["未読込の作品", undefined],
  ])("%s では送らない", async (_name, raw) => {
    setProjectPolicy(raw);
    await expect(generateAiBranchCards("テスト", 1)).rejects.toThrow();
    expect(sends()).toBe(0);
  });

  it("方針が未設定の作品は今どおり送る", async () => {
    setProjectPolicy(null);
    await expect(generateAiBranchCards("テスト", 1)).resolves.toHaveLength(1);
    expect(sends()).toBe(1);
  });
});
