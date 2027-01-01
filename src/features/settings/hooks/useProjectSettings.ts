import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { isNewerProjectVersion } from "@/features/project/projectVersion";
import { getProject } from "@/features/project/api";
import type { Project } from "@/features/project/api";
import {
  useCurrentProjectId,
  useProjectStore,
} from "@/features/project/projectStore";
import { useSettingsStore } from "@/features/settings/settingsStore";
import { toast } from "sonner";
import i18next from "@/lib/i18n";
import { loadRegisteredEnglishPrompts } from "@/prompts/englishLoaderPort";
import { canScheduleQuiescenceMutation } from "@/application/lifecycle/quiescenceLease";
import {
  applyAiPolicyChange,
  type AiPolicyChange,
} from "@/features/ai-policy/policyChange";
import {
  scheduleAiPolicyChange,
  scheduleProjectMetadataWrite,
  type ProjectMetadataField,
} from "./projectMetadataWriteQueue";

/** 作品の集まりに id を入れる（on）か外す（!on）。変わらない時は同じ集まりを返す。 */
function withId(
  ids: ReadonlySet<string>,
  id: string,
  on: boolean,
): ReadonlySet<string> {
  if (ids.has(id) === on) return ids;
  const next = new Set(ids);
  if (on) next.add(id);
  else next.delete(id);
  return next;
}

export function useProjectSettings() {
  const [project, setProject] = useState<Project | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [titleDraft, setTitleDraft] = useState<string | null>(null);
  // 保存できなかった題の作品の集まり。別の作品の遅い知らせで、今の作品の表示を変えない。
  const [titleUnsavedIds, setTitleUnsavedIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  // 焦点が入った時の作品と題。空のまま離れた（画面を閉じた）時に戻す先。
  const titleAtFocus = useRef<{ projectId: string; title: string } | null>(
    null,
  );
  // 画面を閉じる時は入力欄が blur なしに消えるので、今の下書きを ref でも持つ（null は下書きなし）。
  const titleDraftRef = useRef<string | null>(null);
  // まだ保存が確定していない AI 使用方針の変更。表示は保存値の上に重ねる。
  const [unsavedPolicy, setUnsavedPolicy] = useState<AiPolicyChange | null>(
    null,
  );
  const policyOperation = useRef(0);
  // 執筆言語の変更の順番。読込の間に後の変更が出たら、前の変更は適用しない。
  const languageRequest = useRef(0);

  const currentProjectId = useCurrentProjectId();

  // 個別に読んだ方針を表示へ写す。一覧の控えの版が新しければ、そちらを使う。
  const readPolicy = useCallback(async (projectId: string) => {
    const row = await getProject(projectId);
    const listed = useProjectStore
      .getState()
      .projects?.find((p) => p.id === projectId);
    return row &&
      listed &&
      isNewerProjectVersion(listed.updatedAt, row.updatedAt)
      ? { ...row, aiPolicy: listed.aiPolicy, updatedAt: listed.updatedAt }
      : row;
  }, []);

  useEffect(() => {
    let cancelled = false;
    setIsLoading(true);
    setTitleDraft(null);
    titleDraftRef.current = null;
    setTitleUnsavedIds((prev) => withId(prev, currentProjectId, false));
    setUnsavedPolicy(null);
    policyOperation.current += 1;
    readPolicy(currentProjectId).then((p) => {
      if (!cancelled && p) {
        // 反映の直前に、一覧から新しい版が入っていれば残す。
        setProject((prev) =>
          prev &&
          prev.id === p.id &&
          isNewerProjectVersion(prev.updatedAt, p.updatedAt)
            ? prev
            : p,
        );
      }
      if (!cancelled) setIsLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [currentProjectId, readPolicy]);

  // ほかの窓の保存で作品の一覧が読み直されたら、方針の表示もそろえる。
  useEffect(
    () =>
      useProjectStore.subscribe?.((state, previous) => {
        if (state.projects === previous.projects) return;
        const row = state.projects.find((p) => p.id === currentProjectId);
        if (!row) return;
        setProject((prev) =>
          prev &&
          prev.id === row.id &&
          isNewerProjectVersion(row.updatedAt, prev.updatedAt)
            ? { ...prev, aiPolicy: row.aiPolicy, updatedAt: row.updatedAt }
            : prev,
        );
      }),
    [currentProjectId],
  );

  // 題の保存の予約。確定したら表示を進め、失敗したらその作品の「未保存」を出す。
  const saveTitle = useCallback(
    (projectId: string, value: string, onPersist?: () => void) =>
      scheduleProjectMetadataWrite({
        projectId,
        field: "title",
        value,
        onPersist: () => {
          setProject((prev) =>
            prev?.id === projectId ? { ...prev, title: value } : prev,
          );
          setTitleUnsavedIds((prev) => withId(prev, projectId, false));
          onPersist?.();
        },
        onFailure: () =>
          setTitleUnsavedIds((prev) => withId(prev, projectId, true)),
      }),
    [],
  );

  // 空のまま離れた時、または画面を閉じた時に、焦点が入った時の題を予約する。
  // blur と後始末の両方から呼ばれるので、一度戻したら二度目は何もしない。
  const settleEmptyTitle = useCallback(() => {
    const focus = titleAtFocus.current;
    if (!focus?.title || titleDraftRef.current !== "") return;
    // 静止中は予約できないので、戻し先は残す（後で閉じる時にもう一度試す）。
    if (!canScheduleQuiescenceMutation()) return;
    titleAtFocus.current = null;
    titleDraftRef.current = focus.title;
    setTitleDraft(focus.title);
    saveTitle(focus.projectId, focus.title);
  }, [saveTitle]);

  // 画面を閉じると入力欄は blur を出さずに消えるので、後始末でも戻す。
  useEffect(() => () => settleEmptyTitle(), [settleEmptyTitle]);

  const updateField = useCallback(
    (
      field: ProjectMetadataField,
      value: string | null,
      /** DB 書込 (debounce) 確定後に発火。言語切替後の index status 再取得用。 */
      onPersist?: () => void,
    ) => {
      if (!canScheduleQuiescenceMutation()) return;
      if (field === "title") {
        // 空欄も下書きとして表示し、保存が確定した時だけ project.title を進める。
        setTitleDraft(value ?? "");
        titleDraftRef.current = value ?? "";
        if (!value) return;
        saveTitle(currentProjectId, value, onPersist);
        return;
      }
      const apply = () => {
        const previousValue = project?.[field] ?? null;
        setProject((prev) => (prev ? { ...prev, [field]: value } : prev));

        // 執筆言語が変わったら loadProject と同じ reconcile を即時に行う:
        // <html lang> (S1) 更新 + settings cache の言語デフォルト再適用
        // (applyProjectLanguage)。これをしないと en の書体/行間/スマートクォート等が
        // project 再読込まで ja のまま残る。
        if (field === "language" && value) {
          document.documentElement.lang = value;
          useSettingsStore.getState().applyProjectLanguage(value);
        }

        scheduleProjectMetadataWrite({
          projectId: currentProjectId,
          field,
          value,
          // DB 書込後 (Rust の project_language JOIN が新言語を返す) に発火。
          onPersist,
          // A timer-triggered write is not allowed to leave an optimistic value
          // looking persisted after Native OCC or disk failure. Strict
          // quiescence still retains the patch for lifecycle recovery.
          onFailure: () => {
            setProject((prev) =>
              prev && prev[field] === value
                ? { ...prev, [field]: previousValue }
                : prev,
            );
          },
        });
      };
      if (field !== "language") {
        apply();
        return;
      }
      // 言語の変更は、後から出した変更で置き換える（読込の間に戻した場合を含む）。
      const request = ++languageRequest.current;
      if (value !== "en") {
        apply();
        return;
      }
      // 英語は指示文を先に読み、読めてから適用する。読めなければ言語は変えない（D4）。
      // 読込の間に作品が替わった時は、別の作品へは適用せず知らせる。
      const projectAtRequest = currentProjectId;
      void loadRegisteredEnglishPrompts().then(
        () => {
          if (request !== languageRequest.current) return;
          if (!canScheduleQuiescenceMutation()) return;
          if (
            useProjectStore.getState().currentProjectId !== projectAtRequest
          ) {
            toast.error(i18next.t("chat.projectLanguageChangeInterrupted"));
            return;
          }
          apply();
        },
        () => {
          if (request !== languageRequest.current) return;
          toast.error(i18next.t("chat.englishPromptsLanguageNotApplied"));
        },
      );
    },
    [currentProjectId, project, saveTitle],
  );

  const updateAiPolicy = useCallback(
    (change: AiPolicyChange) => {
      if (!canScheduleQuiescenceMutation()) return;
      const operation = ++policyOperation.current;
      setUnsavedPolicy((prev) => ({ ...prev, ...change }));
      // 成否が決まったら、重ねていた表示をやめて保存値を読み直す。
      const showStored = () => {
        void readPolicy(currentProjectId)
          .then((stored) => {
            if (operation !== policyOperation.current || !stored) return;
            setProject((prev) =>
              prev && !isNewerProjectVersion(prev.updatedAt, stored.updatedAt)
                ? {
                    ...prev,
                    aiPolicy: stored.aiPolicy,
                    updatedAt: stored.updatedAt,
                  }
                : prev,
            );
            setUnsavedPolicy(null);
          })
          .catch(() => {
            // 読めない時は、保存前の保存値の表示に戻す。
            if (operation === policyOperation.current) setUnsavedPolicy(null);
          });
      };
      scheduleAiPolicyChange({
        projectId: currentProjectId,
        change,
        seen: project?.updatedAt ?? "",
        onPersist: showStored,
        onFailure: showStored,
      });
    },
    [currentProjectId, project?.updatedAt, readPolicy],
  );

  const shownProject = useMemo(
    () =>
      project && unsavedPolicy
        ? {
            ...project,
            aiPolicy: applyAiPolicyChange(project.aiPolicy, unsavedPolicy),
          }
        : project,
    [project, unsavedPolicy],
  );

  return {
    project: shownProject,
    isLoading,
    updateField,
    updateAiPolicy,
    titleDraft: titleDraft ?? project?.title ?? "",
    titleUnsaved: titleUnsavedIds.has(currentProjectId),
    onTitleFocus() {
      // 編集途中の題が先に保存されても、空欄から戻す先は変えない。
      titleAtFocus.current = {
        projectId: currentProjectId,
        title: project?.title ?? "",
      };
    },
    onTitleBlur() {
      settleEmptyTitle();
    },
  };
}
