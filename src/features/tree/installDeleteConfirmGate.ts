import { toast } from "sonner";
import i18next from "@/lib/i18n";
import {
  registerDeleteConfirmGate,
  type DeleteConfirmRequest,
} from "./deleteConfirmGate";

/**
 * 製品の起動で、削除の確認ゲートを登録する。
 *
 * 確認の本体は遅延 chunk（deleteRevealGate）にあり、読込に失敗したら削除しない（false）。
 * 利用者には、既存の削除の失敗の文言を出す。起動時の graph に入るのはこの口だけ。
 */
export function installDeleteConfirmGate(): void {
  registerDeleteConfirmGate((request: DeleteConfirmRequest) =>
    import("./deleteRevealGate").then(
      (m) => m.askDeleteConfirm(request),
      () => {
        toast.error(i18next.t("tree.errors.deleteFailed"));
        return false;
      },
    ),
  );
}
