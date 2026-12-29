import type { BenefitPayment, MissedBenefit, PaymentMethod } from "@domo/core";
import { BadgePercent } from "lucide-react";
import { benefitWord, comparisonReason, missedText, useCardRecommendations } from "../../lib/benefits.ts";
import { formatWon } from "../../lib/format.ts";

/** 저장한 기록을 열었을 때 다른 카드로 냈다면 받을 수 있었을 혜택을 알려준다. 목표 실적을 채운 결제는 취소선을 긋고 이유를 적는다. */
export function MissedTip({ missed, methodName }: { missed: MissedBenefit; methodName: string }) {
  return (
    <div className={`card-tip${missed.forTarget ? " is-target" : ""}`}>
      <BadgePercent size={18} aria-hidden="true" />
      <span className="num">
        {missed.forTarget ? <s>{missedText(missed)}</s> : missedText(missed)}
        <small>{comparisonReason(methodName, missed.restriction, missed.rule)}</small>
        {missed.forTarget && <small>월 목표 실적을 채우는 결제라 놓친 혜택에서 뺐어요</small>}
      </span>
    </div>
  );
}

/** 선택한 카드보다 유리한 경우에만 차액을 보여준다. 알림으로 등록하는 결제는 바꿀 수 없다. */
export function CardTip({ payment, method, paid, onPick }: { payment: BenefitPayment; method: PaymentMethod | undefined; paid: boolean; onPick: (id: string) => void }) {
  const ranking = useCardRecommendations(payment);
  const best = ranking?.[0];
  const current = ranking?.find((r) => r.method.id === method?.id);
  if (!best || !best.rule || (method?.type === "card" && !current) || (paid && !method)) return null;
  const mine = current?.amount ?? 0;
  const gain = best.amount - mine;
  if (gain <= 0) return null;
  const text = `${best.method.name} ${paid ? "썼다면" : "쓰면"} 약 ${formatWon(gain)}원 ${mine > 0 ? "더 " : ""}${benefitWord(best.rule)}`;

  return (
    <div className="card-tip" role="status">
      <BadgePercent size={18} aria-hidden="true" />
      <span className="num">{text}<small>{comparisonReason(method?.name ?? "", current?.restriction, best.rule)}</small></span>
      {!paid && <button type="button" className="btn btn-ghost btn-sm" onClick={() => onPick(best.method.id)}>이 카드로</button>}
    </div>
  );
}
