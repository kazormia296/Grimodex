import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  parseAuthorOrderEndKey,
  authorOrderEndKey,
  authorOrderEndId,
} from "./chronicleAuthorOrderModel";
import { ensureChronicleAuthorOrderTranslations } from "./chronicleAuthorOrderTranslations";
import type {
  AuthorOrderEnd,
  AuthorOrderRow,
} from "@/lib/chronicleAuthorOrders";
import type { ChronicleAuthorOrdersState } from "./useChronicleAuthorOrders";

ensureChronicleAuthorOrderTranslations();

interface TitledRow {
  id: string;
  title: string | null;
}

interface ChronicleAuthorOrdersProps {
  state: ChronicleAuthorOrdersState;
  /** 端に選べる出来事（年表の並び順）。 */
  events: readonly TitledRow[];
  /** 端に選べる場面（読む順。ゴミ箱の場面は含めない）。 */
  scenes: readonly TitledRow[];
  /** 一覧の表示に使う場面の題（ゴミ箱の場面も含む）。 */
  sceneTitles: ReadonlyMap<string, string | null>;
  /** 段組みで輪や日付との食い違いになった登録の id。 */
  conflictIds: ReadonlySet<string>;
  disabled: boolean;
}

export function ChronicleAuthorOrders({
  state,
  events,
  scenes,
  sceneTitles,
  conflictIds,
  disabled,
}: ChronicleAuthorOrdersProps) {
  const { t } = useTranslation();
  const [before, setBefore] = useState("");
  const [after, setAfter] = useState("");
  const { orders, loadFailed, busy } = state;

  const eventTitles = new Map(events.map(({ id, title }) => [id, title]));
  const eventLabel = (title: string | null | undefined) =>
    title || t("chronicle.untitled", "無題のイベント");
  const sceneLabel = (title: string | null | undefined) =>
    t("chronicle.extract.scene", "場面：{{title}}", {
      title: title || t("chronicle.untitledScene", "無題のシーン"),
    });
  const endLabel = (order: AuthorOrderRow, side: "before" | "after") => {
    const end = order[side];
    const id = authorOrderEndId(end);
    const missing = order.seen[side] === null;
    if (end.kind === "scene") {
      return missing
        ? t("chronicle.authorOrder.missingScene")
        : sceneLabel(sceneTitles.get(id));
    }
    return missing
      ? t("chronicle.authorOrder.missingEvent")
      : eventLabel(eventTitles.get(id));
  };

  const options = [
    ...events.map(({ id, title }) => ({
      key: authorOrderEndKey({ kind: "event", eventId: id }),
      label: eventLabel(title),
    })),
    ...scenes.map(({ id, title }) => ({
      key: authorOrderEndKey({ kind: "scene", sceneId: id }),
      label: sceneLabel(title),
    })),
  ];
  const known = new Set(options.map(({ key }) => key));
  const beforeKey = known.has(before) ? before : "";
  // 同じ端どうしと、登録済みの組は候補に出さない（原因の欄と同じ）。逆向きは登録できる。
  const taken = new Set(
    (orders ?? [])
      .filter((order) => authorOrderEndKey(order.before) === beforeKey)
      .map((order) => authorOrderEndKey(order.after)),
  );
  const afterOptions = options.filter(
    ({ key }) => key !== beforeKey && !taken.has(key),
  );
  const afterKey = afterOptions.some(({ key }) => key === after) ? after : "";
  const locked = disabled || busy || orders === null;

  const submit = async () => {
    const from: AuthorOrderEnd | null = parseAuthorOrderEndKey(beforeKey);
    const to = parseAuthorOrderEndKey(afterKey);
    if (!from || !to) return;
    if (await state.add(from, to)) {
      setBefore("");
      setAfter("");
    }
  };

  const select = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    rows: typeof options,
    testId: string,
  ) => (
    <label className="flex min-w-0 items-center gap-1">
      <span className="flex-none text-muted-foreground">{label}</span>
      <select
        data-testid={testId}
        value={value}
        disabled={locked}
        onChange={(event) => onChange(event.target.value)}
        className="min-w-0 max-w-52 rounded border border-border bg-card px-1 py-1 disabled:opacity-50"
      >
        <option value="">{t("chronicle.authorOrder.select")}</option>
        {rows.map(({ key, label: text }) => (
          <option key={key} value={key}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <section
      data-testid="chronicle-author-orders"
      className="max-h-[40%] flex-none overflow-y-auto border-t border-border p-3 text-xs"
    >
      <h3 className="mb-2 font-medium text-muted-foreground">
        {t("chronicle.authorOrder.title")}
      </h3>
      {loadFailed ? (
        <div role="alert" className="mb-2 flex items-center gap-2">
          <span>
            {t("chronicle.loadFailed", "年表を読み込めませんでした。")}
          </span>
          <button
            type="button"
            onClick={state.retry}
            className="rounded border border-border px-2 py-0.5 hover:bg-accent"
          >
            {t("common.retry", "再試行")}
          </button>
        </div>
      ) : orders?.length === 0 ? (
        <p className="mb-2 text-muted-foreground">
          {t("chronicle.authorOrder.empty")}
        </p>
      ) : null}
      <ul className="mb-2 space-y-1">
        {(orders ?? []).map((order) => {
          const from = endLabel(order, "before");
          const to = endLabel(order, "after");
          return (
            <li
              key={order.orderId}
              data-testid={`author-order-${order.orderId}`}
              className="flex min-w-0 items-center gap-2"
            >
              <span className="min-w-0 truncate" title={from}>
                {from}
              </span>
              <span aria-hidden="true">→</span>
              <span className="min-w-0 truncate" title={to}>
                {to}
              </span>
              {conflictIds.has(order.orderId) && (
                <span className="flex-none rounded bg-amber-500/15 px-1 text-amber-700 dark:text-amber-300">
                  {t("chronicle.authorOrder.conflict")}
                </span>
              )}
              <button
                type="button"
                disabled={disabled || busy}
                aria-label={t("chronicle.authorOrder.removeLabel", {
                  before: from,
                  after: to,
                })}
                onClick={() => void state.remove(order)}
                className="ml-auto flex-none rounded border border-border px-2 py-0.5 hover:bg-accent disabled:opacity-50"
              >
                {t("chronicle.authorOrder.remove")}
              </button>
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap items-center gap-2">
        {select(
          t("chronicle.authorOrder.before"),
          beforeKey,
          setBefore,
          options,
          "author-order-before",
        )}
        <span aria-hidden="true">→</span>
        {select(
          t("chronicle.authorOrder.after"),
          afterKey,
          setAfter,
          afterOptions,
          "author-order-after",
        )}
        <button
          type="button"
          data-testid="author-order-add"
          disabled={locked || !beforeKey || !afterKey}
          onClick={() => void submit()}
          className="rounded border border-border px-2 py-1 hover:bg-accent disabled:opacity-50"
        >
          {t("chronicle.authorOrder.add")}
        </button>
      </div>
    </section>
  );
}
