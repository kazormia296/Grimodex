import { beforeEach, describe, expect, it, vi } from "vitest";
import { AiVisibilityUnconfirmedError } from "@/features/codex/context/codexExclusionCheck";
import { useCodexStore } from "@/features/codex/codexStore";
import { beginEntryExclusion } from "@/features/codex/entryExclusion";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { beginNoteExclusion } from "@/features/tree/noteAiVisibility";
import { useTreeStore } from "@/features/tree/treeStore";
import {
  beginVisibilityGate,
  createSendVisibilityGuard,
} from "./sendVisibilityGuard";

const entry = (id: string, contextMode: string) =>
  ({ id, contextMode }) as never;

beforeEach(() => {
  useCodexStore.setState({
    entries: [entry("e1", "mentioned")],
    completionTargets: [],
    completionTargetsProjectId: null,
  } as never);
  useTreeStore.setState({ nodes: [], activeSceneId: "s1" } as never);
  usePhaseStore.setState({
    phasesByEntry: {},
    detailOverrides: {},
    sceneTimeIndex: {
      readingOrder: new Map(),
      explicitStoryOrder: new Map(),
      inheritedStoryOrder: new Map(),
      liveSceneCount: 0,
      scheduledSceneCount: 0,
      revision: 0,
    },
  } as never);
});

describe("createSendVisibilityGuard（実際の store を読む）", () => {
  it("1 回目の送信の後に何も変わらなければ通す", () => {
    const guard = createSendVisibilityGuard();
    guard.begin();
    expect(guard.unchanged()).toBe(true);
    guard.begin();
    expect(guard.unchanged()).toBe(true);
  });

  it("begin の前の確認は閉じる側（false）", () => {
    expect(createSendVisibilityGuard().unchanged()).toBe(false);
  });

  it("項目の AI 除外が変わったら止める", () => {
    const guard = createSendVisibilityGuard();
    guard.begin();
    useCodexStore.setState({ entries: [entry("e1", "hidden")] } as never);
    expect(guard.unchanged()).toBe(false);
  });

  it("Phase の除外の指定が付いたら止める", () => {
    const guard = createSendVisibilityGuard();
    guard.begin();
    usePhaseStore.setState({
      phasesByEntry: {
        e1: [{ id: "p1", contextModeOverride: "hidden", anchorNodeId: null }],
      },
    } as never);
    expect(guard.unchanged()).toBe(false);
  });

  it("Phase を読み込んだだけ（除外の指定が無い）では、止めない", () => {
    const guard = createSendVisibilityGuard();
    guard.begin();
    usePhaseStore.setState({
      phasesByEntry: {
        e1: [],
        e2: [
          {
            id: "p2",
            label: "ラベル",
            contextModeOverride: null,
            anchorNodeId: null,
          },
        ],
      },
    } as never);
    expect(guard.unchanged()).toBe(true);
  });

  it("除外の指定のある Phase の名前だけが変わっても、止めない", () => {
    usePhaseStore.setState({
      phasesByEntry: {
        e1: [
          {
            id: "p1",
            label: "古い",
            contextModeOverride: "hidden",
            anchorNodeId: null,
          },
        ],
      },
    } as never);
    const guard = createSendVisibilityGuard();
    guard.begin();
    usePhaseStore.setState({
      phasesByEntry: {
        e1: [
          {
            id: "p1",
            label: "新しい",
            contextModeOverride: "hidden",
            anchorNodeId: null,
          },
        ],
      },
    } as never);
    expect(guard.unchanged()).toBe(true);
  });

  it("現在の場面が変わったら止める", () => {
    const guard = createSendVisibilityGuard();
    guard.begin();
    useTreeStore.setState({ activeSceneId: "s2" } as never);
    expect(guard.unchanged()).toBe(false);
  });

  it("保存中の除外（保留）が始まり、終わっても止める", () => {
    const guard = createSendVisibilityGuard();
    guard.begin();
    const end = beginEntryExclusion("e1");
    expect(guard.unchanged()).toBe(false);
    end();
    expect(guard.unchanged()).toBe(false);
  });

  it("ノートの除外の保留も止める", () => {
    const guard = createSendVisibilityGuard();
    guard.begin();
    const end = beginNoteExclusion("n1");
    expect(guard.unchanged()).toBe(false);
    end();
  });

  it("回が違えば控えは別々", () => {
    const a = createSendVisibilityGuard();
    a.begin();
    useCodexStore.setState({ entries: [entry("e1", "hidden")] } as never);
    const b = createSendVisibilityGuard();
    b.begin();
    expect(b.unchanged()).toBe(true);
    expect(a.unchanged()).toBe(false);
  });
  it("送信の途中で項目を作っても、止めない", () => {
    const guard = createSendVisibilityGuard();
    guard.begin();
    useCodexStore.setState({
      entries: [entry("e1", "mentioned"), entry("e2", "mentioned")],
    } as never);
    expect(guard.unchanged()).toBe(true);
  });

  it("送信の途中で場面を足しても、止めない", () => {
    const guard = createSendVisibilityGuard();
    guard.begin();
    useTreeStore.setState({
      nodes: [{ id: "s2", nodeType: "scene", contextMode: null }],
    } as never);
    expect(guard.unchanged()).toBe(true);
  });

  it("控えた項目が無くなったら止める", () => {
    const guard = createSendVisibilityGuard();
    guard.begin();
    useCodexStore.setState({ entries: [] } as never);
    expect(guard.unchanged()).toBe(false);
  });

  it("最初の送信が出た後の begin は控えを作り直さない（途中の変化は止める）", () => {
    const guard = createSendVisibilityGuard();
    guard.begin();
    guard.freeze();
    useCodexStore.setState({ entries: [entry("e1", "hidden")] } as never);
    guard.begin();
    expect(guard.unchanged()).toBe(false);
  });

  it("最初の送信が出る前に組み直されたら、組み直した後の見せ方で続けられる", () => {
    const guard = createSendVisibilityGuard();
    guard.begin();
    useCodexStore.setState({ entries: [entry("e1", "hidden")] } as never);
    guard.begin();
    expect(guard.unchanged()).toBe(true);
  });

  it("最初の送信が出た後に先の送信の項目が除外されたら、次の送信は止まり、送らない", () => {
    const guard = createSendVisibilityGuard();
    expect(beginVisibilityGate(guard, () => true).allow()).toBe(true);
    useCodexStore.setState({ entries: [entry("e1", "hidden")] } as never);
    const dispatch = vi.fn(() => true);
    const next = beginVisibilityGate(guard, dispatch);
    expect(next.allow()).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(() => next.mapError(new Error("send-authority-lost"))).toThrow(
      AiVisibilityUnconfirmedError,
    );
  });

  it("監査待ちで除外が増えて組み直した送信は、組み直した後の見せ方で出る（ゲート越し）", () => {
    const guard = createSendVisibilityGuard();
    beginVisibilityGate(guard, () => true);
    useCodexStore.setState({ entries: [entry("e1", "hidden")] } as never);
    const dispatch = vi.fn(() => true);
    const rebuilt = beginVisibilityGate(guard, dispatch);
    expect(rebuilt.allow()).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it("場面の並べ直しで番号だけ変わり、控えた場面の前後が同じなら、止めない", () => {
    const sceneTimeIndex = (order: string[], revision: number) =>
      ({
        readingOrder: new Map(order.map((id, index) => [id, index + 1])),
        explicitStoryOrder: new Map(),
        inheritedStoryOrder: new Map(),
        liveSceneCount: order.length,
        scheduledSceneCount: 0,
        revision,
      }) as never;
    usePhaseStore.setState({ sceneTimeIndex: sceneTimeIndex(["a", "b"], 1) });
    const guard = createSendVisibilityGuard();
    guard.begin();
    usePhaseStore.setState({
      sceneTimeIndex: sceneTimeIndex(["a", "x", "b"], 2),
    });
    expect(guard.unchanged()).toBe(true);
  });

  it("控えた場面どうしの読む順が入れ替わったら、止める", () => {
    const sceneTimeIndex = (order: string[]) =>
      ({
        readingOrder: new Map(order.map((id, index) => [id, index + 1])),
        explicitStoryOrder: new Map(),
        inheritedStoryOrder: new Map(),
        liveSceneCount: order.length,
        scheduledSceneCount: 0,
        revision: 1,
      }) as never;
    usePhaseStore.setState({ sceneTimeIndex: sceneTimeIndex(["a", "b"]) });
    const guard = createSendVisibilityGuard();
    guard.begin();
    usePhaseStore.setState({ sceneTimeIndex: sceneTimeIndex(["b", "a"]) });
    expect(guard.unchanged()).toBe(false);
  });

  it("絞り込みの一覧から項目が外れても、作品全体の行で比べて止めない", () => {
    useCodexStore.setState({
      entries: [entry("e1", "mentioned")],
      completionTargets: [{ id: "e1", contextMode: "mentioned" }],
      completionTargetsProjectId: "project",
    } as never);
    const guard = createSendVisibilityGuard();
    guard.begin();
    useCodexStore.setState({ entries: [] } as never);
    expect(guard.unchanged()).toBe(true);
    useCodexStore.setState({
      completionTargets: [{ id: "e1", contextMode: "hidden" }],
    } as never);
    expect(guard.unchanged()).toBe(false);
  });
  it("絞り込みの一覧から外れた項目が、作品全体の行で別の値になったら止める", () => {
    useCodexStore.setState({
      entries: [entry("e1", "mentioned")],
      completionTargets: [],
      completionTargetsProjectId: "project",
    } as never);
    const guard = createSendVisibilityGuard();
    guard.begin();
    useCodexStore.setState({
      entries: [],
      completionTargets: [{ id: "e1", contextMode: "hidden" }],
    } as never);
    expect(guard.unchanged()).toBe(false);
  });
  it("Phase の作品の世代・解決の方法・指定の起点が変わったら止める", () => {
    const withAnchor = (anchorNodeId: string) =>
      usePhaseStore.setState({
        phasesByEntry: {
          e1: [
            {
              id: "p1",
              label: "名",
              contextModeOverride: "hidden",
              anchorNodeId,
            },
          ],
        },
      } as never);
    withAnchor("a1");
    const epochGuard = createSendVisibilityGuard();
    epochGuard.begin();
    usePhaseStore.setState({
      projectEpoch: usePhaseStore.getState().projectEpoch + 1,
    } as never);
    expect(epochGuard.unchanged()).toBe(false);

    const modeGuard = createSendVisibilityGuard();
    modeGuard.begin();
    usePhaseStore.setState({
      resolutionMode:
        usePhaseStore.getState().resolutionMode === "auto" ? "reading" : "auto",
    } as never);
    expect(modeGuard.unchanged()).toBe(false);

    withAnchor("a1");
    const anchorGuard = createSendVisibilityGuard();
    anchorGuard.begin();
    withAnchor("a2");
    expect(anchorGuard.unchanged()).toBe(false);
  });
  it("ノートや場面の種類・除外が変わったら止める", () => {
    useTreeStore.setState({
      nodes: [{ id: "n1", nodeType: "note", contextMode: null }],
    } as never);
    const guard = createSendVisibilityGuard();
    guard.begin();
    useTreeStore.setState({
      nodes: [{ id: "n1", nodeType: "note", contextMode: "hidden" }],
    } as never);
    expect(guard.unchanged()).toBe(false);
  });

  it("控えた場面の作中の順（明示・継承）が変わったら止める", () => {
    const base = {
      readingOrder: new Map([["a", 1]]),
      explicitStoryOrder: new Map([["a", "1"]]),
      inheritedStoryOrder: new Map(),
      liveSceneCount: 1,
      scheduledSceneCount: 0,
      revision: 1,
    };
    usePhaseStore.setState({ sceneTimeIndex: base as never });
    const guard = createSendVisibilityGuard();
    guard.begin();
    usePhaseStore.setState({
      sceneTimeIndex: { ...base, explicitStoryOrder: new Map([["a", "9"]]) },
    } as never);
    expect(guard.unchanged()).toBe(false);
  });

  it("自動の時間軸がそろう・そろわないの切り替えで止める", () => {
    const index = (scheduled: number) => ({
      readingOrder: new Map([
        ["a", 1],
        ["b", 2],
      ]),
      explicitStoryOrder: new Map(),
      inheritedStoryOrder: new Map(),
      liveSceneCount: 2,
      scheduledSceneCount: scheduled,
      revision: 1,
    });
    usePhaseStore.setState({
      resolutionMode: "auto",
      sceneTimeIndex: index(2) as never,
    } as never);
    const guard = createSendVisibilityGuard();
    guard.begin();
    usePhaseStore.setState({ sceneTimeIndex: index(1) as never });
    expect(guard.unchanged()).toBe(false);
  });
  it("控えた場面の継承の順が変わったら止める", () => {
    const base = {
      readingOrder: new Map([["a", 1]]),
      explicitStoryOrder: new Map(),
      inheritedStoryOrder: new Map([["a", "2"]]),
      liveSceneCount: 1,
      scheduledSceneCount: 0,
      revision: 1,
    };
    usePhaseStore.setState({ sceneTimeIndex: base as never });
    const guard = createSendVisibilityGuard();
    guard.begin();
    usePhaseStore.setState({
      sceneTimeIndex: { ...base, inheritedStoryOrder: new Map([["a", "9"]]) },
    } as never);
    expect(guard.unchanged()).toBe(false);
  });
});
