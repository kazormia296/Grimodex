// IntersectionObserver の通知より先に読取が終わることがある。縦の仮想リストと
// 横にスクロールする列の両方で、今の表示領域に残る部分だけを求める。
// clips を渡すと、祖先ごとの切り取りの範囲を覚えて使い回す。範囲は祖先だけで決まり、
// カードの位置には依らない。渡さない時は毎回求める（結果は同じ）。
export type ClipBox = {
  x?: readonly [number, number];
  y?: readonly [number, number];
};

export function intersectsBeatCard(
  card: Element,
  clips?: Map<Element, ClipBox | null>,
): boolean {
  if (
    !card.isConnected ||
    document.hidden ||
    !card.checkVisibility({ visibilityProperty: true })
  )
    return false;
  const rect = card.getBoundingClientRect();
  let left = Math.max(0, rect.left);
  let right = Math.min(window.innerWidth, rect.right);
  let top = Math.max(0, rect.top);
  let bottom = Math.min(window.innerHeight, rect.bottom);
  for (let parent = card.parentElement; parent; parent = parent.parentElement) {
    if (clips) {
      // 覚えた範囲を使う。無ければ求めて覚える（切り取りが無い祖先の null も覚える）。
      let clip = clips.get(parent);
      if (clip === undefined) {
        clip = clipOf(parent);
        clips.set(parent, clip);
      }
      if (!clip) continue;
      if (clip.x) {
        left = Math.max(left, clip.x[0]);
        right = Math.min(right, clip.x[1]);
      }
      if (clip.y) {
        top = Math.max(top, clip.y[0]);
        bottom = Math.min(bottom, clip.y[1]);
      }
      continue;
    }
    // 渡されない時は、覚えずに今と同じ計算をする。範囲の配列を作らないので、読取の経路の速さは変えない。
    const { overflowX, overflowY } = getComputedStyle(parent);
    const clipX = overflowX && overflowX !== "visible";
    const clipY = overflowY && overflowY !== "visible";
    if (!clipX && !clipY) continue;
    const bounds = parent.getBoundingClientRect();
    if (clipX) {
      const x = bounds.left + parent.clientLeft;
      left = Math.max(left, x);
      right = Math.min(right, x + parent.clientWidth);
    }
    if (clipY) {
      const y = bounds.top + parent.clientTop;
      top = Math.max(top, y);
      bottom = Math.min(bottom, y + parent.clientHeight);
    }
  }
  return left < right && top < bottom;
}

// 祖先が切り取るなら、その範囲を画面の座標で返す。切り取りが無ければ null。
function clipOf(parent: Element): ClipBox | null {
  const { overflowX, overflowY } = getComputedStyle(parent);
  const clipX = overflowX && overflowX !== "visible";
  const clipY = overflowY && overflowY !== "visible";
  if (!clipX && !clipY) return null;
  const bounds = parent.getBoundingClientRect();
  const clip: ClipBox = {};
  if (clipX) {
    const x = bounds.left + parent.clientLeft;
    clip.x = [x, x + parent.clientWidth];
  }
  if (clipY) {
    const y = bounds.top + parent.clientTop;
    clip.y = [y, y + parent.clientHeight];
  }
  return clip;
}
