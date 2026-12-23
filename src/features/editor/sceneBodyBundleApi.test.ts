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

import { saveSceneBodyBundle } from "./sceneBodyBundleApi";
import { SCENE_BODY_NOT_DISPATCHED } from "./sceneBodyDispatch";

const body = Object.freeze({
  sceneId: "scene",
  origin: "human",
  baseVersion: 1,
} as SaveSceneBodyBundlePayload & { origin: "human"; baseVersion: number });
const commands = [
  ["保存", "save_scene_body_bundle", body],
  ["取り消し", "agent_revert_prose_stage", { stagingId: "stage", body }],
] as const;
const canDispatch = () => true;
function dispatch(name: string) {
  return name === "保存"
    ? saveSceneBodyBundle(body, canDispatch)
    : revertProseStageWithSceneBody("stage", body, canDispatch);
}

it.each(commands)(
  "判定を渡すと invoke の第三引数に載せ、payload には載せない（%s）",
  async (name, command, payload) => {
    vi.mocked(invoke).mockClear().mockResolvedValueOnce({ foreshadowRows: [] });
    await dispatch(name);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(
      command,
      { payload },
      { allow: canDispatch, cancelledValue: SCENE_BODY_NOT_DISPATCHED },
    );
  },
);

it.each(commands)("未発行の値は正規化せずそのまま返す（%s）", async (name) => {
  vi.mocked(invoke).mockResolvedValueOnce(SCENE_BODY_NOT_DISPATCHED);
  await expect(dispatch(name)).resolves.toBe(SCENE_BODY_NOT_DISPATCHED);
});

it.each(commands)(
  "判定がなければ引数は二つのまま（%s）",
  async (name, command, payload) => {
    vi.mocked(invoke).mockClear().mockResolvedValueOnce({ foreshadowRows: [] });
    if (name === "保存") await saveSceneBodyBundle(body);
    else await revertProseStageWithSceneBody("stage", body);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(command, { payload });
  },
);
