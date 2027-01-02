import type { ReactNode } from "react";
import type {
  AgentApprovalCard,
  AgentApprovalFieldChange,
  AgentApprovalParticipant,
  AgentApprovalRef,
  AgentApprovalTreeChange,
  AgentApprovalTreePosition,
} from "@/../electron/shared/agentApprovalWire";
import {
  fieldLabelKey,
  isCreateTool,
  refLabel,
  valueLines,
  withDetail,
  type Translate,
  type ValueContext,
} from "./agentApprovalCardModel";

const KEY = "chat.agentApproval";

/** 本文は切り詰めず、長い時は欄の中を流して読む。 */
function Value({ lines }: { lines: readonly string[] }) {
  return (
    <div className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2">
      {lines.map((line, index) => (
        <div key={index}>{line}</div>
      ))}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mt-2">
      <div className="text-xs font-medium text-muted-foreground">{title}</div>
      <div className="mt-0.5">{children}</div>
    </div>
  );
}

function Fields({
  fields,
  context,
  show,
}: {
  fields: readonly AgentApprovalFieldChange[];
  context: ValueContext;
  show: "both" | "before" | "after";
}) {
  const { t, toolName } = context;
  const renderFields = (items: readonly AgentApprovalFieldChange[]) =>
    items.map(({ field, before, after }) => (
      <Section key={field} title={t(fieldLabelKey(field, toolName))}>
        <div className={show === "both" ? "grid grid-cols-2 gap-2" : ""}>
          {show !== "after" && (
            <div data-testid={`approval-before-${field}`}>
              {show === "both" && (
                <div className="text-xs">{t(`${KEY}.before`)}</div>
              )}
              <Value lines={valueLines(field, before, context)} />
            </div>
          )}
          {show !== "before" && (
            <div data-testid={`approval-after-${field}`}>
              {show === "both" && (
                <div className="text-xs">{t(`${KEY}.after`)}</div>
              )}
              <Value lines={valueLines(field, after, context)} />
            </div>
          )}
        </div>
      </Section>
    ));
  if (show !== "both") return renderFields(fields);

  const group = (title: string, items: AgentApprovalFieldChange[]) =>
    items.length > 0 && (
      <section className="mt-3">
        <h4 className="font-medium">{title}</h4>
        {renderFields(items)}
      </section>
    );
  return (
    <>
      {group(
        t(`${KEY}.owner.protected`),
        fields.filter(({ owner }) => owner !== "ai"),
      )}
      {group(
        t(`${KEY}.owner.ai`),
        fields.filter(({ owner }) => owner === "ai"),
      )}
    </>
  );
}

function participantLine(
  { entry, role }: AgentApprovalParticipant,
  { t, lang }: ValueContext,
): string {
  const name = refLabel(entry, t);
  return role ? withDetail(name, role, lang) : name;
}

function Removals({
  card,
  context,
}: {
  card: Extract<AgentApprovalCard, { layout: "delete" }>;
  context: ValueContext;
}) {
  const { t } = context;
  const { participants, scenes, relations } = card.removals;
  const groups = [
    [
      "participants",
      participants.map((participant) => participantLine(participant, context)),
    ],
    ["scenes", scenes.map((scene) => refLabel(scene, t))],
    [
      "relations",
      relations.map(
        ({ cause, effect }) => `${refLabel(cause, t)} → ${refLabel(effect, t)}`,
      ),
    ],
  ] as const;
  const shown = groups.filter(([, lines]) => lines.length > 0);
  return (
    <div className="mt-3" data-testid="approval-removals">
      <div className="font-medium">{t(`${KEY}.removals.title`)}</div>
      {shown.length === 0 && <div>{t(`${KEY}.removals.none`)}</div>}
      {shown.map(([name, lines]) => (
        <Section key={name} title={t(`${KEY}.removals.${name}`)}>
          <Value lines={lines} />
        </Section>
      ))}
    </div>
  );
}

function positionText(position: AgentApprovalTreePosition, t: Translate) {
  return position.kind === "after"
    ? t(`${KEY}.tree.after`, { name: refLabel(position.sibling, t) })
    : t(`${KEY}.tree.${position.kind}`);
}

function TreeChange({
  change,
  context,
}: {
  change: AgentApprovalTreeChange;
  context: ValueContext;
}) {
  const { t, lang } = context;
  const parentName = (parent: AgentApprovalRef | null) =>
    parent ? refLabel(parent, t) : t(`${KEY}.tree.top`);
  const title = (value: string) => value || t("common.untitled");
  return (
    <li className="rounded border border-border p-2">
      <div className="font-medium">{t(`${KEY}.tree.${change.op}`)}</div>
      {change.op === "create" && (
        <>
          <div className="break-words">
            {withDetail(
              title(change.title),
              t(`${KEY}.nodeType.${change.nodeType}`),
              lang,
            )}
          </div>
          <div>
            {t(`${KEY}.tree.parent`)}: {parentName(change.parent)}
          </div>
          <div>
            {t(`${KEY}.tree.position`)}: {positionText(change.position, t)}
          </div>
          {change.synopsis !== null && (
            <Section title={t(`${KEY}.tree.synopsis`)}>
              <Value lines={[change.synopsis]} />
            </Section>
          )}
        </>
      )}
      {change.op === "move" && (
        <>
          <div className="break-words">{refLabel(change.node, t)}</div>
          <div>
            {t(`${KEY}.tree.parent`)}: {parentName(change.fromParent)} →{" "}
            {parentName(change.toParent)}
          </div>
          <div>
            {t(`${KEY}.tree.position`)}: {positionText(change.position, t)}
          </div>
        </>
      )}
      {change.op === "rename" && (
        <div className="break-words">
          {title(change.titleBefore)} → {title(change.titleAfter)}
        </div>
      )}
    </li>
  );
}

export function AgentApprovalCardBody({
  card,
  context,
}: {
  card: AgentApprovalCard;
  context: ValueContext;
}) {
  const { t } = context;
  const named = (key: string, ref: AgentApprovalRef) => (
    <div className="break-words">
      {t(`${KEY}.${key}`)}: {refLabel(ref, t)}
    </div>
  );
  switch (card.layout) {
    case "fields":
      return (
        <>
          {card.target ? (
            <div className="mt-1 break-words">{refLabel(card.target, t)}</div>
          ) : (
            <div className="mt-1 text-xs">{t(`${KEY}.newContent`)}</div>
          )}
          <Fields
            fields={card.fields}
            context={context}
            show={isCreateTool(card.toolName) ? "after" : "both"}
          />
        </>
      );
    case "delete":
      return (
        <>
          <div className="mt-1 break-words">{refLabel(card.target, t)}</div>
          <Fields fields={card.fields} context={context} show="before" />
          <Removals card={card} context={context} />
        </>
      );
    case "scene_link":
      return (
        <div className="mt-1">
          {named("link.scene", card.scene)}
          {named("link.event", card.event)}
          {card.kind && (
            <div className="text-xs">{t(`${KEY}.link.kind.${card.kind}`)}</div>
          )}
          <div className="mt-1">
            {t(
              `${KEY}.link.${card.toolName === "stamp_scene_event" ? "add" : "remove"}`,
            )}
          </div>
          <div className="text-xs">
            {t(`${KEY}.link.${card.linkedBefore ? "linked" : "notLinked"}`)}
          </div>
        </div>
      );
    case "event_relation":
      return (
        <div className="mt-1">
          {named("relation.cause", card.cause)}
          {named("relation.effect", card.effect)}
          <div className="mt-1">
            {t(
              `${KEY}.relation.${card.toolName === "add_event_relation" ? "add" : "remove"}`,
            )}
          </div>
          <div className="text-xs">
            {t(
              `${KEY}.relation.${card.relatedBefore ? "related" : "notRelated"}`,
            )}
          </div>
        </div>
      );
    case "participants":
      return (
        <>
          <div className="mt-1 break-words">{refLabel(card.event, t)}</div>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <div data-testid="approval-participants-before">
              <div className="text-xs">{t(`${KEY}.before`)}</div>
              <Value
                lines={
                  card.before.length
                    ? card.before.map((p) => participantLine(p, context))
                    : [t(`${KEY}.empty`)]
                }
              />
            </div>
            <div data-testid="approval-participants-after">
              <div className="text-xs">{t(`${KEY}.after`)}</div>
              <Value
                lines={
                  card.after.length
                    ? card.after.map((p) =>
                        p.retained
                          ? `${participantLine(p, context)} — ${t(`${KEY}.retained`)}`
                          : participantLine(p, context),
                      )
                    : [t(`${KEY}.empty`)]
                }
              />
            </div>
          </div>
        </>
      );
    case "tree":
      return (
        <ul className="mt-2 max-h-96 space-y-1 overflow-auto">
          {card.changes.map((change, index) => (
            <TreeChange key={index} change={change} context={context} />
          ))}
        </ul>
      );
  }
}
