// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ContextCreatorDialog } from "./ContextCreatorDialog";

afterEach(cleanup);

it("検索中に閉じたら、検索を止める合図を送る", async () => {
  const onSearch = vi.fn(
    (_instruction: string, _signal: AbortSignal) =>
      new Promise<never>(() => {}),
  );
  const view = render(
    <ContextCreatorDialog
      onSearch={onSearch}
      onAddSelected={async () => true}
      onClose={() => {}}
    />,
  );
  const input = view.container.querySelector("input")!;
  fireEvent.change(input, { target: { value: "人物" } });
  await act(async () => {
    fireEvent.keyDown(input, { key: "Enter" });
  });
  const signal = onSearch.mock.calls[0]![1];
  expect(signal.aborted).toBe(false);
  view.unmount();
  expect(signal.aborted).toBe(true);
});
