/**
 * Mastra の開始要求の system を、提供元ごとに従来経路が送る中身と同じにする。
 *
 * Main は先頭の system 一つだけを受ける（instructions）。先頭の後ろの system（前の会話の
 * 題名と番号の行）は、次のどちらかで送る。
 * - 本文（instructions）へ改行でつなぐ。従来経路が別の system の行のまま送る提供元と、
 *   区画の無い Anthropic の従来経路（全部の system を改行でつないで 1 本にする）に合う。
 * - 区画（キャッシュ）の末尾へ回す。区画で本文を捨てる提供元（Anthropic、OpenRouter の Claude）は、
 *   区画の後ろの、キャッシュの印が無い 1 つの塊として送る。
 *
 * 本文（fallbackSystem）は常に全文にする。Main は区画が使えない時（予算・切替え）に本文を送るため。
 */

/**
 * Anthropic で区画がある時に、前の会話の行を区画の後ろへ送るかどうか。
 * false にすると、区画の時は行を送らない。切り替えはこの 1 か所だけ。
 */
export const MASTRA_ANTHROPIC_SENDS_REFERENCE_UNDER_CACHE = true;

/** 区画による system の送り方を選ぶ条件。`selectsCacheSystemDelivery`（electron/shared）と同じ規則。 */
export function sendsCacheSystemDelivery(route: {
  readonly provider: string;
  readonly model: string | null;
  readonly apiVariant: string | null;
}): boolean {
  if (
    route.apiVariant === "responses" &&
    ["openai", "openai-compatible", "openrouter", "sakana"].includes(
      route.provider,
    )
  ) {
    return false;
  }
  return (
    route.provider === "anthropic" ||
    (route.provider === "openrouter" && (route.model ?? "").includes("claude"))
  );
}

export interface MastraStartSystemInput<
  M extends { readonly role: string; readonly content: string },
> {
  readonly route: {
    readonly provider: string;
    readonly model: string | null;
    readonly apiVariant: string | null;
  };
  /** 先頭は system（prompt。空の時も空の行を置く）。後ろの system は前の会話の行。 */
  readonly messages: readonly M[];
  readonly systemCacheSegments: readonly string[] | null;
  readonly systemVolatileTail: string | null;
  /** 先頭に system が無い要求は、変えずに通す（呼出し側の既存の値）。 */
  readonly fallbackSystem: string;
}

export interface MastraStartSystemWire<M> {
  /** 先頭の system 一つと、user／assistant の行。 */
  readonly messages: M[];
  /** Main が予算に数える文。先頭の system と同じ文。 */
  readonly fallbackSystem: string;
  readonly systemVolatileTail: string | null;
}

export function mastraStartSystemWire<
  M extends { readonly role: string; readonly content: string },
>(
  input: MastraStartSystemInput<M>,
  keepsReferenceUnderCache = MASTRA_ANTHROPIC_SENDS_REFERENCE_UNDER_CACHE,
): MastraStartSystemWire<M> {
  const [head, ...rest] = input.messages;
  if (head?.role !== "system") {
    return {
      messages: [...input.messages],
      fallbackSystem: input.fallbackSystem,
      systemVolatileTail: input.systemVolatileTail,
    };
  }
  const references = rest
    .filter((message) => message.role === "system")
    .map((message) => message.content);
  const others = rest.filter((message) => message.role !== "system");
  // 従来経路は、空の prompt の行を送らない（Main 向けの空の先頭は、文に入れない）。
  const parts =
    head.content === "" ? references : [head.content, ...references];
  const fallbackSystem = parts.join("\n");

  const cacheActive =
    sendsCacheSystemDelivery(input.route) &&
    (input.systemCacheSegments ?? []).some((segment) => segment !== "");
  const moveReferences =
    cacheActive &&
    references.length > 0 &&
    (input.route.provider !== "anthropic" || keepsReferenceUnderCache);
  const systemVolatileTail = moveReferences
    ? [input.systemVolatileTail ?? "", references.join("\n")]
        .filter((part) => part !== "")
        .join("\n")
    : input.systemVolatileTail;

  return {
    messages: [{ ...head, content: fallbackSystem }, ...others],
    fallbackSystem,
    systemVolatileTail: systemVolatileTail || null,
  };
}
