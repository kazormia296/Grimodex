/**
 * 幅を取る（overlay でない）スクロールバーの環境なら `<html>` に
 * `data-classic-scrollbars` を付ける。index.css の `.gx-corner-scroll` は
 * この属性がある時だけ効き、macOS などの overlay の見た目は変えない。
 */
export function markClassicScrollbars(): void {
  const probe = document.createElement("div");
  probe.style.cssText =
    "position:absolute;visibility:hidden;width:50px;height:50px;overflow:scroll";
  document.documentElement.append(probe);
  const classic = probe.offsetWidth > probe.clientWidth;
  probe.remove();
  document.documentElement.toggleAttribute("data-classic-scrollbars", classic);
}
