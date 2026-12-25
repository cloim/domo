import type { BenefitPayment, MissedBenefit, PaymentMethod } from "@domo/core";
import { BadgePercent } from "lucide-react";
import { benefitWord, missedText, useCardRecommendations } from "../../lib/benefits.ts";
import { formatWon } from "../../lib/format.ts";

/** 저장한 기록을 열었을 때 다른 카드로 냈다면 받을 수 있었을 혜택을 알려준다. 목표 실적을 채운 결제는 취소선을 긋고 이유를 적는다. */
export function MissedTip({ missed }: { missed: MissedBenefit }) {
  return (
    <div className={`card-tip${missed.forTarget ? " is-target" : ""}`}>
      <BadgePercent size={18} aria-hidden="true" />
      <span className="num">
        {missed.forTarget ? <s>{missedText(missed)}</s> : missedText(missed)}
        <small>{missed.forTarget ? "월 목표 실적을 채우는 결제라 놓친 혜택에서 뺐어요" : missed.rule.name}</small>
      </span>
    </div>
  );
}

/** 기록 입력 중에 혜택이 가장 큰 카드를 알려준다. paid 는 이미 결제한 건(알림 등록)이라 바꾸기 대신 결과만 보여준다. */
export function CardTip({ payment, method, paid, onPick }: { payment: BenefitPayment; method: PaymentMethod | undefined; paid: boolean; onPick: (id: string) => void }) {
  const ranking = useCardRecommendations(payment);
  const best = ranking?.[0];
  const current = ranking?.find((r) => r.method.id === method?.id);
  if (!best) return null;
  const mine = current?.amount ?? 0;

  let text: string;
  let pick = !paid && best.method.id !== method?.id;
  if (best.amount > 0 && best.amount > mine) {
    // 혜택을 등록하지 않은 카드로 고른 상태에서는 차액을 알 수 없어 예상 혜택만 말한다.
    text = `${best.method.name} ${paid ? "썼다면" : "쓰면"} 약 ${formatWon(best.amount)}원 ${best.rule ? benefitWord(best.rule) : ""}`;
  } else if (mine > 0) {
    text = `이 카드로 약 ${formatWon(mine)}원 ${current?.rule ? benefitWord(current.rule) : ""}${paid ? "" : ", 가장 유리해요"}`;
    pick = false;
  } else if (!paid && best.next) {
    text = `받을 혜택이 없어요. ${best.method.name} 실적이 ${formatWon(best.next.remaining)}원 남았어요`;
  } else return null;

  return (
    <div className="card-tip" role="status">
      <BadgePercent size={18} aria-hidden="true" />
      <span className="num">{text}</span>
      {pick && <button type="button" className="btn btn-ghost btn-sm" onClick={() => onPick(best.method.id)}>이 카드로</button>}
    </div>
  );
}
