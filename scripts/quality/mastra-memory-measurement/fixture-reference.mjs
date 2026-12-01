import { createHash } from "node:crypto";

const casts = [
  ["澪奈", "遠矢", "潮灯文庫"],
  ["千弦", "沙帆", "白波観測所"],
  ["杏珠", "冬彦", "雲雀製本所"],
  ["汐音", "一葉", "夕凪標本室"],
  ["紗紀", "夏生", "月舟公会堂"],
];
const landmarks = ["朝鐘", "昼舟", "宵灯"];

export function fixtureReference(index) {
  const [first, second, setting] = casts[index % casts.length];
  return {
    names: [first, second],
    setting,
    chronology: landmarks,
    events: [
      `舞台は海図を保管する${setting}。最初の「朝鐘」で${first}が青い鍵を預かります。`,
      `次の「昼舟」で${second}が水路の見取り図を届けます。`,
      `最後の「宵灯」で${first}と${second}は${setting}に集まり、見取り図と青い鍵で書庫を開きました。`,
    ],
  };
}
export function referenceHash(reference) {
  return createHash("sha256").update(JSON.stringify(reference)).digest("hex");
}
