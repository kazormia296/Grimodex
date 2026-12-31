import { aiAuditContextForOperation } from "@/features/ai-audit/projectScope";
import { recordAiUsage } from "@/features/ai-usage/recordAiUsage";
import { sendChatMessageWithThinking } from "@/features/chat/chatApi";
import { getProject } from "@/features/project/api";
import { ensurePromptsForLanguage, getPromptCatalog } from "@/prompts";
import {
  applyClassifications,
  type WriteOutcome,
} from "./applyClassifications";
import {
  readClassificationList,
  type ClassificationList,
} from "./relationClassifyData";
import {
  captureScope,
  destination,
  sameDestination,
  watchClassification,
  type Destination,
} from "./relationClassifyGuard";
export type { ClassifiedGroup } from "./applyClassifications";

export class ConfirmationError extends Error {}
class DispatchBlocked extends Error {}
const cancellationReason = "relation-classify-dispatch-blocked";

export interface Preview {
  relationNames: string[];
  existingCategories: string[];
  excluded: number;
  deferred: number;
  route: Destination;
  triedNames: ReadonlySet<string>;
}
interface Request {
  projectId: string;
  preview: Preview;
  omitNames: ReadonlySet<string>;
  omitCategories: ReadonlySet<string>;
  isOpen: () => boolean;
}
export type Outcome =
  | WriteOutcome
  | { kind: "confirmationFailed" }
  | {
      kind: "changed";
      preview: Preview;
      namesChanged: boolean;
      routeChanged: boolean;
    };

async function prepare(projectId: string, triedNames: ReadonlySet<string>) {
  let list: ClassificationList;
  try {
    list = await readClassificationList(projectId, triedNames);
  } catch {
    throw new ConfirmationError();
  }
  const {
    relationNames,
    existingCategories,
    excluded,
    excludedCategories,
    unnamedRelations,
    deferred,
  } = list;
  const preview: Preview = {
    relationNames,
    existingCategories,
    deferred,
    triedNames,
    route: destination(),
    excluded: [
      ...Object.values(excluded),
      ...Object.values(excludedCategories),
    ].reduce((a, b) => a + b, unnamedRelations),
  };
  return { list, preview };
}

export async function previewRelations(
  projectId: string,
  triedNames: ReadonlySet<string>,
) {
  return (await prepare(projectId, new Set(triedNames))).preview;
}

function compare(before: Preview, preview: Preview) {
  const equal = (a: string[], b: string[]) =>
    a.length === b.length && a.every((name, i) => name === b[i]);
  return {
    kind: "changed" as const,
    preview,
    namesChanged:
      !equal(before.relationNames, preview.relationNames) ||
      !equal(before.existingCategories, preview.existingCategories),
    routeChanged: !sameDestination(before.route, preview.route),
  };
}

export async function classifyRelations({
  projectId,
  preview,
  omitNames,
  omitCategories,
  isOpen,
}: Request): Promise<Outcome> {
  const failed: Outcome = { kind: "failed", tried: [] };
  const stopped = { kind: "stopped" } as const;
  if (!isOpen()) return stopped;
  const snapshot = {
    ...preview,
    route: { ...preview.route },
    triedNames: new Set(preview.triedNames),
    relationNames: [...preview.relationNames],
    existingCategories: [...preview.existingCategories],
  };
  const sentNames = snapshot.relationNames.filter(
    (name) => !omitNames.has(name),
  );
  const existingCategories = snapshot.existingCategories.filter(
    (name) => !omitCategories.has(name),
  );
  if (!sentNames.length) return stopped;
  try {
    const scope = captureScope(projectId, isOpen);
    const watch = watchClassification(projectId);
    let before: ClassificationList;
    let text: string;
    try {
      const project = await getProject(projectId).catch(() => null);
      const lang = project?.language ?? "ja";
      await ensurePromptsForLanguage(lang);
      if (!scope.current()) return stopped;
      const fresh = await prepare(projectId, snapshot.triedNames);
      before = fresh.list;
      const change = compare(snapshot, fresh.preview);
      if (!scope.current()) return stopped;
      if (change.namesChanged || change.routeChanged) return change;
      if (scope.notifyBlock()) return stopped;
      const route = snapshot.route;
      const allow = () => {
        try {
          return (
            !watch.changed() &&
            scope.current() &&
            sameDestination(route, destination()) &&
            !scope.restricted()
          );
        } catch {
          return false;
        }
      };
      const content = getPromptCatalog(
        lang,
      ).codexRelationClassify.buildRelationClassifyPrompt({
        relationNames: sentNames,
        existingCategories,
      });
      const response = await sendChatMessageWithThinking(
        [{ role: "user", content }],
        {
          ...aiAuditContextForOperation(
            scope.authority,
            "codex_relation_classify",
          ),
          pathId: "codex_relation_classify",
          onResolvedRouteMetadata: () => {
            if (!allow()) throw new DispatchBlocked();
            return {};
          },
          ipcDispatchGuard: { allow, cancellationReason },
        },
        undefined,
        undefined,
        route.apiVariant,
        undefined,
        route.model,
        route.provider,
        route.endpointId,
        undefined,
        undefined,
        undefined,
        route.expectedOllamaEndpoint,
      );
      if (scope.sameProject())
        void recordAiUsage({
          surface: "codex_relation_classify",
          projectId,
          provider: route.provider,
          model: route.model,
          tokensIn: response.inputTokens,
          tokensOut: response.outputTokens,
        });
      text = response.text;
    } catch (error) {
      if (!scope.current()) return stopped;
      if (
        !(
          error instanceof DispatchBlocked ||
          (error instanceof Error && error.message === cancellationReason)
        )
      )
        throw error;
      if (scope.notifyBlock()) return stopped;
      const latest = await previewRelations(projectId, snapshot.triedNames);
      return scope.current() ? compare(snapshot, latest) : stopped;
    } finally {
      watch.stop();
    }
    try {
      return await applyClassifications(
        projectId,
        text,
        sentNames,
        before,
        scope.canWrite,
      );
    } catch {
      return scope.canWrite() ? failed : stopped;
    }
  } catch (error) {
    if (!isOpen()) return stopped;
    return error instanceof ConfirmationError
      ? { kind: "confirmationFailed" }
      : failed;
  }
}
