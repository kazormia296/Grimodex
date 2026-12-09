// @vitest-environment happy-dom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { isBlockingConfirmOpen } from "@/lib/blockingConfirm";
import { useConfirmDialog } from "./ConfirmDialog";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: string) => fallback }),
}));

function Host({ onAnswer }: { onAnswer: (ok: boolean) => void }) {
  const { confirm, dialog } = useConfirmDialog();
  return (
    <>
      <button
        type="button"
        onClick={() =>
          void confirm({ title: "空にする", description: "全部消えます" }).then(
            onAnswer,
          )
        }
      >
        open
      </button>
      {dialog}
    </>
  );
}

it("ごみ箱などの破壊的確認は、開いている間だけ全体の書込みキーを止める印を持つ", async () => {
  const answer = vi.fn();
  render(<Host onAnswer={answer} />);
  expect(isBlockingConfirmOpen()).toBe(false);

  await act(async () => {
    fireEvent.click(screen.getByText("open"));
  });
  expect(isBlockingConfirmOpen()).toBe(true);

  await act(async () => {
    fireEvent.click(screen.getByText("キャンセル"));
  });
  expect(answer).toHaveBeenCalledWith(false);
  await waitFor(() => expect(isBlockingConfirmOpen()).toBe(false));
});
