import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { debugLog, errorDetail } from "@/lib/debugLog";

/**
 * 詳細欄の「取り込んだ時との違い」の error boundary。欄の読込み（遅延 chunk）と描画で error が出た時は、
 * 欄だけを描かず、失敗を log に残す。詳細欄の残りは描き続ける。形は `SceneDateFieldsBoundary` と同じ。
 * 境界は欄の chunk の外に置く（chunk の中の境界は、chunk 自身の読込み失敗を捕まえられない）。
 */
export class ChangeSinceBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    debugLog.error("ChronicleRecordComparison", "record comparison failed", {
      sensitivity: "content-derived",
      fields: {
        error: errorDetail(error),
        componentStack: info.componentStack ?? "",
      },
    });
  }

  render() {
    return this.state.failed ? null : this.props.children;
  }
}
