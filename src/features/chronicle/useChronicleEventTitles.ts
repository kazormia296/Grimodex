import { useEffect, useLayoutEffect, useState } from "react";
import {
  captureMutationAuthority,
  isCurrentMutationAuthority,
  type MutationAuthority,
} from "@/features/concurrency/mutationAuthority";
import { getCurrentProjectId } from "@/features/project/projectStore";
import { listEvents } from "./api";
import { useChronicleStore } from "./chronicleStore";

/** 年表の出来事の番号から題への読み。年表に無い番号は含まない。 */
export type ChronicleEventTitles = ReadonlyMap<string, string>;

// 番号に現れない文字で区切り、並びの変化を比べられる文字列にする。
const SEPARATOR = "\u0001";

interface TitleRead {
  /** The project and the workspace the read was made in: the read's scope. */
  readonly authority: MutationAuthority;
  /** `null` when the chronicle could not be read. */
  readonly titles: ChronicleEventTitles | null;
}

/** Whether a read's scope is the scope now: the project, and the workspace's path and open revision. */
function isSameScope(read: MutationAuthority, now: MutationAuthority): boolean {
  return (
    read.projectId === now.projectId &&
    read.workspacePath === now.workspacePath &&
    read.workspaceOpenRevision === now.workspaceOpenRevision
  );
}

/**
 * 抽出画面の候補の番号を、年表の題に読み直す（抽出画面からだけ読む）。
 *
 * - `projectId` が無い間、または `eventIds` が空の間は読まない（null を返す）。
 * - 番号は重複を除いて並べ替えた並びで比べる。表示順だけの変化では読み直さない。
 *   番号の並び、年表の版（`revisionCounter`）、作品、workspace（path と openRevision）が
 *   変わったら読み直す。
 * - 読み直しの間は、前に読んだ題を返す。ただし、作品・workspace が読んだ時と違う間は
 *   返さない（描画の時に比べる）。作品・workspace が変わったら保持した読みを捨てる。
 * - 後から返った古い読みは捨てる（`current` の旗）。読んでいる間に作品・workspace が
 *   変わっていた結果も捨てる（返す時の照合）。
 * - 読めなかった時は null（候補の欄を出さない）。
 */
export function useChronicleEventTitles(
  projectId: string | null | undefined,
  eventIds: readonly string[],
): ChronicleEventTitles | null {
  const revision = useChronicleStore((state) => state.revisionCounter);
  const idsKey = [...new Set(eventIds)].sort().join(SEPARATOR);
  // The scope as of this render: the titles read in another one are not returned.
  const now = projectId
    ? captureMutationAuthority(projectId, getCurrentProjectId)
    : null;
  const workspacePath = now?.workspacePath ?? null;
  const openRevision = now?.workspaceOpenRevision ?? null;
  const [read, setRead] = useState<TitleRead | null>(null);
  // A change of the project or the workspace drops the titles read for the other one.
  useLayoutEffect(() => {
    setRead(null);
  }, [projectId, workspacePath, openRevision]);

  useEffect(() => {
    if (!projectId || !idsKey) return;
    const wanted = idsKey.split(SEPARATOR);
    const authority = captureMutationAuthority(projectId, getCurrentProjectId);
    let current = true;
    const settle = (titles: ChronicleEventTitles | null) => {
      if (!current || !isCurrentMutationAuthority(authority)) return;
      setRead({ authority, titles });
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
  }, [projectId, idsKey, revision, workspacePath, openRevision]);

  if (!now || !idsKey || read === null || !isSameScope(read.authority, now)) {
    return null;
  }
  return read.titles;
}
