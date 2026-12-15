import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import {
  createEditorInstanceId,
  encodeDocumentKey,
  type DocumentKey,
} from "@/features/editor/document/documentKey";
import {
  clearRetainedEditorRecoveryDraft,
  collectEditorRecoveryDrafts,
  registerDiscardHandler,
  retainEditorRecoveryDraft,
  unregisterDiscardHandler,
} from "@/features/editor/editorSaveRegistry";
import { saveTextFile } from "@/lib/exportFile";
import i18next from "@/lib/i18n";
import {
  collectQuiescenceProviderRecovery,
  createQuiescenceProviderId,
  registerQuiescenceProvider,
} from "@/lib/quiescenceProviders";
import { switchRefusedError } from "./quiescenceCoordinator";
import {
  collectQuiescenceParticipantRecovery,
  registerQuiescenceParticipant,
} from "./quiescenceParticipants";
import {
  _resetSwitchBlockedNoticeForTests,
  notifySwitchFailure,
} from "./switchBlockedNotice";

const noticeIdPattern = /^switch-blocked-by-unsaved:\d+$/;

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@/lib/exportFile", () => ({ saveTextFile: vi.fn() }));

const exportFile = vi.mocked(saveTextFile);
const toastError = vi.mocked(toast.error);
const message = "切替を中断しました";
const recoveryPath = "/tmp/recovery.json";
const documentKey: DocumentKey = {
  kind: "tree",
  id: "scene-1",
  storage: "database",
};
const instanceId = createEditorInstanceId();
const documentDraft = {
  plainText: "未保存の本文",
  prosemirror: {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "未保存の本文" }] },
    ],
  },
};
const participantDraft = { id: "title-1", text: "未保存の題" };
const providerDraft = { id: "turn-1", text: "未保存の返信" };
const cleanups: Array<() => void> = [];

function registerDrafts(
  sources: Array<"documents" | "participants" | "providers">,
  order: string[] = [],
) {
  let participant: typeof participantDraft | null = participantDraft;
  let provider: typeof providerDraft | null = providerDraft;
  const discardEditor = vi.fn(() => order.push("編集を破棄"));
  const discardParticipant = vi.fn(() => {
    order.push("参加者を破棄");
    participant = null;
  });
  const discardProvider = vi.fn(() => {
    order.push("提供元を破棄");
    provider = null;
  });
  if (sources.includes("documents")) {
    retainEditorRecoveryDraft(documentKey, instanceId, documentDraft);
    registerDiscardHandler(documentKey, instanceId, discardEditor);
    cleanups.push(() => {
      unregisterDiscardHandler(documentKey, instanceId, discardEditor);
      clearRetainedEditorRecoveryDraft(documentKey, instanceId);
    });
  }
  if (sources.includes("participants")) {
    cleanups.push(
      registerQuiescenceParticipant({
        id: "switch-test-title",
        flush: async () => {},
        recovery: () => participant,
        discard: discardParticipant,
      }),
    );
  }
  if (sources.includes("providers")) {
    cleanups.push(
      registerQuiescenceProvider({
        id: createQuiescenceProviderId("switch-test-turn"),
        stage: "external-write-back",
        flush: async () => {},
        recovery: () => provider,
        discard: discardProvider,
      }),
    );
  }
  return { discardEditor, discardParticipant, discardProvider };
}

function clickAction() {
  const action = toastError.mock.lastCall?.[1]?.action;
  if (
    !action ||
    typeof action !== "object" ||
    !("onClick" in action) ||
    typeof action.onClick !== "function"
  ) {
    throw new Error("切替通知に操作がありません");
  }
  return Reflect.apply(action.onClick, action, []);
}

function recoveryContents() {
  return {
    documents: collectEditorRecoveryDrafts(),
    participants: collectQuiescenceParticipantRecovery(),
    providers: collectQuiescenceProviderRecovery(),
  };
}

describe("切替を拒んだ未保存分の通知", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    _resetSwitchBlockedNoticeForTests();
    exportFile.mockResolvedValue(recoveryPath);
  });

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  it.each(["documents", "participants", "providers"] as const)(
    "%s だけに未保存分があっても操作付きの通知を出す",
    (source) => {
      registerDrafts([source]);

      notifySwitchFailure(switchRefusedError(), message, vi.fn());

      expect(toastError).toHaveBeenCalledExactlyOnceWith(message, {
        id: expect.stringMatching(noticeIdPattern),
        duration: Infinity,
        action: {
          label: i18next.t("closeSaveFailure.switchExportDiscard"),
          onClick: expect.any(Function),
        },
      });
    },
  );

  it("書き出せる分がない場合はメッセージだけを出す", () => {
    notifySwitchFailure(switchRefusedError(), message, vi.fn());

    expect(toastError).toHaveBeenCalledExactlyOnceWith(message);
  });

  it("静止以外の失敗は未保存分があってもメッセージだけを出す", () => {
    registerDrafts(["documents"]);

    notifySwitchFailure(new Error("切替先の読み込み失敗"), message, vi.fn());

    expect(toastError).toHaveBeenCalledExactlyOnceWith(message);
  });

  it("書き出しの完了後に全てを破棄してから切替をやり直す", async () => {
    const order: string[] = [];
    const discards = registerDrafts(
      ["documents", "participants", "providers"],
      order,
    );
    const before = recoveryContents();
    let finishWrite!: () => void;
    const writing = new Promise<void>((resolve) => {
      finishWrite = resolve;
    });
    exportFile.mockImplementationOnce(async () => {
      await writing;
      order.push("書き出し完了");
      return recoveryPath;
    });
    const retry = vi.fn(() => {
      order.push("再試行");
    });

    notifySwitchFailure(switchRefusedError(), message, retry);
    clickAction();

    try {
      expect(exportFile).toHaveBeenCalledOnce();
      expect(JSON.parse(exportFile.mock.calls[0][2])).toMatchObject(before);
      expect(before.documents).toEqual([
        {
          documentId: documentKey.id,
          documentKey: encodeDocumentKey(documentKey),
          instanceId,
          ...documentDraft,
        },
      ]);
      expect(before.participants).toEqual([participantDraft]);
      expect(before.providers).toEqual([providerDraft]);
      expect(order).toEqual([]);
      expect(recoveryContents()).toEqual(before);
    } finally {
      finishWrite();
    }

    await vi.waitFor(() => expect(retry).toHaveBeenCalledOnce());
    for (const discard of Object.values(discards)) {
      expect(discard).toHaveBeenCalledOnce();
    }
    expect(order[0]).toBe("書き出し完了");
    expect(order.slice(1, -1).sort()).toEqual([
      "参加者を破棄",
      "提供元を破棄",
      "編集を破棄",
    ]);
    expect(order.at(-1)).toBe("再試行");
    expect(recoveryContents()).toEqual({
      documents: [],
      participants: [],
      providers: [],
    });
  });

  it.each(["取りやめ", "失敗"])(
    "書き出しの%sでは全ての未保存分を保持し、再試行しない",
    async (outcome) => {
      const discards = registerDrafts([
        "documents",
        "participants",
        "providers",
      ]);
      const before = recoveryContents();
      const retry = vi.fn();
      if (outcome === "取りやめ") exportFile.mockResolvedValueOnce(null);
      else exportFile.mockRejectedValueOnce(new Error("ディスク容量不足"));

      notifySwitchFailure(switchRefusedError(), message, retry);
      clickAction();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(exportFile).toHaveBeenCalledOnce();
      for (const discard of Object.values(discards)) {
        expect(discard).not.toHaveBeenCalled();
      }
      expect(retry).not.toHaveBeenCalled();
      expect(recoveryContents()).toEqual(before);
      if (outcome === "取りやめ") expect(toastError).toHaveBeenCalledOnce();
      else {
        expect(toastError).toHaveBeenCalledTimes(2);
        expect(toastError).toHaveBeenLastCalledWith(
          i18next.t("closeSaveFailure.exportFailed"),
        );
      }
    },
  );

  it("操作する前に未保存分が解決された場合は切替もやり直さない", async () => {
    const { discardEditor } = registerDrafts(["documents"]);
    const retry = vi.fn();

    notifySwitchFailure(switchRefusedError(), message, retry);
    clearRetainedEditorRecoveryDraft(documentKey, instanceId);
    clickAction();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(retry).not.toHaveBeenCalled();
    expect(exportFile).not.toHaveBeenCalled();
    expect(discardEditor).not.toHaveBeenCalled();
  });

  it("破棄後の再試行が失敗しても例外を漏らさず書き出し内容が残る", async () => {
    const { discardEditor } = registerDrafts(["documents"]);
    const before = recoveryContents();
    const retry = vi.fn().mockRejectedValue(new Error("切替先の読み込み失敗"));

    notifySwitchFailure(switchRefusedError(), message, retry);
    expect(clickAction()).toBeUndefined();
    // 未処理の rejection は Vitest が検出する。
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(discardEditor).toHaveBeenCalledBefore(retry);
    expect(retry).toHaveBeenCalledOnce();
    expect(collectEditorRecoveryDrafts()).toEqual([]);
    expect(exportFile).toHaveBeenCalledOnce();
    expect(JSON.parse(exportFile.mock.calls[0][2])).toMatchObject(before);
  });
});
