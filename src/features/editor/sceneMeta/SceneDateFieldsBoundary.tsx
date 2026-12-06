import { Component } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { debugLog, errorDetail } from "@/lib/debugLog";

/**
 * 作中日付の popover の入力欄（lazy の chunk）の error boundary。
 * chunk を読み込めない時（更新後の古い chunk 名、壊れた disk）や、入力欄の描画で
 * error が出た時は、入力欄だけを描かず、失敗を log に残す。上の boundary へは届かず、
 * 同じ popover の確度の 3 ボタンは操作できる。UI の文言は足さない。
 * 起動時の graph に置く（lazy の chunk の中の boundary は、その chunk 自身の
 * 読み込み失敗を捕まえられない）。形は `SceneBodyDeclarationBoundary` と同じ。
 */
export class SceneDateFieldsBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    debugLog.error("SceneDateFields", "scene date fields failed", {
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
