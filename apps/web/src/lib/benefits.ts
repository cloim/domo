import { benefitReport, hasBenefits, nowLocalDateTime, performanceRange, recommendCards, shiftMonth, type BenefitBlock, type BenefitPayment, type BenefitRule, type CardBenefitsDraft, type CardRecommendation, type MissedBenefit, type YearMonth } from "@domo/core";
import { useMemo } from "react";
import { useNaverStatements } from "./naverPoints.ts";
import { api } from "./api.ts";
import { formatWon } from "./format.ts";
import { useHousehold, useTransactions, type HouseholdData } from "./queries.ts";

/** 혜택은 전월 실적으로 정해지고 전월 실적은 전전월 실적에 따라 달라지므로 세 달의 기록을 함께 받는다. */
export function useBenefitTransactions(month: YearMonth, enabled = true, includePostingDays = false) {
  const range = useMemo(() => {
    const dates = performanceRange(month);
    // 다음 달 초에 매입된 건은 다음 달 승인과도 중복 검사를 한다.
    return includePostingDays ? { ...dates, end: shiftMonth(month, 1) + "-03" } : dates;
  }, [month, includePostingDays]);
  return useTransactions(range, enabled);
}

export const anyBenefits = (data: HouseholdData | undefined) => !!data?.paymentMethods.some((m) => !m.archived && hasBenefits(m));

/** 그 달에 받은 혜택과 놓친 혜택. 혜택을 등록한 카드가 없으면 기록을 더 받지 않고 report 는 null 이다. */
export function useBenefitReport(month: YearMonth) {
  const household = useHousehold();
  const data = household.data;
  const naver = useNaverStatements(data, month);
  const txs = useBenefitTransactions(month, anyBenefits(data), naver.active && !!naver.next);
  const links = useMemo(() => txs.data && naver.reconcile(txs.data), [txs.data, naver.reconcile]);
  const report = useMemo(
    () => (data && txs.data && anyBenefits(data) ? benefitReport({ month, naver: links, paymentMethods: data.paymentMethods, categories: data.categories, transactions: txs.data }) : null),
    [data, txs.data, month, links],
  );
  return { report, txs, naver, links };
}

/** 입력 중인 결제에 맞는 카드 순위. 기록을 아직 받지 못했으면 null */
export function useCardRecommendations(payment: BenefitPayment, includeFamily = false): CardRecommendation[] | null {
  const household = useHousehold();
  const month = (payment.occurredAt || nowLocalDateTime()).slice(0, 7) as YearMonth;
  const txs = useBenefitTransactions(month);
  const { amount, counterparty, memo, categoryId, occurredAt } = payment;
  return useMemo(() => {
    if (!household.data || !txs.data || !occurredAt || amount <= 0) return null;
    const { paymentMethods, categories, me } = household.data;
    return recommendCards({ payment: { amount, counterparty, memo, categoryId, occurredAt }, memberId: me.memberId, paymentMethods, categories, transactions: txs.data, includeFamily });
  }, [household.data, txs.data, amount, counterparty, memo, categoryId, occurredAt, includeFamily]);
}

export const benefitWord = (rule: Pick<BenefitRule, "kind">) => (rule.kind === "point" ? "적립" : "할인");

/** 놓친 혜택 한 줄. 이미 다른 혜택을 받은 건이면 차액이라 '더'를 붙인다. */
export const missedText = ({ better, gain, received, rule }: MissedBenefit) => `${better.name} 썼다면 ${formatWon(gain)}원 ${received > 0 ? "더 " : ""}${benefitWord(rule)}`;

/** 월 목표 실적을 채우려고 쓴 결제에 취소선과 함께 붙인다. */
export const TARGET_LABEL = "실적 채우는 중";

export const BLOCK_LABEL: Record<BenefitBlock, string> = {
  performance: "전월 실적 부족",
  minAmount: "최소 결제 금액 미달",
  count: "이용 횟수 소진",
  cap: "월 한도 소진",
};

export function comparisonReason(methodName: string, restriction: MissedBenefit["restriction"], betterRule: BenefitRule) {
  return restriction ? `${methodName} ${restriction.ruleName} ${BLOCK_LABEL[restriction.reason]}` : betterRule.name;
}

export function ruleSummary(rule: BenefitRule): string {
  const values = rule.tiers.map((t) => t.value);
  const [min, max] = [Math.min(...values), Math.max(...values)];
  const show = (n: number) => (rule.unit === "percent" ? `${n}%` : `${formatWon(n)}원`);
  return `${min === max ? show(max) : `${show(min)}~${show(max)}`} ${benefitWord(rule)}`;
}

/** 카드고릴라 주소나 카드 안내문을 혜택 초안으로 바꾼다. 서버가 AI 응답을 기다리는 시간(120초)보다 길게 둔다. */
export const extractCardBenefits = (cardName: string, text: string) =>
  api<CardBenefitsDraft & { source: string | null }>("/api/ai/card-benefits", { method: "POST", body: { cardName, text }, timeoutMs: 130_000 });
