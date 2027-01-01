import { afterEach, expect, it } from "vitest";
import i18next, { ensureLocale } from "@/lib/i18n";
import { setCurrentWorkspaceIdentity } from "@/runtime/workspaceIdentity";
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

afterEach(() => setCurrentWorkspaceIdentity(null));

it("作業場ごと替わった時は、作品名を出さず、今までの文にする", () => {
  const t = i18next.getFixedT("ja");
  setCurrentWorkspaceIdentity({ path: "copy", openRevision: 2 });
  expect(
    importStoppedMessage(t, new ImportDestinationChangedError(), {
      ...destination,
      workspace: { path: "original", openRevision: 1 },
    }),
  ).toBe(i18next.t("import.failed"));
});

it("ほかの失敗と、作品名が分からない時は、今までの文のまま", () => {
  const t = i18next.getFixedT("ja");
  const changed = new ImportDestinationChangedError();
  expect(importStoppedMessage(t, new Error("x"), destination)).toBeNull();
  expect(
    importStoppedMessage(t, changed, { ...destination, title: undefined }),
  ).toBe(i18next.t("import.failed"));
  expect(importPrepareFailedMessage(t, new Error("x"))).toBe(
    i18next.t("project.create.failed"),
  );
});
