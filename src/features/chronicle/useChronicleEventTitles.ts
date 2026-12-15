import { useEffect, useState } from "react";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { listEvents } from "./api";
import { useChronicleStore } from "./chronicleStore";

/** 年表の出来事の番号から題への読み。年表に無い番号は含まない。 */
export type ChronicleEventTitles = ReadonlyMap<string, string>;

// 番号に現れない文字で区切り、並びの変化を比べられる文字列にする。
const SEPARATOR = "\u0001";

interface TitleRead {
  readonly key: string;
  readonly titles: ChronicleEventTitles | null;
}

/**
 * 抽出画面の候補の番号を、年表の題に読み直す（抽出画面からだけ読む）。
 *
 * - `projectId` が無い間、または `eventIds` が空の間は読まない。
 * - 番号の並び、年表の版（`revisionCounter`）、作品（`projectId`）が変わったら読み直す。
 * - 後から返った古い読みは捨てる（`current` の旗）。読んでいる間に作品・workspace が
 *   変わっていた結果も捨てる（返す時の照合）。workspace だけの変化では読み直さない。
 * - 読めなかった時、または今の鍵の読みがまだ無い時は null（候補の欄を出さない）。
 */
export function useChronicleEventTitles(
  projectId: string | null | undefined,
  eventIds: readonly string[],
): ChronicleEventTitles | null {
  const revision = useChronicleStore((state) => state.revisionCounter);
  const idsKey = eventIds.join(SEPARATOR);
  const key =
    projectId && idsKey
      ? `${projectId}${SEPARATOR}${revision}${SEPARATOR}${idsKey}`
      : null;
  const [read, setRead] = useState<TitleRead | null>(null);

  useEffect(() => {
    if (!projectId || !idsKey || key === null) return;
    const wanted = idsKey.split(SEPARATOR);
    const authority = captureMutationAuthority(projectId, getCurrentProjectId);
    let current = true;
    const settle = (titles: ChronicleEventTitles | null) => {
      if (!current || !isCurrentMutationAuthority(authority)) return;
      setRead({ key, titles });
    };
    listEvents(projectId).then(
      (rows) => {
        const byId = new Map(rows.map((row) => [row.id, row.title] as const));
        settle(
          new Map(
            wanted.flatMap((id) => {
              const title = byId.get(id);
              return title === undefined ? [] : [[id, title] as const];
            }),
          ),
        );
      },
      () => settle(null),
    );
    return () => {
      current = false;
    };
  }, [projectId, idsKey, revision, key]);

  return key !== null && read?.key === key ? read.titles : null;
}
