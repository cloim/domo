import { z } from "zod";
import { normalizeText } from "./categorize.ts";
import { monthOf, monthRange, shiftMonth, type DateRange, type YearMonth } from "./dates.ts";
import type { Category, PaymentMethod, Transaction } from "./ledger.ts";
import type { NaverReconciliation } from "./naver-points.ts";
import { isCardPayment } from "./summary.ts";

const won = z.number().int().min(0).max(10_000_000_000);
const keywordList = z.array(z.string().trim().min(1).max(60)).max(200);
const categoryIdList = z.array(z.string().uuid()).max(200);

/** 전월 실적 구간. 실적이 minSpend 이상이면 적용하고, 여러 구간에 들면 가장 높은 구간을 쓴다. */
const benefitTierSchema = z.object({
  minSpend: won,
  /** unit 이 percent 면 %, won 이면 건당 원 */
  value: z.number().positive("할인율이나 금액은 0보다 커야 합니다.").max(1_000_000),
  monthlyCap: won.nullable(),
});

export const benefitDays = ["all", "weekday", "weekend"] as const;

export const benefitRuleSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().trim().min(1, "혜택 이름을 입력해 주세요.").max(60),
    kind: z.enum(["discount", "point"]),
    unit: z.enum(["percent", "won"]),
    /** 모든 가맹점. 켜면 분류와 키워드는 보지 않는다. */
    all: z.boolean(),
    /** 대분류를 넣으면 그 아래 소분류까지 포함한다. */
    categoryIds: categoryIdList,
    keywords: keywordList,
    excludeKeywords: keywordList,
    days: z.enum(benefitDays),
    /** 건당 최소 결제 금액 */
    minAmount: won.nullable(),
    /** 건당 받을 수 있는 최대 혜택 */
    maxPerUse: won.nullable(),
    dailyCount: z.number().int().min(1).max(100).nullable(),
    monthlyCount: z.number().int().min(1).max(1000).nullable(),
    tiers: z.array(benefitTierSchema).min(1, "혜택 구간을 하나 이상 입력해 주세요.").max(10),
    /** 계산에 넣지 못하는 조건 */
    note: z.string().trim().max(300).nullable(),
  })
  .superRefine((v, ctx) => {
    if (!v.all && !v.categoryIds.length && !v.keywords.length) ctx.addIssue({ code: "custom", path: ["keywords"], message: `${v.name}: 대상 분류나 가맹점을 입력해 주세요.` });
    if (v.unit === "percent" && v.tiers.some((t) => t.value > 100)) ctx.addIssue({ code: "custom", path: ["tiers"], message: `${v.name}: 비율은 100% 이하로 입력해 주세요.` });
    if (new Set(v.tiers.map((t) => t.minSpend)).size !== v.tiers.length) ctx.addIssue({ code: "custom", path: ["tiers"], message: `${v.name}: 전월 실적이 같은 구간이 있습니다.` });
  });
export type BenefitRule = z.infer<typeof benefitRuleSchema>;
export type BenefitTier = z.infer<typeof benefitTierSchema>;

/** 카드 한 장의 혜택. 등록하지 않은 카드는 null 이고, rules 가 비어 있으면 혜택이 없는 카드다. */
export const cardBenefitsSchema = z.object({
  rules: z.array(benefitRuleSchema).max(50),
  /** 모든 혜택을 합친 월 한도. 전월 실적 구간별로 다르다. */
  totalCaps: z.array(z.object({ minSpend: won, monthlyCap: won })).max(10),
  /** 실적에서 빠지는 분류와 거래처. '모든 가맹점' 혜택에서도 빠진다. */
  excludedCategoryIds: categoryIdList,
  excludedKeywords: keywordList,
  /** 혜택을 받은 결제 건을 실적에서 뺀다. '모든 가맹점' 기본 적립만 받은 건은 실적에 넣는다. */
  excludeBenefited: z.boolean(),
});
export type CardBenefits = z.infer<typeof cardBenefitsSchema>;

export const emptyCardBenefits = (): CardBenefits => ({ rules: [], totalCaps: [], excludedCategoryIds: [], excludedKeywords: [], excludeBenefited: false });

type Categories = Pick<Category, "id" | "parentId" | "name">[];
/** 혜택 계산에 필요한 결제 정보 */
export type BenefitPayment = Pick<Transaction, "counterparty" | "memo" | "amount" | "categoryId" | "occurredAt">;
type BenefitCard = PaymentMethod & { benefits: CardBenefits };

export function hasBenefits(m: PaymentMethod): m is BenefitCard {
  return m.type === "card" && !!m.benefits;
}

function includesKeyword(t: Pick<BenefitPayment, "counterparty" | "memo">, keywords: string[]): boolean {
  if (!keywords.length) return false;
  const text = normalizeText(`${t.counterparty} ${t.memo ?? ""}`);
  const compact = text.replaceAll(" ", "");
  const words = text.split(" ");
  return keywords.some((k) => {
    const key = normalizeText(k).replaceAll(" ", "");
    if (!key) return false;
    // CU, KT 같은 짧은 영문은 다른 낱말 속에서 우연히 맞기 쉬워 낱말 단위로 본다.
    return /^[a-z0-9]{1,3}$/.test(key) ? words.some((w) => w === key || (w.startsWith(key) && !/[a-z0-9]/.test(w[key.length]!))) : compact.includes(key);
  });
}

function inCategories(categoryId: string, ids: string[], categories: Categories): boolean {
  if (!ids.length) return false;
  if (ids.includes(categoryId)) return true;
  const parentId = categories.find((c) => c.id === categoryId)?.parentId;
  return !!parentId && ids.includes(parentId);
}

function isExcluded(b: CardBenefits, t: BenefitPayment, categories: Categories): boolean {
  return inCategories(t.categoryId, b.excludedCategoryIds, categories) || includesKeyword(t, b.excludedKeywords);
}

function matchesRule(b: CardBenefits, r: BenefitRule, t: BenefitPayment, categories: Categories): boolean {
  if (r.days !== "all") {
    const day = new Date(`${t.occurredAt.slice(0, 10)}T00:00:00Z`).getUTCDay();
    if ((day === 0 || day === 6) !== (r.days === "weekend")) return false;
  }
  if (includesKeyword(t, r.excludeKeywords)) return false;
  if (r.all) return !isExcluded(b, t, categories);
  return inCategories(t.categoryId, r.categoryIds, categories) || includesKeyword(t, r.keywords);
}

/** 거래처만으로 상품 자격을 판정할 수 없는 경우. 일부 업종에만 붙은 부가 설명을 전체 규칙으로 확대하지 않는다. */
function needsConfirmation(b: CardBenefits, t: BenefitPayment, categories: Categories): boolean {
  return b.rules.some((r) => {
    if (!r.note || t.amount < (r.minAmount ?? 0)) return false;
    const condition = r.note.replace(/\s/g, "");
    return /멤버십적립대상|적립대상상품|대상상품만|NPay\+/i.test(condition)
      && matchesRule(b, r, t, categories);
  });
}

/** 카드로 결제한 실제 사용 건인지. 카드대금 납부와 수입은 뺀다. */
function isUsage(t: Transaction, categories: Category[]): boolean {
  return t.kind === "expense" && !t.settlementMethodId && !isCardPayment(t.categoryId, categories);
}

/** 실적 계산에 필요한 기록의 기간. 전월에 혜택을 받은 건을 가리려면 전전월 실적까지 알아야 한다. */
export const performanceRange = (month: YearMonth): DateRange => ({ start: monthRange(shiftMonth(month, -2)).start, end: monthRange(month).end });

/**
 * 그 달 결제 중 실적으로 인정되는 건. previous 는 그 달 혜택을 정하는 전월 실적이다.
 * '혜택받은 건 제외'는 전월 실적과 한도를 따져 실제로 혜택을 받은 건만 뺀다. 전월 실적을 모르면 혜택 대상을 모두 뺀다.
 * '모든 가맹점' 혜택까지 따지면 실적이 늘 0이 되므로 대상이 정해진 혜택만 본다.
 */
function countedPayments(card: PaymentMethod, txs: Transaction[], month: YearMonth, categories: Category[], previous: number | null): Transaction[] {
  const b = card.benefits;
  const benefited = b?.excludeBenefited && previous !== null ? simulate({ ...card, benefits: b }, txs, month, previous, categories).benefited : null;
  return txs.filter((t) => {
    if (t.paymentMethodId !== card.id || monthOf(t.occurredAt) !== month || !isUsage(t, categories)) return false;
    if (card.targetExcludedCounterparties?.includes(t.counterparty)) return false;
    if (!b) return true;
    if (isExcluded(b, t, categories)) return false;
    if (benefited) return !benefited.has(t.id);
    return !b.excludeBenefited || !b.rules.some((r) => !r.all && t.amount >= (r.minAmount ?? 0) && matchesRule(b, r, t, categories));
  });
}

const total = (txs: Transaction[]) => txs.reduce((sum, t) => sum + t.amount, 0);

export interface CardPerformance {
  /** 이번 달 혜택을 정하는 전월 실적 */
  previous: number;
  /** 다음 달 혜택을 정하는 이번 달 실적 */
  current: number;
  /** 이번 달 실적으로 인정되는 결제 */
  counted: Transaction[];
}

/** 매월 1일부터 말일까지의 카드 실적. 할부는 승인한 달에 전액을 더한다. txs 에는 performanceRange 의 기록이 모두 있어야 한다. */
export function cardPerformance(card: PaymentMethod, txs: Transaction[], month: YearMonth, categories: Category[]): CardPerformance {
  const beforePrevious = total(countedPayments(card, txs, shiftMonth(month, -2), categories, null));
  const previous = total(countedPayments(card, txs, shiftMonth(month, -1), categories, beforePrevious));
  const counted = countedPayments(card, txs, month, categories, previous);
  return { previous, current: total(counted), counted };
}

function tierFor<T extends { minSpend: number }>(tiers: T[], performance: number): T | undefined {
  return tiers.filter((t) => t.minSpend <= performance).sort((a, b) => b.minSpend - a.minSpend)[0];
}

/** 이 카드 혜택이 바뀌는 전월 실적 기준들(0 제외, 오름차순) */
export function benefitThresholds(b: CardBenefits): number[] {
  return [...new Set([...b.rules.flatMap((r) => r.tiers), ...b.totalCaps].map((t) => t.minSpend))].filter((n) => n > 0).sort((a, c) => a - c);
}

/** 한 달 동안 이미 받은 혜택. 한도와 횟수를 따질 때 쓴다. */
interface Used {
  total: number;
  amount: Map<string, number>;
  count: Map<string, number>;
}

export type BenefitBlock = "performance" | "minAmount" | "count" | "cap";
export interface BenefitRestriction {
  ruleName: string;
  reason: BenefitBlock;
}
interface Applied {
  amount: number;
  rule: BenefitRule | null;
  /** 대상 혜택은 있지만 받지 못하는 이유 */
  blocked: BenefitBlock | null;
  restriction?: BenefitRestriction;
}

/** 결제 한 건이 받을 혜택. 여러 혜택에 맞으면 카드사 관례대로 가장 큰 것 하나만 적용한다. */
function applyBenefit(b: CardBenefits, performance: number, used: Used, t: BenefitPayment, categories: Categories): Applied {
  let best: Applied = { amount: 0, rule: null, blocked: null };
  let limited: { amount: number; ruleName: string; reason: "count" | "cap" } | undefined;
  const totalCap = tierFor(b.totalCaps, performance)?.monthlyCap ?? Infinity;
  for (const rule of b.rules) {
    if (!matchesRule(b, rule, t, categories)) continue;
    const tier = tierFor(rule.tiers, performance);
    let amount = 0;
    let blocked: BenefitBlock | null = null;
    if (!tier) blocked = "performance";
    else if (t.amount < (rule.minAmount ?? 0)) blocked = "minAmount";
    else {
      // 0.7% 같은 비율의 소수 오차가 원 단위 버림에 영향을 주지 않게 정수로 계산한다.
      const raw = rule.unit === "percent" ? Math.floor((t.amount * Math.round(tier.value * 1000)) / 100_000) : Math.min(Math.floor(tier.value), t.amount);
      const potential = Math.min(raw, rule.maxPerUse ?? Infinity);
      if ((used.count.get(rule.id) ?? 0) >= (rule.monthlyCount ?? Infinity) || (used.count.get(`${rule.id}:${t.occurredAt.slice(0, 10)}`) ?? 0) >= (rule.dailyCount ?? Infinity)) blocked = "count";
      else {
        amount = Math.max(0, Math.min(potential, (tier.monthlyCap ?? Infinity) - (used.amount.get(rule.id) ?? 0), totalCap - used.total));
        if (amount === 0 && raw > 0) blocked = "cap";
      }
      // 더 작은 기본 혜택으로 대체된 경우에도 원래 혜택이 줄어든 이유를 남긴다.
      if (amount < potential && potential > (limited?.amount ?? 0)) {
        limited = { amount: potential, ruleName: rule.name, reason: blocked === "count" ? "count" : "cap" };
      }
    }
    if (amount > best.amount || !best.rule) best = { amount, rule, blocked };
  }
  if (limited && limited.amount > best.amount) best.restriction = { ruleName: limited.ruleName, reason: limited.reason };
  else if (best.blocked && best.rule) best.restriction = { ruleName: best.rule.name, reason: best.blocked };
  return best;
}

function consume(used: Used, applied: Applied, t: BenefitPayment) {
  if (!applied.rule || applied.amount <= 0) return;
  const { id } = applied.rule;
  const day = `${id}:${t.occurredAt.slice(0, 10)}`;
  used.total += applied.amount;
  used.amount.set(id, (used.amount.get(id) ?? 0) + applied.amount);
  used.count.set(id, (used.count.get(id) ?? 0) + 1);
  used.count.set(day, (used.count.get(day) ?? 0) + 1);
}

/** 그 달 사용 건에 시간 순서로 혜택을 적용한다. */
function simulate(card: BenefitCard, txs: Transaction[], month: YearMonth, performance: number, categories: Category[], naver?: NaverReconciliation) {
  const used: Used = { total: 0, amount: new Map(), count: new Map() };
  const received = new Map<string, Applied>();
  /** 대상이 정해진 혜택을 실제로 받은 결제 */
  const benefited = new Set<string>();
  const rows = txs.filter((t) => t.paymentMethodId === card.id && monthOf(t.occurredAt) === month && isUsage(t, categories)).sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  for (const t of rows) {
    const match = naver?.matched.get(t.id);
    const rule = match && card.benefits.rules.find((r) => r.id === match.ruleId);
    // 매입 내역이 없는 네이버페이는 임의로 5% 한도를 소진하지 않는다.
    if (!rule && naver?.pending.has(t.id)) continue;
    const applied: Applied = match && rule ? { amount: match.points, rule, blocked: null }
      : applyBenefit(card.benefits, performance, used, t, categories);
    consume(used, applied, t);
    received.set(t.id, applied);
    if (applied.amount > 0 && !applied.rule?.all) benefited.add(t.id);
  }
  return { used, received, benefited };
}

/** 월 목표를 정한 카드에서 목표에 닿을 때까지의 결제. 목표를 넘긴 그 결제까지 넣고, 실적으로 인정되지 않는 결제는 뺀다. */
function targetFillingIds(card: PaymentMethod, counted: Transaction[]): string[] {
  const target = card.type === "card" ? card.monthlyTargetAmount : null;
  if (!target) return [];
  const ids: string[] = [];
  let spent = 0;
  for (const t of [...counted].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))) {
    if (spent >= target) break;
    spent += t.amount;
    ids.push(t.id);
  }
  return ids;
}

/** 남이 가진 카드는 추천하지 않는다. 명의자를 정하지 않은 카드는 함께 쓰는 카드로 본다. */
function usableBy(card: PaymentMethod, memberId: string): boolean {
  return card.holderMemberId ? card.holderMemberId === memberId : !card.holderName;
}

export interface NextTier {
  required: number;
  remaining: number;
}

function nextTier(b: CardBenefits, spent: number): NextTier | null {
  const required = benefitThresholds(b).find((n) => n > spent);
  return required === undefined ? null : { required, remaining: required - spent };
}

export interface CardRecommendation extends Applied {
  method: PaymentMethod;
  /** 이번 달 실적으로 다음 달 혜택이 올라가기까지 남은 금액. 이미 다 채웠으면 null */
  next: NextTier | null;
}

export interface RecommendInput {
  payment: BenefitPayment;
  memberId: string;
  paymentMethods: PaymentMethod[];
  categories: Category[];
  /** 결제하는 달의 performanceRange 기록 */
  transactions: Transaction[];
  /** 가족 명의 카드도 함께 비교한다. */
  includeFamily?: boolean;
}

/** 예상 혜택이 큰 순서. 같으면 이번 달 실적을 채우기까지 조금 남은 카드를 앞에 둔다. */
export function recommendCards({ payment, memberId, paymentMethods, categories, transactions, includeFamily }: RecommendInput): CardRecommendation[] {
  const month = monthOf(payment.occurredAt);
  const cards = paymentMethods
    .filter((m) => !m.archived)
    .filter(hasBenefits)
    .filter((m) => includeFamily || usableBy(m, memberId));
  if (cards.some((m) => needsConfirmation(m.benefits, payment, categories))) return [];
  return cards
    .map((method) => {
      const { previous, current } = cardPerformance(method, transactions, month, categories);
      const { used } = simulate(method, transactions, month, previous, categories);
      return { method, ...applyBenefit(method.benefits, previous, used, payment, categories), next: nextTier(method.benefits, current) };
    })
    .sort((a, b) => b.amount - a.amount || (a.next?.remaining ?? Infinity) - (b.next?.remaining ?? Infinity) || a.method.sortOrder - b.method.sortOrder);
}

export interface CardBenefitStatus {
  method: PaymentMethod;
  /** 이번 달 혜택을 정하는 전월 실적 */
  previousSpend: number;
  /** 다음 달 혜택을 정하는 이번 달 실적 */
  spend: number;
  next: NextTier | null;
  received: number;
  /** 통합 월 한도. 없으면 null */
  totalCap: number | null;
  rules: { rule: BenefitRule; received: number; tier: BenefitTier | null }[];
  /** 전월 실적이 모자라 받지 못한 혜택. 다음 구간을 채웠다면 이달 사용 건으로 더 받았을 금액이다. */
  shortfall: { required: number; lacking: number; lost: number } | null;
}

export interface MissedBenefit {
  transaction: Transaction;
  received: number;
  restriction?: BenefitRestriction;
  better: PaymentMethod;
  rule: BenefitRule;
  /** 다른 카드로 냈다면 더 받았을 금액 */
  gain: number;
  /** 월 목표 실적을 채우려고 쓴 결제. 일부러 이 카드로 낸 것으로 보고 합계에서 뺀다. */
  forTarget: boolean;
}

export interface BenefitReport {
  cards: CardBenefitStatus[];
  received: number;
  /** 실제로 놓친 건이 앞, 목표 실적을 채운 건이 뒤. 각각 차이가 큰 순서 */
  missed: MissedBenefit[];
  /** 목표 실적을 채운 건을 뺀 합계 */
  missedTotal: number;
  /** 혜택을 등록하지 않아 비교에서 뺀 카드와 그 카드로 결제한 건수 */
  unregistered: { method: PaymentMethod; count: number }[];
}

export interface BenefitReportInput {
  month: YearMonth;
  paymentMethods: PaymentMethod[];
  categories: Category[];
  naver?: NaverReconciliation;
  /** month 의 performanceRange 기록 */
  transactions: Transaction[];
}

/**
 * 한 달 사용 내역에서 받은 혜택과 놓친 혜택을 계산한다.
 * 다른 카드의 남은 한도 안에서만 놓친 혜택을 세므로, 합계는 결제 수단만 바꿨다면 실제로 더 받을 수 있던 금액이다.
 */
export function benefitReport({ month, paymentMethods, categories, transactions, naver }: BenefitReportInput): BenefitReport {
  const byId = new Map(paymentMethods.map((m) => [m.id, m]));
  const usage = transactions.filter((t) => monthOf(t.occurredAt) === month && isUsage(t, categories));
  const usedIds = new Set(usage.map((t) => t.paymentMethodId));
  const received = new Map<string, Applied>();
  const states = paymentMethods
    .filter(hasBenefits)
    .filter((m) => !m.archived || usedIds.has(m.id))
    .map((method) => {
      const { previous: previousSpend, current: spend } = cardPerformance(method, transactions, month, categories);
      const { used, received: own } = simulate(method, transactions, month, previousSpend, categories, naver);
      for (const [id, applied] of own) received.set(id, applied);
      const status: CardBenefitStatus = {
        method,
        previousSpend,
        spend,
        next: nextTier(method.benefits, spend),
        received: used.total,
        totalCap: tierFor(method.benefits.totalCaps, previousSpend)?.monthlyCap ?? null,
        rules: method.benefits.rules.map((rule) => ({ rule, received: used.amount.get(rule.id) ?? 0, tier: tierFor(rule.tiers, previousSpend) ?? null })),
        shortfall: null,
      };
      const missedTier = nextTier(method.benefits, previousSpend);
      if (missedTier) {
        const lost = simulate(method, transactions, month, missedTier.required, categories, naver).used.total - used.total;
        if (lost > 0) status.shortfall = { required: missedTier.required, lacking: missedTier.remaining, lost };
      }
      return { method, performance: previousSpend, used, status };
    });

  function canCompare(method: PaymentMethod, t: Transaction, paidWith: PaymentMethod | undefined) {
    return !method.archived && method.id !== t.paymentMethodId
      && (usableBy(method, t.memberId) || (!!method.holderMemberId && method.holderMemberId === paidWith?.holderMemberId));
  }

  /** 지금 남은 한도에서 가장 나은 다른 카드 */
  const bestAlternative = (t: Transaction) => {
    const paidWith = byId.get(t.paymentMethodId ?? "");
    let best: { state: (typeof states)[number]; applied: Applied; rule: BenefitRule; gain: number } | null = null;
    for (const state of states) {
      const { method } = state;
      if (!canCompare(method, t, paidWith)) continue;
      const applied = applyBenefit(method.benefits, state.performance, state.used, t, categories);
      // 현금 기록에는 이체나 용돈처럼 카드로 낼 수 없는 지출이 섞여 있어 대상이 정해진 혜택만 비교한다.
      if (!applied.rule || (paidWith?.type !== "card" && applied.rule.all)) continue;
      const gain = applied.amount - (received.get(t.id)?.amount ?? 0);
      if (gain > 0 && (!best || gain > best.gain)) best = { state, applied, rule: applied.rule, gain };
    }
    return best;
  };

  // 혜택을 모르는 카드로 낸 건은 실제로 받은 혜택도 알 수 없어 비교하지 않는다.
  const comparable = usage.filter((t) => {
    const m = byId.get(t.paymentMethodId ?? "");
    if (naver?.pending.has(t.id) || !m || (m.type === "card" && !hasBenefits(m))) return false;
    // 실제 카드와 비교 가능한 카드 중 하나라도 조건이 불명확하면 대안 한도를 배분하기 전에 뺀다.
    return !states.some(({ method }) => ((method.id === m.id && !naver?.matched.has(t.id)) || canCompare(method, t, m)) && needsConfirmation(method.benefits, t, categories));
  });
  const targetFilling = new Set(paymentMethods.flatMap((m) => targetFillingIds(m, cardPerformance(m, transactions, month, categories).counted)));
  // 한도가 정해져 있으므로 차이가 큰 건부터 남은 한도를 나눠 쓴다. 목표 실적을 채운 건은 합계에 들지 않으므로 남는 한도만 쓴다.
  const queue = comparable
    .map((t) => ({ t, gain: bestAlternative(t)?.gain ?? 0, forTarget: targetFilling.has(t.id) }))
    .filter((x) => x.gain > 0)
    .sort((a, b) => Number(a.forTarget) - Number(b.forTarget) || b.gain - a.gain);
  const missed: MissedBenefit[] = [];
  for (const { t, forTarget } of queue) {
    const found = bestAlternative(t);
    if (!found) continue;
    consume(found.state.used, found.applied, t);
    const actual = received.get(t.id);
    missed.push({ transaction: t, received: actual?.amount ?? 0, restriction: actual?.restriction, better: found.state.method, rule: found.rule, gain: found.gain, forTarget });
  }
  missed.sort((a, b) => Number(a.forTarget) - Number(b.forTarget) || b.gain - a.gain);

  return {
    cards: states.map((s) => s.status),
    received: states.reduce((sum, s) => sum + s.status.received, 0),
    missed,
    missedTotal: missed.reduce((sum, m) => sum + (m.forTarget ? 0 : m.gain), 0),
    unregistered: paymentMethods
      .filter((m) => m.type === "card" && !m.benefits)
      .map((method) => ({ method, count: usage.filter((t) => t.paymentMethodId === method.id).length }))
      .filter((x) => !x.method.archived || x.count > 0),
  };
}

/** AI가 돌려준 혜택. 분류는 이름으로 오므로 이 가계의 분류 번호로 바꾼다. */
const aiAmount = z.number().nonnegative().transform(Math.round).nullish().transform((v) => v || null);
const aiCount = z.number().int().min(1).nullish().catch(null).transform((v) => v ?? null);
const aiNames = z.array(z.string()).nullish().transform((v) => [...new Set((v ?? []).map((s) => s.trim()).filter(Boolean))]);
const aiBenefitsSchema = z.object({
  rules: z.array(
    z.object({
      name: z.string(),
      kind: z.enum(["discount", "point"]).catch("discount"),
      unit: z.enum(["percent", "won"]),
      all: z.boolean().nullish(),
      categories: aiNames,
      keywords: aiNames,
      excludeKeywords: aiNames,
      days: z.enum(benefitDays).catch("all"),
      minAmount: aiAmount,
      maxPerUse: aiAmount,
      dailyCount: aiCount,
      monthlyCount: aiCount,
      tiers: z.array(z.object({ minSpend: aiAmount, value: z.number().nullish(), monthlyCap: aiAmount })),
      note: z.string().nullish(),
      option: z.string().nullish(),
    }),
  ),
  totalCaps: z.array(z.object({ minSpend: aiAmount, monthlyCap: aiAmount })).nullish(),
  excludedCategories: aiNames,
  excludedKeywords: aiNames,
  excludeBenefited: z.boolean().nullish(),
});

export const categoryPath = (c: Pick<Category, "parentId" | "name">, categories: Categories) => {
  const parent = categories.find((p) => p.id === c.parentId);
  return parent ? `${parent.name} > ${c.name}` : c.name;
};

/** '외식'이나 '택시'처럼 지출 소분류 이름을 그대로 적었을 때 그 분류. '택시/렌트'는 나눠서도 본다. 여럿이면 정하지 않는다. */
export function categoryByName(name: string, categories: Category[]): string | null {
  const key = normalizeText(name);
  if (!key) return null;
  const found = categories.filter((c) => c.kind === "expense" && c.parentId && !c.archived && [c.name, ...c.name.split("/")].some((n) => normalizeText(n) === key));
  return found.length === 1 ? found[0]!.id : null;
}

/** 발급할 때 하나를 고르는 혜택 묶음(예: 일상팩, 온라인팩)과 그 묶음에만 있는 혜택 */
export interface BenefitPackage {
  name: string;
  ruleIds: string[];
}

export interface CardBenefitsDraft {
  benefits: CardBenefits;
  skipped: string[];
  /** 묶음을 고르는 카드가 아니면 빈 배열 */
  packages: BenefitPackage[];
}

/** 고른 묶음의 혜택과 모든 묶음에 공통인 혜택만 남긴다. */
export function pickPackage({ benefits, packages }: Pick<CardBenefitsDraft, "benefits" | "packages">, name: string): CardBenefits {
  const others = new Set(packages.filter((p) => p.name !== name).flatMap((p) => p.ruleIds));
  return { ...benefits, rules: benefits.rules.filter((r) => !others.has(r.id)) };
}

/**
 * AI 응답을 저장할 수 있는 혜택으로 바꾼다. 형식이 아예 다르면 null.
 * 저장 규칙에 맞지 않는 혜택은 빼고 이름을 skipped 로 알려 사용자가 직접 채우게 한다.
 */
export function cardBenefitsFromAi(raw: unknown, categories: Category[], newId: () => string): CardBenefitsDraft | null {
  const parsed = aiBenefitsSchema.safeParse(raw);
  if (!parsed.success) return null;
  const v = parsed.data;
  const paths = new Map(categories.filter((c) => c.kind === "expense" && !c.archived).map((c) => [categoryPath(c, categories), c.id]));
  const idsOf = (names: string[]) => names.flatMap((n) => paths.get(n) ?? []);
  const clip = (words: string[]) => words.map((w) => w.slice(0, 60)).slice(0, 200);
  const skipped: string[] = [];
  const packages = new Map<string, string[]>();
  const rules = v.rules.slice(0, 50).flatMap((r) => {
    const name = r.name.trim().slice(0, 60) || "혜택";
    const rule = benefitRuleSchema.safeParse({
      id: newId(), name, kind: r.kind, unit: r.unit, all: !!r.all,
      categoryIds: r.all ? [] : idsOf(r.categories), keywords: r.all ? [] : clip(r.keywords), excludeKeywords: clip(r.excludeKeywords),
      days: r.days, minAmount: r.minAmount, maxPerUse: r.maxPerUse, dailyCount: r.dailyCount, monthlyCount: r.monthlyCount,
      tiers: r.tiers.filter((t) => t.value).map((t) => ({ minSpend: t.minSpend ?? 0, value: t.value, monthlyCap: t.monthlyCap })),
      note: r.note?.trim().slice(0, 300) || null,
    });
    if (!rule.success) {
      skipped.push(name);
      return [];
    }
    const option = r.option?.trim();
    if (option) packages.set(option, [...(packages.get(option) ?? []), rule.data.id]);
    return [rule.data];
  });
  const benefits = cardBenefitsSchema.safeParse({
    rules,
    totalCaps: (v.totalCaps ?? []).filter((t) => t.monthlyCap).map((t) => ({ minSpend: t.minSpend ?? 0, monthlyCap: t.monthlyCap })).slice(0, 10),
    excludedCategoryIds: idsOf(v.excludedCategories),
    excludedKeywords: clip(v.excludedKeywords),
    excludeBenefited: !!v.excludeBenefited,
  });
  if (!benefits.success) return null;
  return { benefits: benefits.data, skipped, packages: packages.size > 1 ? [...packages].map(([name, ruleIds]) => ({ name, ruleIds })) : [] };
}
