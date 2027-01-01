import { expect, it } from "vitest";
import i18next, { ensureLocale } from "@/lib/i18n";
import {
  ImportDestinationChangedError,
  ImportProjectNotOpenedError,
  importPrepareFailedMessage,
  importStoppedMessage,
} from "./importDestination";

const title = `A & B <i>"題"</i> {{x}} $t(import.failed)`;
const destination = { projectId: "A", language: "ja", workspace: null, title };

it.each(["ja", "en"])("作品名の記号をそのまま見せる（%s）", async (lng) => {
  await ensureLocale(lng);
  const t = i18next.getFixedT(lng);
  const stopped = importStoppedMessage(
    t,
    new ImportDestinationChangedError(),
    destination,
  );
  const notOpened = importPrepareFailedMessage(
    t,
    new ImportProjectNotOpenedError(title),
  );
  expect(stopped?.split(title)).toHaveLength(2);
  expect(notOpened.split(title)).toHaveLength(2);
});

it("ほかの失敗と、作品名が分からない時は、今までの文のまま", () => {
  const t = i18next.getFixedT("ja");
  const changed = new ImportDestinationChangedError();
  expect(importStoppedMessage(t, new Error("x"), destination)).toBeNull();
  expect(
    importStoppedMessage(t, changed, { ...destination, title: undefined }),
  ).toBeNull();
  expect(importPrepareFailedMessage(t, new Error("x"))).toBe(
    i18next.t("project.create.failed"),
  );
});
