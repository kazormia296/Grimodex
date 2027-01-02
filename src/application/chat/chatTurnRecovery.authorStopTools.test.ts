import { describe, expect, it, vi } from "vitest";
import type { ToolCallRecord } from "@/features/chat/agent/agentTypes";
import { SOURCE_CHAT_MESSAGE_TOOLS } from "@/features/chat/agent/sourceChatMessageTools";
import {
  PROPOSAL_AND_UI_TOOLS,
  PROTECTED_TOOLS,
} from "@/features/chat/agent/toolWriteAuthorization";
import type { ChatStopCause } from "@/lib/activeTurnStopRegistry";
import { createAuthorStopToolRecords } from "./chatTurnRecovery";

// 保護された書込み（PROTECTED_TOOLS、出典ではない）、出典の道具（SOURCE_CHAT_MESSAGE_TOOLS）、
// 保護されない読み取り。
const PROTECTED_WRITE = "update_event";
const SOURCE_WRITE = "create_snippet";
const READ_ONLY = "search_codex";

function record(name: string): ToolCallRecord {
  return { name, params: {}, resultSummary: "ok", tokensUsed: 0 };
}

function namesOf(
  calls: readonly ToolCallRecord[] | undefined,
): string[] | undefined {
  return calls?.map(({ name }) => name);
}

describe("createAuthorStopToolRecords（作者停止の道具の記録）", () => {
  it("作者停止でないときは、保存用の記録を返さない", () => {
    const control: { aborted: boolean; stopCause?: ChatStopCause } = {
      aborted: false,
    };
    const tools = createAuthorStopToolRecords(control, {
      savesStoppedTools: () => true,
      keepsAfterStopAllowed: () => true,
    });
    tools.noteCompletion(record(READ_ONLY));
    expect(tools.getAuthorStoppedTools()).toBeUndefined();
  });

  it("保存の列を使わない条件（Mastra や batch 再開）では、作者停止でも返さない", () => {
    const control = { aborted: true, stopCause: "author_stop" as const };
    const tools = createAuthorStopToolRecords(control, {
      savesStoppedTools: () => false,
      keepsAfterStopAllowed: () => true,
    });
    tools.noteCompletion(record(READ_ONLY));
    expect(tools.getAuthorStoppedTools()).toBeUndefined();
  });

  it("停止の前に完了した道具は、種類によらず完了した順に返す", () => {
    const control: { aborted: boolean; stopCause?: ChatStopCause } = {
      aborted: false,
    };
    const tools = createAuthorStopToolRecords(control, {
      savesStoppedTools: () => true,
      keepsAfterStopAllowed: () => true,
    });
    tools.noteCompletion(record(READ_ONLY));
    tools.noteCompletion(record(SOURCE_WRITE));
    tools.noteCompletion(record(PROTECTED_WRITE));
    control.aborted = true;
    control.stopCause = "author_stop";
    expect(namesOf(tools.getAuthorStoppedTools())).toEqual([
      READ_ONLY,
      SOURCE_WRITE,
      PROTECTED_WRITE,
    ]);
  });

  const writes = [
    "update_codex_entry",
    "create_foreshadow",
    "update_foreshadow",
    "apply_ai_tree_plan",
    "create_event",
    "update_event",
    "delete_event",
    "stamp_scene_event",
    "unstamp_scene_event",
    "set_event_participants",
    "add_event_relation",
    "remove_event_relation",
  ];
  const sources = ["create_codex_entry", "create_snippet"];

  it("承認対象は作品の書込みと出典の作成に分かれる", () => {
    expect(new Set(SOURCE_CHAT_MESSAGE_TOOLS)).toEqual(new Set(sources));
    expect(new Set(PROTECTED_TOOLS.keys())).toEqual(
      new Set([...writes, ...sources]),
    );
  });

  it.each([
    ...writes,
    ...sources,
    READ_ONLY,
    "propose_scene_body",
    "run_app_command",
    "apply_layout_preset",
    "propose_setting_change",
    "update_session_plan",
  ])(
    "%s の成功が本文なしの行を作る条件になるかを停止の前後で判定する",
    (name) => {
      for (const afterStop of [false, true]) {
        const control: { aborted: boolean; stopCause?: ChatStopCause } = {
          aborted: false,
        };
        let enabled = true;
        const tools = createAuthorStopToolRecords(control, {
          savesStoppedTools: () => enabled,
          keepsAfterStopAllowed: () => true,
        });
        const call = record(name);
        if (!afterStop) tools.noteCompletion(call, false);
        expect(tools.hasAuthorStoppedWrite()).toBe(false);
        control.aborted = true;
        control.stopCause = "author_stop";
        if (afterStop) tools.noteCompletion(call, true);
        expect(tools.hasAuthorStoppedWrite()).toBe(writes.includes(name));
        expect(tools.getAuthorStoppedTools()).toEqual(
          !afterStop || writes.includes(name) || sources.includes(name)
            ? [call]
            : [],
        );
        enabled = false;
        expect(tools.hasAuthorStoppedWrite()).toBe(false);
      }
    },
  );

  it("停止の後は出典の作成と作品への書込みの成功を足す", () => {
    const control: { aborted: boolean; stopCause?: ChatStopCause } = {
      aborted: false,
    };
    const tools = createAuthorStopToolRecords(control, {
      savesStoppedTools: () => true,
      keepsAfterStopAllowed: () => true,
    });
    tools.noteCompletion(record(READ_ONLY));
    control.aborted = true;
    control.stopCause = "author_stop";
    tools.noteCompletion(record(PROTECTED_WRITE), true);
    tools.noteCompletion(record(SOURCE_WRITE), true);
    tools.noteCompletion(record("create_codex_entry"), true);
    expect(namesOf(tools.getAuthorStoppedTools())).toEqual([
      READ_ONLY,
      PROTECTED_WRITE,
      SOURCE_WRITE,
      "create_codex_entry",
    ]);
  });

  it("停止の後に届いた、afterStop のない完了は保存に入れない", () => {
    const control: { aborted: boolean; stopCause?: ChatStopCause } = {
      aborted: false,
    };
    const tools = createAuthorStopToolRecords(control, {
      savesStoppedTools: () => true,
      keepsAfterStopAllowed: () => true,
    });
    control.aborted = true;
    control.stopCause = "author_stop";
    tools.noteCompletion(record(READ_ONLY));
    expect(namesOf(tools.getAuthorStoppedTools())).toEqual([]);
  });

  it("停止の後も残すのは、保護された道具で、停止と許可の両方が通るときだけ", () => {
    const control: { aborted: boolean; stopCause?: ChatStopCause } = {
      aborted: true,
    };
    let allowed = true;
    const tools = createAuthorStopToolRecords(control, {
      savesStoppedTools: () => true,
      keepsAfterStopAllowed: () => allowed,
    });
    expect(tools.keepsAfterStop(PROTECTED_WRITE)).toBe(false);
    control.stopCause = "author_stop";
    expect(tools.keepsAfterStop(PROTECTED_WRITE)).toBe(true);
    expect(tools.keepsAfterStop(READ_ONLY)).toBe(false);
    allowed = false;
    expect(tools.keepsAfterStop(PROTECTED_WRITE)).toBe(false);
  });

  it("保護されていない道具では、許可の判定を読まない", () => {
    const control = { aborted: true, stopCause: "author_stop" as const };
    const keepsAfterStopAllowed = vi.fn(() => true);
    const tools = createAuthorStopToolRecords(control, {
      savesStoppedTools: () => true,
      keepsAfterStopAllowed,
    });
    expect(tools.keepsAfterStop(READ_ONLY)).toBe(false);
    expect(keepsAfterStopAllowed).not.toHaveBeenCalled();
  });

  it("完了の扱い: 停止の前は残し、停止の後は作者停止の中で完了した書込みだけ残す", () => {
    const control: { aborted: boolean; stopCause?: ChatStopCause } = {
      aborted: false,
    };
    const tools = createAuthorStopToolRecords(control, {
      savesStoppedTools: () => true,
      keepsAfterStopAllowed: () => true,
    });
    expect(tools.dropsToolCompletion(undefined)).toBe(false);
    control.aborted = true;
    expect(tools.dropsToolCompletion(undefined)).toBe(true);
    control.stopCause = "author_stop";
    expect(tools.dropsToolCompletion(undefined)).toBe(true);
    expect(tools.dropsToolCompletion(false)).toBe(true);
    expect(tools.dropsToolCompletion(true)).toBe(false);
  });

  it("提案と画面の操作は、stage と ui の道具の 5 つだけ", () => {
    expect(new Set(PROPOSAL_AND_UI_TOOLS)).toEqual(
      new Set([
        "propose_scene_body",
        "run_app_command",
        "apply_layout_preset",
        "propose_setting_change",
        "show_figure",
        "show_page",
      ]),
    );
  });

  it.each([
    "propose_scene_body",
    "run_app_command",
    "apply_layout_preset",
    "propose_setting_change",
    "show_figure",
    "show_page",
  ])(
    "%s の成功は新しい行の列からだけ外し、失敗と通常の列は変えない",
    (name) => {
      const control: { aborted: boolean; stopCause?: ChatStopCause } = {
        aborted: false,
      };
      const tools = createAuthorStopToolRecords(control, {
        savesStoppedTools: () => true,
        keepsAfterStopAllowed: () => true,
      });
      const succeeded = record(name);
      const failed = { ...record(name), resultSummary: "失敗" };
      tools.noteCompletion(succeeded, false);
      tools.noteCompletion(failed);
      control.aborted = true;
      control.stopCause = "author_stop";
      expect(tools.hasAuthorStoppedWrite()).toBe(false);
      expect(tools.getAuthorStoppedTools()).toEqual([succeeded, failed]);
      expect(tools.getNewRowAuthorStoppedTools()).toEqual([failed]);
    },
  );

  it("書込みと提案が同じ回にあれば、新しい行の列は書込みと読み取り・失敗を順のまま残す", () => {
    const control: { aborted: boolean; stopCause?: ChatStopCause } = {
      aborted: false,
    };
    const tools = createAuthorStopToolRecords(control, {
      savesStoppedTools: () => true,
      keepsAfterStopAllowed: () => true,
    });
    tools.noteCompletion(record(READ_ONLY), false);
    tools.noteCompletion(record("propose_scene_body"), false);
    tools.noteCompletion(record(PROTECTED_WRITE), false);
    tools.noteCompletion({
      ...record("run_app_command"),
      resultSummary: "失敗",
    });
    control.aborted = true;
    control.stopCause = "author_stop";
    expect(tools.hasAuthorStoppedWrite()).toBe(true);
    expect(namesOf(tools.getNewRowAuthorStoppedTools())).toEqual([
      READ_ONLY,
      PROTECTED_WRITE,
      "run_app_command",
    ]);
    expect(namesOf(tools.getAuthorStoppedTools())).toEqual([
      READ_ONLY,
      "propose_scene_body",
      PROTECTED_WRITE,
      "run_app_command",
    ]);
  });
});
