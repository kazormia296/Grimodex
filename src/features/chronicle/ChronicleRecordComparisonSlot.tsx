import { lazy, Suspense } from "react";
import { ChangeSinceBoundary } from "./ChangeSinceBoundary";

// 取り込んだ時との違いの欄は、文言と一緒に遅延 chunk にする（起動時の JS と辞書を増やさない）。
const ChronicleRecordComparison = lazy(() =>
  import("./ChronicleRecordComparison").then((m) => ({
    default: m.ChronicleRecordComparison,
  })),
);

export interface ChronicleRecordComparisonSlotProps {
  isScene: boolean;
  eventId: string;
  revision: string;
  laneOptions: readonly { id: string; name: string }[];
  scenes?: readonly { id: string; title: string }[];
}

/**
 * 詳細欄の「取り込んだ時との違い」。場面の出来事には出さない。欄の読込みと描画の失敗は、欄だけで止める。
 * 出来事が変わると境界を作り直し、前の出来事で起きた失敗を次の出来事へ持ち越さない。
 */
export function ChronicleRecordComparisonSlot({
  isScene,
  ...props
}: ChronicleRecordComparisonSlotProps) {
  if (isScene) return null;
  return (
    <ChangeSinceBoundary key={props.eventId}>
      <Suspense fallback={null}>
        <ChronicleRecordComparison {...props} />
      </Suspense>
    </ChangeSinceBoundary>
  );
}
