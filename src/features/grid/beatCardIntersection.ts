// IntersectionObserver の通知より先に読取が終わることがある。縦の仮想リストと
// 横にスクロールする列の両方で、今の表示領域に残る部分だけを求める。
export function intersectsBeatCard(card: Element): boolean {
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
