// @vitest-environment happy-dom
import { act, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import * as codexApi from "@/features/codex/api";
import * as phaseApi from "@/features/codex/phaseApi";
import { usePhaseStore } from "@/features/codex/phaseStore";
import { useChatStore } from "../chatStore";
import { ChatPillSummary } from "./ChatPillSummary";

it("送信時点でだけ解決し、読取中・別作品・失敗・不明な隠し段階では概要を返さない", async () => {
  const savedChat = useChatStore.getState();
  const savedPhase = usePhaseStore.getState();
  const row: codexApi.CodexContextEntry = {
    id: "one",
    projectId: "project",
    type: "character",
    name: "対象",
    summary: "基点の概要",
    content: "",
    parentId: null,
    aliases: null,
    excludedAliases: null,
    tagsCache: null,
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: null,
    version: 1,
    createdAt: "",
    updatedAt: "",
  };
  const phase: phaseApi.CodexEntryPhase = {
    id: "phase",
    entryId: row.id,
    anchorNodeId: "later",
    label: "段階",
    summaryOverride: "後の概要",
    contentOverride: null,
    contextModeOverride: null,
    version: 1,
    createdAt: "",
    updatedAt: "",
  };
  const bodies = vi
    .spyOn(codexApi, "listCodexEntriesForContextByIds")
    .mockResolvedValue([row]);
  const phases = vi
    .spyOn(phaseApi, "listPhasesByEntryIds")
    .mockResolvedValue([phase]);
  usePhaseStore.setState({
    sceneTimeIndex: {
      ...savedPhase.sceneTimeIndex,
      readingOrder: new Map([
        ["now", 0],
        ["later", 1],
      ]),
      liveSceneCount: 2,
    },
    resolutionMode: "reading",
    projectResolutionModeMissing: false,
  });
  useChatStore.setState({
    activeProjectId: row.projectId,
    activeSceneId: "now",
    chatScope: "codex",
    scopeAnchorId: "focus",
    threadFocusOverride: null,
  });
  const view = render(
    <ChatPillSummary id={row.id} projectId={row.projectId} pinned={false} />,
  );
  const invalidate = () =>
    act(() => usePhaseStore.setState({ phasesByEntry: { [row.id]: [] } }));
  try {
    expect(await screen.findByText("後の概要")).toBeVisible();
    act(() => usePhaseStore.setState({ phasesByEntry: { other: [phase] } }));
    expect(bodies).toHaveBeenCalledExactlyOnceWith(row.projectId, [row.id]);
    act(() =>
      useChatStore.setState({
        threadFocusOverride: { threadId: "thread", title: "筋" },
      }),
    );
    expect(await screen.findByText("基点の概要")).toBeVisible();
    act(() =>
      useChatStore.setState({
        chatScope: "scene",
        threadFocusOverride: null,
        activeSceneId: "later",
      }),
    );
    expect(await screen.findByText("後の概要")).toBeVisible();
    act(() =>
      useChatStore.setState({ chatScope: "project", activeSceneId: "" }),
    );
    expect(await screen.findByText("基点の概要")).toBeVisible();

    let finish!: (phases: phaseApi.CodexEntryPhase[]) => void;
    phases.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    invalidate();
    expect(view.container).toBeEmptyDOMElement();
    await waitFor(() => expect(phases).toHaveBeenCalledTimes(5));
    act(() => useChatStore.setState({ activeProjectId: "other" }));
    await act(async () => finish([]));
    expect(view.container).toBeEmptyDOMElement();

    bodies.mockResolvedValueOnce([{ ...row, projectId: "foreign" }]);
    await act(async () =>
      useChatStore.setState({ activeProjectId: row.projectId }),
    );
    expect(phases).toHaveBeenCalledTimes(5);
    expect(view.container).toBeEmptyDOMElement();
    for (const failure of ["error", "orphan", "hidden", "suppress"] as const) {
      if (failure === "error")
        phases.mockRejectedValueOnce(new Error("読取失敗"));
      else if (failure === "orphan")
        phases.mockResolvedValueOnce([
          { ...phase, anchorNodeId: null, contextModeOverride: "unknown-mode" },
        ]);
      else bodies.mockResolvedValueOnce([{ ...row, contextMode: failure }]);
      await act(async () => {
        invalidate();
      });
      expect(view.container, failure).toBeEmptyDOMElement();
    }
  } finally {
    view.unmount();
    phases.mockRestore();
    bodies.mockRestore();
    useChatStore.setState(savedChat);
    usePhaseStore.setState(savedPhase);
  }
});
