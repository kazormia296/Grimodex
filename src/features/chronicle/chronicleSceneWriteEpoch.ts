let epoch = 0;

export function noteChronicleSceneWrite(): void {
  epoch += 1;
}

export function getChronicleSceneWriteEpoch(): number {
  return epoch;
}
