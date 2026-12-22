import { expect, it, vi } from "vitest";
import { invoke } from "@/lib/tauri";
import {
  revertProseStageWithSceneBody,
  type SaveSceneBodyBundlePayload,
} from "./sceneBodyBundleApi";

vi.mock("@/lib/tauri", () => ({ invoke: vi.fn() }));

it("sends the undo body and normalizes the returned foreshadow rows", async () => {
  const body = {
    sceneId: "s1",
    projectId: "p1",
    requestId: "revert-request",
    sessionId: "scene-session",
    eventUid: "revert-event",
    origin: "human",
    baseVersion: 1,
    updatedAt: "2026-07-28T00:00:00.000Z",
    includeSidecars: true,
    contentJson: '{"type":"doc"}',
    charCount: 0,
    docContentSize: 0,
    unplacedBeatsDoc: "[]",
    placedBeatPreview: null,
    unplacedBeatPreview: null,
    authorshipSpans: [],
    foreshadowSetups: [],
    foreshadowPayoffs: [],
    foreshadowBaseVersions: {},
    annotationAnchors: [],
    beatMentions: [],
    beatPovOverrides: [],
  } satisfies SaveSceneBodyBundlePayload;
  const result = {
    contentVersion: 2,
    contentUpdatedAt: body.updatedAt,
    placedBeatPreview: null,
    unplacedBeatPreview: null,
    dbTransactionCount: 1,
    foreshadowRows: [{ id: "f1", project_id: "p1" }],
  };
  vi.mocked(invoke).mockResolvedValueOnce(result);

  await expect(revertProseStageWithSceneBody("stage-1", body)).resolves.toEqual(
    {
      ...result,
      foreshadowRows: [expect.objectContaining({ id: "f1", projectId: "p1" })],
    },
  );
  expect(invoke).toHaveBeenCalledExactlyOnceWith("agent_revert_prose_stage", {
    payload: { stagingId: "stage-1", body },
  });
});
