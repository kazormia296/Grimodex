import { afterEach, expect, it } from "vitest";
import {
  unplacedBeatsLoadedMark,
  useUnplacedBeatsStore,
  type UnplacedBeat,
} from "./unplacedBeatsStore";

const store = () => useUnplacedBeatsStore.getState();
const beat: UnplacedBeat = {
  id: "u",
  beatType: "free",
  pov: null,
  collapsed: false,
  content: [],
};

afterEach(() => store().resetForProject());

it("同じ列を読み直しても場面ごとに新しい印が付く", () => {
  const beats = [beat];
  expect(unplacedBeatsLoadedMark("s")).toBeUndefined();
  store().setBeats("s", beats, "load");
  const first = unplacedBeatsLoadedMark("s");
  expect(first).toBeDefined();
  store().setBeats("s", beats, "load");
  expect(unplacedBeatsLoadedMark("s")).toBeDefined();
  expect(unplacedBeatsLoadedMark("s")).not.toBe(first);
});

it.each([
  ["setBeats (省略)", () => store().setBeats("s", [])],
  ["setBeats (user)", () => store().setBeats("s", [], "user")],
  ["setBeats (sync)", () => store().setBeats("s", [], "sync")],
  ["addBeat", () => store().addBeat("s", { ...beat, id: "w" })],
  ["removeBeat", () => store().removeBeat("s", "u")],
  ["updateBeat", () => store().updateBeat("s", "u", { collapsed: true })],
  ["reorder", () => store().reorder("s", 0, 1)],
  ["clearScene", () => store().clearScene("s")],
  ["resetForProject", () => store().resetForProject()],
] as const)("%s で読込みの印を消す", (name, change) => {
  store().setBeats("s", [beat, { ...beat, id: "v" }], "load");
  store().setBeats("other", [], "load");
  const other = unplacedBeatsLoadedMark("other");
  expect(other).toBeDefined();
  expect(unplacedBeatsLoadedMark("s")).toBeDefined();
  change();
  expect(unplacedBeatsLoadedMark("s")).toBeUndefined();
  expect(unplacedBeatsLoadedMark("other")).toBe(
    name === "resetForProject" ? undefined : other,
  );
});
