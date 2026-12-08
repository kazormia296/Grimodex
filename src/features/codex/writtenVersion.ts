/**
 * 書込みが返した版。書込みの後に読み直した行の版は、間の外の変更を含みうるので、
 * 履歴の照合にはこちらを使う。行の写しや IPC に混ざらないよう、列挙されない属性にする。
 */
type WithWrittenVersion = { __writtenVersion?: number };

export function attachWrittenVersion<T extends object>(
  row: T,
  version: unknown,
): T {
  if (typeof version === "number") {
    Object.defineProperty(row, "__writtenVersion", {
      value: version,
      configurable: true,
      enumerable: false,
    });
  }
  return row;
}

/** 書込みが版を返した時だけの版。版の対応づけには、読み直した行の版を使わない。 */
export function returnedWrittenVersionOf(row: object): number | undefined {
  return (row as WithWrittenVersion).__writtenVersion;
}

/** 添えられた版が無ければ（書込みが版を返さない口）、行の版。 */
export function writtenVersionOf(row: { version: number }): number {
  return returnedWrittenVersionOf(row) ?? row.version;
}
