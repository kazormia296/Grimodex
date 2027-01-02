import { expect, it } from "vitest";
import {
  EVENT_GRANULARITY_VALUES,
  EVENT_KIND_VALUES,
  EVENT_PRECISION_VALUES,
} from "./chronicleEventValues.js";
import {
  EVENT_GRANULARITIES,
  EVENT_KINDS,
  EVENT_PRECISIONS,
} from "./readDomain/db/schema.js";

it("出来事の列挙は、schema の定義と値も順も同じ", () => {
  expect(EVENT_KIND_VALUES).toEqual(EVENT_KINDS);
  expect(EVENT_PRECISION_VALUES).toEqual(EVENT_PRECISIONS);
  expect(EVENT_GRANULARITY_VALUES).toEqual(EVENT_GRANULARITIES);
});
