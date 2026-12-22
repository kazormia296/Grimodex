import { describe, expect, it } from "vitest";

import {
  EVENT_GRANULARITIES,
  EVENT_KINDS,
  EVENT_PRECISIONS,
} from "../shared/readDomain/db/schema.js";
import {
  AGENT_APPROVAL_EVENT_GRANULARITIES,
  AGENT_APPROVAL_EVENT_KINDS,
  AGENT_APPROVAL_EVENT_PRECISIONS,
} from "./agentApprovalEventPreview.js";

describe("承認の予告が持つ年表の列挙の写し", () => {
  it("schema の定義と、値も順も同じ", () => {
    expect(AGENT_APPROVAL_EVENT_KINDS).toEqual(EVENT_KINDS);
    expect(AGENT_APPROVAL_EVENT_PRECISIONS).toEqual(EVENT_PRECISIONS);
    expect(AGENT_APPROVAL_EVENT_GRANULARITIES).toEqual(EVENT_GRANULARITIES);
  });
});
