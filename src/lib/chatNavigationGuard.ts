type ChatNavigationBlocker = () => boolean;

type SceneTransitionBlocker = (
  operation: "select" | "create" | "navigate",
) => boolean;

let blocker: ChatNavigationBlocker | null = null;
let sceneTransitionBlocker: SceneTransitionBlocker | null = null;
let moveBlocker: ChatNavigationBlocker | null = null;

export function setChatTreeMoveBlocker(next: ChatNavigationBlocker): void {
  moveBlocker = next;
}
let activeTreeNavigationToken: symbol | null = null;
let activeAnchorDeletionToken: symbol | null = null;
const activeChatAdmissionTokens = new Set<symbol>();

export interface ChatNavigationLease {
  release(): void;
}

export class ChatAnchorDeletionBlockedError extends Error {
  constructor() {
    super(
      "Cannot delete a Chat scope anchor while a Chat turn owns persistence authority.",
    );
    this.name = "ChatAnchorDeletionBlockedError";
  }
}

/**
 * Leaf registration keeps Tree/Editor navigation independent from the Chat
 * Store module while still letting Chat own its turn-persistence authority.
 */
export function setChatNavigationBlocker(
  next: ChatNavigationBlocker | null,
): void {
  blocker = next;
}

/** 場面の選択は木の作成や削除と区別する。 */
export function setChatSceneTransitionBlocker(
  next: SceneTransitionBlocker | null,
): void {
  sceneTransitionBlocker = next;
}

export function isChatNavigationBlocked(): boolean {
  return activeChatAdmissionTokens.size > 0 || (blocker?.() ?? false);
}

/**
 * Scene selection leaves accepted turns running at their captured destinations.
 * Admission and anchor deletion still exclude half-published authorities.
 */
export function isChatSceneTransitionBlocked(): boolean {
  return (
    activeChatAdmissionTokens.size > 0 ||
    activeAnchorDeletionToken !== null ||
    (sceneTransitionBlocker?.("select") ?? false)
  );
}

function acquireTreeNavigationLease(
  operation: "navigate" | "create" | "move",
): ChatNavigationLease | null {
  if (
    activeTreeNavigationToken !== null ||
    activeAnchorDeletionToken !== null ||
    activeChatAdmissionTokens.size > 0 ||
    (operation === "move"
      ? moveBlocker?.()
      : sceneTransitionBlocker?.(operation)) ||
    (operation === "navigate" && blocker?.())
  ) {
    return null;
  }
  const token = Symbol("tree-navigation");
  activeTreeNavigationToken = token;
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      if (activeTreeNavigationToken === token) {
        activeTreeNavigationToken = null;
      }
    },
  };
}

/**
 * Atomically reserves Tree navigation before its first async persistence step.
 * Chat owns the blocker callback; a preflight admission token closes the small
 * gap before Chat publishes `isStreaming`.
 */
export function tryAcquireTreeNavigationLease(): ChatNavigationLease | null {
  return acquireTreeNavigationLease("navigate");
}

/** 移動では表示中の場面も会話の保存先も替えない。 */
export function tryAcquireTreeMoveLease(): ChatNavigationLease | null {
  return acquireTreeNavigationLease("move");
}

/**
 * Non-destructive creation may become the next active Scene after transport
 * admission. Captured Chat authority isolates and persists the running turn;
 * destructive Tree operations continue to use the stricter lease above.
 */
export function tryAcquireTreeCreationLease(): ChatNavigationLease | null {
  return acquireTreeNavigationLease("create");
}

/**
 * Synchronous Chat send admission. Callers release this when transport
 * acceptance publishes the turn; the fallback release covers rejected
 * preflight. This closes the race without disabling accepted-turn Scene
 * isolation.
 */
export function tryAcquireChatTurnAdmissionLease(): ChatNavigationLease | null {
  if (
    activeTreeNavigationToken !== null ||
    activeAnchorDeletionToken !== null
  ) {
    return null;
  }
  const token = Symbol("chat-turn-admission");
  activeChatAdmissionTokens.add(token);
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      activeChatAdmissionTokens.delete(token);
    },
  };
}

/**
 * Reserves a Codex/Snippet anchor delete through its durable write and
 * synchronous Chat scope reconciliation. The Chat blocker includes streaming
 * and unresolved completed-turn persistence; the admission tokens close its
 * preflight publication gap.
 */
export function tryAcquireChatAnchorDeletionLease(): ChatNavigationLease | null {
  if (
    activeAnchorDeletionToken !== null ||
    activeChatAdmissionTokens.size > 0 ||
    isChatNavigationBlocked()
  ) {
    return null;
  }
  const token = Symbol("chat-anchor-deletion");
  activeAnchorDeletionToken = token;
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      if (activeAnchorDeletionToken === token) {
        activeAnchorDeletionToken = null;
      }
    },
  };
}

/** Chat scope/session admission uses this while a Tree mutation is in flight. */
export function isTreeNavigationLeaseActive(): boolean {
  return activeTreeNavigationToken !== null;
}

export function __resetChatNavigationGuardForTests(): void {
  blocker = null;
  sceneTransitionBlocker = null;
  moveBlocker = null;
  activeTreeNavigationToken = null;
  activeAnchorDeletionToken = null;
  activeChatAdmissionTokens.clear();
}
