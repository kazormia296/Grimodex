import { useGlobalHistoryStore } from "@/store/globalHistoryStore";

export function writeHistorySink() {
  const history = useGlobalHistoryStore.getState();
  return history.isReplaying ? history.duringMove : history;
}
