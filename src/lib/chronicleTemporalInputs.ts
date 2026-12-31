import { invoke } from "@/lib/tauri";

type Axis =
  | { kind: "any" }
  | { kind: "exact"; ref: string }
  | { kind: "unresolved"; reason: string };

export type ChronicleTemporalInputsV1 = {
  projectId: string;
  scenes: {
    sceneId: string;
    storyTimeOrder: string | null;
    chronicleStartTime: number | null;
    chronicleStartMinute: number | null;
    chronicleStartGranularity: string;
    chronicleEndTime: number | null;
    chronicleEndMinute: number | null;
    chronicleEndGranularity: string;
    chroniclePrecision: string;
    queryIdentity: {
      timeline: Axis;
      worldline: Axis;
      narrativeLayer: Axis;
    } | null;
    version: number;
    updatedAt: string;
  }[];
  events: {
    eventId: string;
    /** 年表の表示順。作中の前後関係には使わない。 */
    ordinal: string;
    startTime: number | null;
    startMinute: number | null;
    startGranularity: string;
    endTime: number | null;
    endMinute: number | null;
    endGranularity: string;
    precision: string;
    dateOrigin?: "app-provisional";
    linkedSceneIds: string[];
    linkedSceneLinks?: {
      sceneId: string;
      kind: "draw" | "touch" | "unclassified";
    }[];
    version: number;
    createdAt: string;
    updatedAt: string;
  }[];
  calendar: {
    daysPerYear: number;
    seasonBoundaries: string;
    startYear: number;
    months: string;
    weekdayNames: string;
    weekdayStartIndex: number;
    leapRule: string;
    ageReckoning: string;
    reform: string;
    version: number;
    updatedAt: string;
  } | null;
};

export function readChronicleTemporalInputs(
  workspacePath: string,
  projectId: string,
): Promise<ChronicleTemporalInputsV1> {
  return invoke<ChronicleTemporalInputsV1>("chronicle_temporal_inputs_read", {
    expectedWorkspacePath: workspacePath,
    projectId,
  });
}

/** 出来事と場面の結び 1 件（読み取りの形）。 */
export type SceneEventLink = NonNullable<
  ChronicleTemporalInputsV1["events"][number]["linkedSceneLinks"]
>[number];
