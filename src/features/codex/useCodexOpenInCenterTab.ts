import { useCenterBodyClaimed } from "@/features/editor/centerBodyClaims";
import { useTabStore, type TabEntry } from "@/features/editor/tabStore";

export function useCodexOpenInCenterTab(entryId: string | undefined) {
  const tab = useTabStore(({ tabs, secondaryTabs }) => {
    if (!entryId) return undefined;
    const matches = (tab: TabEntry) =>
      tab.contentType === "codex" && tab.nodeId === entryId;
    return tabs.find(matches) ?? secondaryTabs.find(matches);
  });
  // The tab can leave the store before its closing save releases the claim.
  const claimed = useCenterBodyClaimed("codex", entryId ?? "");
  return { tab, claimed };
}
