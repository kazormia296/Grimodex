import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  authorOrderEndKey,
  parseAuthorOrderEndKey,
} from "./chronicleAuthorOrderModel";
import type { AuthorOrderRow } from "@/lib/chronicleAuthorOrders";
import type { ChronicleAuthorOrdersState } from "./useChronicleAuthorOrders";

export interface AuthorOrderOption {
  key: string;
  label: string;
}

interface ChronicleAuthorOrderFormProps {
  options: readonly AuthorOrderOption[];
  orders: readonly AuthorOrderRow[] | null;
  disabled: boolean;
  onAdd: ChronicleAuthorOrdersState["add"];
}

export function ChronicleAuthorOrderForm({
  options,
  orders,
  disabled,
  onAdd,
}: ChronicleAuthorOrderFormProps) {
  const { t } = useTranslation();
  const [before, setBefore] = useState("");
  const [after, setAfter] = useState("");

  const beforeKey = options.some(({ key }) => key === before) ? before : "";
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

  const submit = async () => {
    const from = parseAuthorOrderEndKey(beforeKey);
    const to = parseAuthorOrderEndKey(afterKey);
    if (!from || !to) return;
    if (await onAdd(from, to)) {
      setBefore("");
      setAfter("");
    }
  };

  const select = (
    label: string,
    value: string,
    onChange: (value: string) => void,
    rows: readonly AuthorOrderOption[],
    testId: string,
  ) => (
    <label className="flex min-w-0 items-center gap-1">
      <span className="flex-none text-muted-foreground">{label}</span>
      <select
        data-testid={testId}
        value={value}
        disabled={disabled}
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
        disabled={disabled || !beforeKey || !afterKey}
        onClick={() => void submit()}
        className="rounded border border-border px-2 py-1 hover:bg-accent disabled:opacity-50"
      >
        {t("chronicle.authorOrder.add")}
      </button>
    </div>
  );
}
