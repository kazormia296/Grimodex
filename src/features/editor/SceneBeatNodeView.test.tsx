// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEditor, EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useEffect } from "react";
import type { Editor } from "@tiptap/core";
import { useCodexStore } from "@/features/codex/codexStore";
import { useTreeStore } from "@/features/tree/treeStore";
import type { CodexEntry } from "@/features/codex/api";
import { SceneBeatNode } from "./SceneBeatNode";
import { GeneratedProseBlockNode } from "./GeneratedProseBlockNode";
import { SceneBeatEditorContextProvider } from "./beat/SceneBeatEditorContext";
import { useUnplacedBeatsStore } from "./beat/unplacedBeatsStore";
import type { DocumentKey } from "./document/documentKey";
import { useAiGate } from "@/features/ai-policy/useAiGate";
import { AuthorshipMark } from "@/features/attribution/AuthorshipMark";
import { createCodexMentionNodeExtension } from "@/features/codex/CodexMentionExtension";
import { useWorkspaceStore } from "@/features/workspace/store";
import { seedWritableProject } from "@/test-utils/writableProject";
import {
  findBeatById,
  findGeneratedBlockForBeat,
} from "./beat/insertBeatStream";
import { toast } from "sonner";
import { sendInlineAiStream } from "./inlineAi/inlineAiStreamLoader";

vi.mock("./inlineAi/inlineAiStreamLoader", () => ({
  sendInlineAiStream: vi.fn<typeof sendInlineAiStream>(
    async (_, __, callbacks) => {
      callbacks.onDispatch?.();
      return () => {};
    },
  ),
}));
const getNode = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ nodeType: "scene" }),
);
vi.mock("@/features/tree/api", () => ({ getNode }));
vi.mock("@/features/project/api");
vi.mock("@/features/ai-usage/recordAiUsage");
vi.mock("@/features/attribution/generationLogApi");

vi.mock("@/features/ai-policy/useAiGate", () => ({
  useAiGate: vi.fn(() => ({
    presentation: "enabled",
    tooltip: null,
    capability: { state: "enabled" },
  })),
}));

function makeCodex(partial: Partial<CodexEntry>): CodexEntry {
  return {
    id: partial.id ?? "x",
    projectId: "p1",
    parentId: null,
    type: "character",
    name: partial.name ?? "Untitled",
    aliases: [],
    excludedAliases: [],
    summary: null,
    content: { type: "doc", content: [] },
    icon: null,
    tagsCache: null,
    contextMode: "mentioned",
    childrenBudget: "compact",
    sourceChatMessageId: null,
    notes: null,
    phaseResolutionMode: "reading",
    aiInstructions: null,
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    ...partial,
  } as CodexEntry;
}

function HostEditor({
  attrs,
  expose,
  sceneId,
  documentKey,
}: {
  attrs: Record<string, unknown>;
  expose?: (editor: Editor) => void;
  sceneId?: string;
  documentKey?: DocumentKey | null;
}) {
  const editor = useEditor({
    extensions: [
      StarterKit,
      SceneBeatNode,
      GeneratedProseBlockNode,
      AuthorshipMark,
      createCodexMentionNodeExtension(),
    ],
    content: "<p></p>",
  });

  useEffect(() => {
    if (!editor) return;
    editor
      .chain()
      .focus()
      .insertContent({
        type: "sceneBeat",
        attrs: {
          id: "b1",
          collapsed: false,
          beatType: "free",
          pov: null,
          ...attrs,
        },
        content: [{ type: "text", text: "ビート本文" }],
      })
      .run();
    expose?.(editor);
  }, [editor, attrs, expose]);

  const content = <EditorContent editor={editor} data-testid="editor" />;
  if (!sceneId) return content;
  return (
    <SceneBeatEditorContextProvider value={{ sceneId, documentKey }}>
      {content}
    </SceneBeatEditorContextProvider>
  );
}

describe("SceneBeatNodeView", () => {
  beforeEach(() => {
    useCodexStore.setState({ entries: [] });
    // 既定は enabled。hide テストが mockReturnValue で上書きするので毎回戻す。
    vi.mocked(useAiGate).mockReturnValue({
      presentation: "enabled",
      tooltip: null,
      capability: { state: "enabled" },
    });
  });

  it("renders the header with label and beat type chip", async () => {
    render(<HostEditor attrs={{ beatType: "dialogue" }} />);
    await waitFor(() => {
      expect(screen.getByText("Beat")).toBeTruthy();
    });
    const chip = screen.getByTestId("beat-type-chip");
    expect(chip.getAttribute("data-beat-type")).toBe("dialogue");
  });

  it("beat type chip opens dropdown and selecting a type calls updateAttributes", async () => {
    let editorRef: Editor | null = null;
    render(
      <HostEditor
        attrs={{ beatType: "free" }}
        expose={(e) => (editorRef = e)}
      />,
    );
    await waitFor(() => screen.getByText("Beat"));

    const chip = screen.getByTestId("beat-type-chip");
    await act(async () => {
      await userEvent.click(chip);
    });

    // dropdown items should appear
    const dialogueOption = await screen.findByTestId(
      "beat-type-option-dialogue",
    );
    await act(async () => {
      await userEvent.click(dialogueOption);
    });

    await waitFor(() => {
      let beatType: string | null = null;
      editorRef!.state.doc.descendants((node) => {
        if (node.type.name === "sceneBeat")
          beatType = node.attrs.beatType as string;
      });
      expect(beatType).toBe("dialogue");
    });
  });

  it("shows POV chip only when pov attr is set", async () => {
    const { unmount } = render(<HostEditor attrs={{ pov: null }} />);
    await waitFor(() => screen.getByText("Beat"));
    expect(screen.queryByTestId("beat-pov-chip")).toBeNull();
    unmount();

    render(<HostEditor attrs={{ pov: "char-9" }} />);
    await waitFor(() => screen.getByText("Beat"));
    const povChip = screen.getByTestId("beat-pov-chip");
    // No matching codex entry → falls back to id.
    expect(povChip.textContent).toContain("char-9");
  });

  it("resolves POV id to the codex character name when present", async () => {
    useCodexStore.setState({
      entries: [makeCodex({ id: "char-9", name: "朱音" })],
    });
    render(<HostEditor attrs={{ pov: "char-9" }} />);
    await waitFor(() => screen.getByText("Beat"));
    const povChip = screen.getByTestId("beat-pov-chip");
    expect(povChip.textContent).toContain("朱音");
    expect(povChip.textContent).not.toContain("char-9");
  });

  it("Generate button is disabled when no SceneBeatEditorContext provider wraps the editor", async () => {
    render(<HostEditor attrs={{}} />);
    await waitFor(() => screen.getByText("Beat"));
    const btn = screen.getByTestId("beat-generate-btn") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
  });

  it("Generate button is enabled when sceneId context is provided", async () => {
    render(<HostEditor attrs={{}} sceneId="scene-1" />);
    await waitFor(() => screen.getByText("Beat"));
    const btn = screen.getByTestId("beat-generate-btn") as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
  });

  it.each(["取消し", "承認", "編集済み", "除外", "再試行"])(
    "生成文の置換直前に手直しを確認する: %s",
    async (mode) => {
      seedWritableProject();
      useTreeStore.setState({ projectId: "p1" });
      useWorkspaceStore.setState({
        activeWorkspacePath: "/workspace/test.gdx",
      });
      const send = vi.mocked(sendInlineAiStream).mockClear();
      const confirm = vi.fn(() => mode !== "取消し");
      vi.stubGlobal("confirm", confirm);
      const info = vi.spyOn(toast, "info");
      try {
        let editor!: Editor;
        render(
          <HostEditor
            attrs={{}}
            sceneId="scene-1"
            expose={(e) => (editor = e)}
          />,
        );
        await userEvent.click(await screen.findByTestId("beat-generate-btn"));
        await screen.findByTestId("beat-generating-spinner");
        const stream = send.mock.calls[0][2];
        act(() => {
          stream.onTextDelta("雨。");
          stream.onDone({
            stopReason: "end_turn",
            inputTokens: 1,
            outputTokens: 1,
          });
        });
        await screen.findByTestId("beat-action-retry");
        send.mockClear();
        const edit = () =>
          act(() => {
            const pos = findGeneratedBlockForBeat(editor, "b1")!.blockPos;
            editor.commands.insertContentAt(pos + 2, "手直し");
            expect(editor.state.doc.nodeAt(pos)?.attrs.modified).toBe(true);
          });
        const regenerate = async () => {
          await userEvent.click(screen.getByTestId("beat-menu-btn"));
          await userEvent.click(
            await screen.findByTestId("beat-menu-regenerate"),
          );
        };
        const edited = mode === "編集済み" || mode === "除外";
        if (edited) edit();
        let release!: (node: object) => void;
        getNode.mockClear().mockReturnValueOnce(
          new Promise((resolve) => {
            release = resolve;
          }),
        );
        if (mode === "再試行")
          await userEvent.click(screen.getByTestId("beat-action-retry"));
        else await regenerate();
        await waitFor(() => expect(getNode).toHaveBeenCalledOnce());
        expect(confirm).not.toHaveBeenCalled();
        if (!edited) edit();
        await act(async () => {
          release(
            mode === "除外"
              ? { nodeType: "note", contextMode: "hidden" }
              : { nodeType: "scene" },
          );
        });
        if (mode === "除外" || mode === "取消し") {
          expect(editor.getText()).toContain("手直し");
          expect(send).not.toHaveBeenCalled();
          if (mode === "除外") {
            expect(confirm).not.toHaveBeenCalled();
            expect(info).toHaveBeenCalledWith(expect.any(String), {
              id: "inlineAi.noteHidden",
            });
            return;
          }
          expect(confirm).toHaveBeenCalledOnce();
          confirm.mockClear().mockReturnValue(true);
          await regenerate();
        }
        await waitFor(() => expect(send).toHaveBeenCalledOnce());
        expect(confirm).toHaveBeenCalledOnce();
        expect(editor.getText()).not.toContain("手直し");
      } finally {
        vi.unstubAllGlobals();
        info.mockRestore();
      }
    },
  );

  it.each([
    ["再生成", "表示名なしの mention"],
    ["再試行", "表示名なしの mention"],
    ["再生成", "空欄"],
  ])(
    "%s：指示が%sなら出典付きの本文を残し、送信しない",
    async (action, input) => {
      seedWritableProject();
      useTreeStore.setState({ projectId: "p1" });
      useWorkspaceStore.setState({
        activeWorkspacePath: "/workspace/test.gdx",
      });
      const send = vi.mocked(sendInlineAiStream).mockClear();
      let editor!: Editor;
      render(
        <HostEditor
          attrs={{}}
          sceneId="scene-1"
          expose={(e) => (editor = e)}
        />,
      );
      await userEvent.click(await screen.findByTestId("beat-generate-btn"));
      await screen.findByTestId("beat-generating-spinner");
      const stream = send.mock.calls[0][2];
      act(() => {
        stream.onTextDelta("雨。");
        stream.onDone({
          stopReason: "end_turn",
          inputTokens: 1,
          outputTokens: 1,
        });
      });
      await screen.findByTestId("beat-action-retry");

      const { beatPos, beatSize } = findBeatById(editor, "b1")!;
      const range = { from: beatPos + 1, to: beatPos + beatSize - 1 };
      act(() => {
        if (input === "空欄") editor.commands.deleteRange(range);
        else {
          editor.commands.insertContentAt(range, {
            type: "mention",
            attrs: { id: "c1" },
          });
        }
      });
      const before = editor.getJSON();
      const beat = before.content?.find((n) => n.type === "sceneBeat");
      expect(beat?.content ?? []).toMatchObject(
        input === "空欄"
          ? []
          : [{ type: "mention", attrs: { id: "c1", label: null } }],
      );
      const block = before.content?.find(
        (n) => n.type === "generatedProseBlock",
      );
      expect(block?.content?.[0]).toMatchObject({
        type: "paragraph",
        content: [
          {
            text: "雨。",
            marks: [{ type: "authorship", attrs: { source: "ai" } }],
          },
        ],
      });
      send.mockClear();
      if (action === "再生成") {
        await userEvent.click(screen.getByTestId("beat-menu-btn"));
        await userEvent.click(
          await screen.findByTestId("beat-menu-regenerate"),
        );
      } else {
        await userEvent.click(screen.getByTestId("beat-action-retry"));
      }
      expect(await screen.findByTestId("beat-error")).toHaveTextContent(
        "Beat has no instructions",
      );
      expect(send).not.toHaveBeenCalled();
      expect(editor.getJSON()).toEqual(before);
    },
  );

  it("hides the generate button when bodyWrite policy disables it (presentation=hidden)", async () => {
    vi.mocked(useAiGate).mockReturnValue({
      presentation: "hidden",
      tooltip: null,
      capability: { state: "disabled", reason: "policy" },
    });
    render(<HostEditor attrs={{}} sceneId="scene-1" />);
    await waitFor(() => screen.getByText("Beat"));
    // ボタンは描画されない（モード扱い）が、ノード本体（ラベル等）は残る。
    expect(screen.queryByTestId("beat-generate-btn")).toBeNull();
  });

  it("keeps the generate button visible-but-disabled for no-provider", async () => {
    vi.mocked(useAiGate).mockReturnValue({
      presentation: "disabled",
      tooltip: "AIが未設定です",
      capability: { state: "disabled", reason: "no-provider" },
    });
    render(<HostEditor attrs={{}} sceneId="scene-1" />);
    await waitFor(() => screen.getByText("Beat"));
    const btn = screen.getByTestId("beat-generate-btn") as HTMLButtonElement;
    expect(btn).toBeTruthy();
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe("AIが未設定です");
  });

  it("toggling the chevron updates collapsed attr", async () => {
    let editorRef: Editor | null = null;
    render(<HostEditor attrs={{}} expose={(e) => (editorRef = e)} />);
    await waitFor(() => screen.getByText("Beat"));

    const collapseBtn = screen.getByTestId("beat-collapse-toggle");
    expect(collapseBtn.getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      await userEvent.click(collapseBtn);
    });

    await waitFor(() =>
      expect(
        screen
          .getByTestId("beat-collapse-toggle")
          .getAttribute("aria-expanded"),
      ).toBe("false"),
    );

    let collapsed: boolean | null = null;
    editorRef!.state.doc.descendants((node) => {
      if (node.type.name === "sceneBeat") collapsed = !!node.attrs.collapsed;
    });
    expect(collapsed).toBe(true);
  });

  it("⋮ menu opens and Delete-beat-and-prose removes the beat", async () => {
    let editorRef: Editor | null = null;
    render(<HostEditor attrs={{}} expose={(e) => (editorRef = e)} />);
    await waitFor(() => screen.getByText("Beat"));

    await act(async () => {
      await userEvent.click(screen.getByTestId("beat-menu-btn"));
    });

    const deleteAllBtn = await screen.findByTestId(
      "beat-menu-delete-with-prose",
    );
    await act(async () => {
      await userEvent.click(deleteAllBtn);
    });

    let beatCount = 0;
    editorRef!.state.doc.descendants((node) => {
      if (node.type.name === "sceneBeat") beatCount += 1;
    });
    expect(beatCount).toBe(0);
  });

  it.each<[string, DocumentKey | null]>([
    ["設定資料", { kind: "codex", id: "doc-1", phaseId: null }],
    ["段階", { kind: "codex", id: "doc-1", phaseId: "phase-1" }],
    ["断片", { kind: "snippet", id: "doc-1" }],
    ["年表の出来事", { kind: "chronicle-event", id: "doc-1" }],
    ["読み込みの途中", null],
  ])(
    "%s の本文のビートは未配置に移せず、本文に残る",
    async (_name, documentKey) => {
      let editorRef: Editor | null = null;
      useUnplacedBeatsStore.getState().resetForProject();
      render(
        <HostEditor
          attrs={{}}
          expose={(e) => (editorRef = e)}
          sceneId="doc-1"
          documentKey={documentKey}
        />,
      );
      await waitFor(() => screen.getByText("Beat"));
      await userEvent.click(screen.getByTestId("beat-menu-btn"));
      const item = await screen.findByTestId("beat-menu-unplace");

      expect(item).toBeDisabled();
      await userEvent.click(item);

      expect(findBeatById(editorRef!, "b1")).not.toBeNull();
      expect(useUnplacedBeatsStore.getState().getBeats("doc-1")).toEqual([]);
    },
  );

  it.each(["database", "file"] as const)(
    "場面（%s）の本文のビートは未配置に移せる",
    async (storage) => {
      let editorRef: Editor | null = null;
      useUnplacedBeatsStore.getState().resetForProject();
      render(
        <HostEditor
          attrs={{}}
          expose={(e) => (editorRef = e)}
          sceneId="doc-1"
          documentKey={{ kind: "tree", id: "doc-1", storage }}
        />,
      );
      await waitFor(() => screen.getByText("Beat"));
      await userEvent.click(screen.getByTestId("beat-menu-btn"));
      await userEvent.click(await screen.findByTestId("beat-menu-unplace"));

      expect(findBeatById(editorRef!, "b1")).toBeNull();
      expect(useUnplacedBeatsStore.getState().getBeats("doc-1")).toEqual([
        expect.objectContaining({
          id: "b1",
          content: [{ type: "text", text: "ビート本文" }],
        }),
      ]);
    },
  );

  it("Convert-to-text replaces the beat with a paragraph", async () => {
    let editorRef: Editor | null = null;
    render(<HostEditor attrs={{}} expose={(e) => (editorRef = e)} />);
    await waitFor(() => screen.getByText("Beat"));

    await act(async () => {
      await userEvent.click(screen.getByTestId("beat-menu-btn"));
    });
    const convertBtn = await screen.findByTestId("beat-menu-convert-to-text");
    await act(async () => {
      await userEvent.click(convertBtn);
    });

    let beatCount = 0;
    editorRef!.state.doc.descendants((node) => {
      if (node.type.name === "sceneBeat") beatCount += 1;
    });
    expect(beatCount).toBe(0);
    expect(editorRef!.getText()).toContain("ビート本文");
  });

  describe("POV override UI (Slice 7)", () => {
    beforeEach(() => {
      useCodexStore.setState({
        entries: [
          makeCodex({ id: "char-1", name: "花子", type: "character" }),
          makeCodex({ id: "char-2", name: "太郎", type: "character" }),
          makeCodex({ id: "lore-1", name: "設定A", type: "lore" }),
        ],
      });
      // Reset treeStore nodes
      useTreeStore.setState((s) => ({
        ...s,
        nodes: [
          {
            id: "scene-1",
            projectId: "p1",
            parentId: null,
            nodeType: "scene",
            title: "Scene 1",
            sortOrder: "a",
            status: null,
            storyTimeOrder: null,
            storyTimeLabel: null,
            povCharacterId: null,
            locationId: null,
            synopsis: null,

            intent: null,
            charCount: 0,
            createdAt: "",
            updatedAt: "",
          },
        ],
      }));
    });

    it("POV ドロップダウンに character 型エントリのみ表示される", async () => {
      render(<HostEditor attrs={{ pov: null }} sceneId="scene-1" />);
      await waitFor(() => screen.getByText("Beat"));

      await act(async () => {
        await userEvent.click(screen.getByTestId("beat-pov-btn"));
      });

      await waitFor(() => {
        expect(screen.getByText("花子")).toBeTruthy();
        expect(screen.getByText("太郎")).toBeTruthy();
      });
      // lore type should not appear in POV list
      expect(screen.queryByText("設定A")).toBeNull();
    });

    it("キャラクターを選択すると attrs.pov が更新される", async () => {
      let editorRef: Editor | null = null;
      render(
        <HostEditor
          attrs={{ pov: null }}
          sceneId="scene-1"
          expose={(e) => (editorRef = e)}
        />,
      );
      await waitFor(() => screen.getByText("Beat"));

      await act(async () => {
        await userEvent.click(screen.getByTestId("beat-pov-btn"));
      });

      await waitFor(() => screen.getByText("花子"));
      await act(async () => {
        await userEvent.click(screen.getByText("花子"));
      });

      await waitFor(() => {
        let pov: string | null = null;
        editorRef!.state.doc.descendants((node) => {
          if (node.type.name === "sceneBeat") pov = node.attrs.pov as string;
        });
        expect(pov).toBe("char-1");
      });
    });

    it("「シーン継承」を選択すると attrs.pov が null に戻る", async () => {
      let editorRef: Editor | null = null;
      render(
        <HostEditor
          attrs={{ pov: "char-1" }}
          sceneId="scene-1"
          expose={(e) => (editorRef = e)}
        />,
      );
      await waitFor(() => screen.getByText("Beat"));

      await act(async () => {
        await userEvent.click(screen.getByTestId("beat-pov-btn"));
      });

      const clearBtn = await screen.findByTestId("beat-pov-clear");
      await act(async () => {
        await userEvent.click(clearBtn);
      });

      await waitFor(() => {
        let pov: string | null | undefined = undefined;
        editorRef!.state.doc.descendants((node) => {
          if (node.type.name === "sceneBeat") pov = node.attrs.pov as string;
        });
        expect(pov).toBeNull();
      });
    });

    it("POV チップはシーン POV と異なる場合のみ表示される", async () => {
      // scene has no POV → attrs.pov set → chip shows
      render(<HostEditor attrs={{ pov: "char-1" }} sceneId="scene-1" />);
      await waitFor(() => screen.getByText("Beat"));
      expect(screen.getByTestId("beat-pov-chip")).toBeTruthy();
    });

    it("beat POV がシーン POV と一致する場合はチップを非表示", async () => {
      // scene POV = char-1, beat POV = char-1 → same → chip hidden
      useTreeStore.setState((s) => ({
        ...s,
        nodes: s.nodes.map((n) =>
          n.id === "scene-1" ? { ...n, povCharacterId: "char-1" } : n,
        ),
      }));
      render(<HostEditor attrs={{ pov: "char-1" }} sceneId="scene-1" />);
      await waitFor(() => screen.getByText("Beat"));
      expect(screen.queryByTestId("beat-pov-chip")).toBeNull();
    });
  });
});
