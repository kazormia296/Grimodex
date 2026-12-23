// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { Editor } from "@tiptap/react";
import { expect, it, vi } from "vitest";
import i18next from "@/lib/i18n";
import { useChatStore } from "../chatStore";
import { ChatInput } from "./ChatInput";

vi.mock("../useChatModelCatalog", () => ({
  useChatModelCatalog: () => ({ sections: [], loading: false }),
}));

it("停止ボタンと Escape が、印つきで stopGeneration を呼ぶ", () => {
  const previous = useChatStore.getState().stopGeneration;
  const stopGeneration = vi.fn();
  const editorRef = { current: null as Editor | null };
  useChatStore.setState({ stopGeneration });
  try {
    render(<ChatInput onSend={vi.fn()} editorRef={editorRef} disabled />);
    fireEvent.click(
      screen.getByRole("button", { name: i18next.t("chat.stopAriaLabel") }),
    );
    expect(stopGeneration).toHaveBeenCalledExactlyOnceWith(
      "author_stop",
      "author_button",
    );
    stopGeneration.mockClear();
    act(() => {
      editorRef.current!.commands.keyboardShortcut("Escape");
    });
    expect(stopGeneration).toHaveBeenCalledExactlyOnceWith(
      "author_stop",
      "author_button",
    );
  } finally {
    cleanup();
    useChatStore.setState({ stopGeneration: previous });
  }
});
