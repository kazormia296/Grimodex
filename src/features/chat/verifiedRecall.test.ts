import { afterEach, expect, it, vi } from "vitest";
import * as search from "@/features/semantic-search/api";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
import { verifiedRecall } from "./verifiedRecall";

const key = { messageId: "m", sessionId: "s", contentHash: "a".repeat(64) };
const message = { ...key, label: "話者", role: "user", text: "発言", score: 1 };
const match = { sceneIds: [], messageIds: ["m"], repairSceneIds: [] };

afterEach(() => {
  setCurrentWorkspaceIdentity(null);
  vi.restoreAllMocks();
});

it("作業場が未設定でも照合を要求し、確認できた候補だけを使う", async () => {
  setCurrentWorkspaceIdentity(null);
  const verify = vi
    .spyOn(search, "verifySemanticRecall")
    .mockResolvedValue(match);
  const recall = () => verifiedRecall("p", undefined, [], [message]);
  expect((await recall()).chatRecall).toEqual([
    { label: "話者", text: "発言" },
  ]);
  expect(verify).toHaveBeenCalledExactlyOnceWith("p", [], [key]);
  verify.mockRejectedValueOnce(new Error("unavailable"));
  expect(await recall()).toEqual({});
});

it("識別子を持たない候補を後から開いた作業場に付け替えない", async () => {
  setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
  const verify = vi
    .spyOn(search, "verifySemanticRecall")
    .mockResolvedValue(match);
  expect(await verifiedRecall("p", null, [], [message])).toEqual({});
  expect(verify).not.toHaveBeenCalled();
});

it("照合中に同じ作業場を開き直したら結果を捨てる", async () => {
  setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 1 });
  vi.spyOn(search, "verifySemanticRecall").mockImplementation(async () => {
    setCurrentWorkspaceIdentity({ path: "/workspace", openRevision: 2 });
    return match;
  });
  const workspace = { workspaceKey: "/workspace", workspaceOpenRevision: 1 };
  expect(await verifiedRecall("p", workspace, [], [message])).toEqual({});
});
