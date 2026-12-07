import RebindRuleSection, {
  type RebindRuleSectionProps,
} from "./RebindRuleSection";
import RememberRuleSection from "./RememberRuleSection";

/**
 * 確認画面の提案の詳細に出す、訂正の規則まわりの区画（結び先の選び直し・次からも覚える）。
 * 旗（既定で閉じる）の裏で開いた時だけ要るので、確認画面の本体は 1 つの遅延 chunk だけを持つ。
 */
export default function ProposalRuleSections(props: RebindRuleSectionProps) {
  return (
    <>
      <RebindRuleSection {...props} />
      <RememberRuleSection {...props} includeExclusion />
    </>
  );
}
