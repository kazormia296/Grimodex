// 項目・ノートの AI への見せ方が変わった回数（メモリ上だけ）。保存先は持たない。
let version = 0;

export function bumpAiVisibilityVersion(): void {
  version += 1;
}

export function aiVisibilityVersion(): number {
  return version;
}
