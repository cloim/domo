import { describe, expect, it } from "vitest";
import { benefitReport, categoryByName, cardBenefitsFromAi, cardBenefitsSchema, cardPerformance, emptyCardBenefits, pickPackage, recommendCards, type BenefitRule, type CardBenefits } from "./benefits.ts";
import { generateId } from "./id.ts";
import type { Category, PaymentMethod, Transaction } from "./ledger.ts";
import { performanceByMethod } from "./stats.ts";

const FOOD = "00000000-0000-4000-8000-000000000001";
const OUT = "00000000-0000-4000-8000-000000000002";
const CAFE = "00000000-0000-4000-8000-000000000003";
const FIN = "00000000-0000-4000-8000-000000000004";
const BILL = "00000000-0000-4000-8000-000000000005";
const TAX = "00000000-0000-4000-8000-000000000006";
const cat = (id: string, parentId: string | null, name: string): Category => ({ id, parentId, name, kind: "expense", sortOrder: 0, archived: false });
const categories = [cat(FOOD, null, "식비"), cat(OUT, FOOD, "외식"), cat(CAFE, FOOD, "카페/간식"), cat(FIN, null, "금융"), cat(BILL, FIN, "카드대금"), cat(TAX, FIN, "세금")];

const rule = (over: Partial<BenefitRule> = {}): BenefitRule => ({
  id: generateId(), name: "외식 할인", kind: "discount", unit: "percent", all: false, categoryIds: [OUT], keywords: [], excludeKeywords: [], days: "all",
  minAmount: null, maxPerUse: null, dailyCount: null, monthlyCount: null, tiers: [{ minSpend: 0, value: 10, monthlyCap: null }], note: null, ...over,
});
const benefits = (over: Partial<CardBenefits> = {}): CardBenefits => ({ ...emptyCardBenefits(), ...over });
const card = (id: string, b: CardBenefits | null, over: Partial<PaymentMethod> = {}): PaymentMethod => ({
  id, type: "card", name: id, sortOrder: 0, archived: false, issuer: "카드", cardKind: "credit", last4: null, cycleStartOffset: null, cycleStartDay: null, cycleEndOffset: null, cycleEndDay: null,
  paymentDay: null, holderMemberId: null, holderName: null, benefits: b, ...over,
});
let seq = 0;
const tx = (over: Partial<Transaction> = {}): Transaction => ({ id: `t${++seq}`, kind: "expense", memberId: "me", paymentMethodId: "a", counterparty: "식당", memo: null, amount: 10_000, installmentMonths: 1, categoryId: OUT, occurredAt: "2026-11-10T12:00", ...over });
const recommend = (paymentMethods: PaymentMethod[], transactions: Transaction[], payment: Partial<Transaction> = {}, includeFamily = false) =>
  recommendCards({ payment: tx(payment), memberId: "me", paymentMethods, categories, transactions, includeFamily });

describe("카드 실적", () => {
  it("기간 실적은 월별 한도와 전월 실적을 적용한 뒤 기간 안의 승인액만 합산한다", () => {
    const a = card("a", benefits({ excludeBenefited: true, rules: [rule({ monthlyCount: 1, tiers: [{ minSpend: 10_000, value: 10, monthlyCap: null }] })] }));
    const b = card("b", null, { cardKind: "check", targetExcludedCounterparties: ["식당"] });
    const transactions = [
      tx({ occurredAt: "2026-09-30T12:00", categoryId: CAFE }),
      tx({ occurredAt: "2026-10-01T12:00" }), // 10월 한도 소진
      tx({ occurredAt: "2026-10-15T12:00", amount: 90_000, installmentMonths: 3 }),
      tx({ occurredAt: "2026-11-01T12:00" }), // 11월 혜택 적용
      tx({ occurredAt: "2026-11-02T12:00", amount: 5_000 }),
      tx({ occurredAt: "2026-11-03T12:00" }),
      tx({ paymentMethodId: "b", occurredAt: "2026-11-02T12:00" }),
    ];
    const totals = performanceByMethod(transactions, { start: "2026-10-15", end: "2026-11-02" }, { categories, paymentMethods: [a, b, { ...b, id: "cash", type: "cash" }] });
    expect([...totals]).toEqual([["a", 95_000], ["b", 0]]);
  });

  it("저장된 결제는 다른 카드의 혜택이 더 클 때만 차액을 표시한다", () => {
    const a = card("a", benefits({ rules: [rule()] }));
    for (const value of [9, 10, 11]) {
      const b = card("b", benefits({ rules: [rule({ tiers: [{ minSpend: 0, value, monthlyCap: null }] })] }));
      const report = benefitReport({ month: "2026-11", paymentMethods: [a, b], categories, transactions: [tx()] });
      expect(report.missed.map((m) => m.gain)).toEqual(value === 11 ? [100] : []);
    }
  });

  it("달력 월의 승인 전액을 더하고 대금 납부, 제외 분류와 거래처를 뺀다", () => {
    const c = card("a", benefits({ excludedCategoryIds: [TAX], excludedKeywords: ["상품권"] }), { targetExcludedCounterparties: ["보험사"] });
    const txs = [
      tx({ occurredAt: "2026-10-01T00:00", amount: 90_000, installmentMonths: 3 }),
      tx({ occurredAt: "2026-10-31T23:59" }),
      tx({ occurredAt: "2026-11-01T00:00" }),
      tx({ occurredAt: "2026-10-05T00:00", categoryId: TAX }),
      tx({ occurredAt: "2026-10-05T00:00", categoryId: BILL }),
      tx({ occurredAt: "2026-10-05T00:00", counterparty: "신세계 상품권" }),
      tx({ occurredAt: "2026-10-05T00:00", counterparty: "보험사" }),
      tx({ occurredAt: "2026-10-05T00:00", paymentMethodId: "b" }),
    ];
    expect(cardPerformance(c, txs, "2026-10", categories).current).toBe(100_000);
    expect(cardPerformance(c, txs, "2026-11", categories)).toMatchObject({ previous: 100_000, current: 10_000 });
  });

  it("혜택받은 건을 빼는 카드는 혜택 대상 결제를 실적에서 뺀다", () => {
    const c = card("a", benefits({ rules: [rule({ minAmount: 5_000 })], excludeBenefited: true }));
    const txs = [tx({ amount: 20_000 }), tx({ amount: 4_000 }), tx({ amount: 7_000, categoryId: CAFE })];
    expect(cardPerformance(c, txs, "2026-11", categories).current).toBe(11_000);
  });

  it("전월 실적이나 한도가 모자라 혜택을 받지 못한 결제는 실적에 넣는다", () => {
    const meal = (occurredAt: string, amount: number) => tx({ occurredAt, amount });
    const c = card("a", benefits({ rules: [rule({ tiers: [{ minSpend: 300_000, value: 10, monthlyCap: 2_000 }] })], excludeBenefited: true }));
    const other = tx({ occurredAt: "2026-10-01T10:00", amount: 280_000, categoryId: CAFE });
    // 전월 실적이 없던 10월의 외식은 혜택을 받지 못했으므로 실적이 되고, 덕분에 11월부터 혜택을 받는다.
    const october = [other, meal("2026-10-02T10:00", 20_000)];
    const benefited = meal("2026-11-02T10:00", 20_000);
    const overCap = meal("2026-11-03T10:00", 50_000);
    const result = cardPerformance(c, [...october, overCap, benefited], "2026-11", categories);
    expect(result).toMatchObject({ previous: 300_000, current: 50_000 });
    expect(result.counted).toEqual([overCap]);
    expect(cardPerformance(c, [other, benefited, overCap], "2026-11", categories)).toMatchObject({ previous: 280_000, current: 70_000 });
    // 전전월에 구간을 채웠으면 전월에 혜택받은 결제는 전월 실적에서 빠진다.
    const september = tx({ occurredAt: "2026-09-01T10:00", amount: 300_000, categoryId: CAFE });
    expect(cardPerformance(c, [september, ...october], "2026-11", categories).previous).toBe(280_000);
  });

  it("모든 가맹점 기본 적립만 받은 결제는 실적에 넣는다", () => {
    const base = rule({ all: true, categoryIds: [], tiers: [{ minSpend: 0, value: 0.5, monthlyCap: null }] });
    const c = card("a", benefits({ rules: [rule({}), base], excludeBenefited: true }));
    expect(cardPerformance(c, [tx({ amount: 20_000 }), tx({ amount: 7_000, categoryId: CAFE })], "2026-11", categories).current).toBe(7_000);
  });
});

describe("결제 전 카드 추천", () => {
  const tiers = [{ minSpend: 300_000, value: 10, monthlyCap: 10_000 }, { minSpend: 600_000, value: 10, monthlyCap: 20_000 }];

  it("전월 실적 구간과 이미 쓴 한도를 반영한다", () => {
    const methods = [card("a", benefits({ rules: [rule({ tiers })] })), card("b", benefits({ rules: [rule({ all: true, categoryIds: [], tiers: [{ minSpend: 0, value: 1, monthlyCap: null }] })] }))];
    // 전월 실적이 없으면 조건 없는 카드가 앞선다.
    const none = recommend(methods, []);
    expect(none.map((r) => [r.method.id, r.amount, r.blocked])).toEqual([["b", 100, null], ["a", 0, "performance"]]);
    const met = [tx({ occurredAt: "2026-10-03T10:00", amount: 300_000, categoryId: CAFE })];
    expect(recommend(methods, met)[0]).toMatchObject({ method: { id: "a" }, amount: 1_000 });
    const almost = [...met, tx({ amount: 95_000 })];
    expect(recommend(methods, almost)[0]).toMatchObject({ method: { id: "a" }, amount: 500, next: { required: 300_000, remaining: 205_000 } });
    const spent = [...met, tx({ amount: 100_000 })];
    expect(recommend(methods, spent).map((r) => [r.method.id, r.amount, r.blocked])).toEqual([["b", 100, null], ["a", 0, "cap"]]);
    const higher = [...met, tx({ occurredAt: "2026-10-04T10:00", amount: 300_000 }), tx({ amount: 100_000 })];
    expect(recommend(methods, higher)[0]).toMatchObject({ method: { id: "a" }, amount: 1_000 });
  });

  it("대상, 요일, 최소 금액, 건당 상한, 횟수를 지킨다", () => {
    const one = (r: Partial<BenefitRule>, payment: Partial<Transaction>, used: Transaction[] = []) => {
      const [x] = recommend([card("a", benefits({ rules: [rule(r)] }))], used, payment);
      return [x!.amount, x!.blocked];
    };
    expect(one({ categoryIds: [FOOD] }, { categoryId: CAFE })).toEqual([1_000, null]);
    expect(one({}, { categoryId: CAFE })).toEqual([0, null]);
    expect(one({ categoryIds: [], keywords: ["스타벅스"] }, { counterparty: "(주) 스타벅스 성수점" })).toEqual([1_000, null]);
    expect(one({ categoryIds: [], keywords: ["CU"] }, { counterparty: "CU성수점" })).toEqual([1_000, null]);
    expect(one({ categoryIds: [], keywords: ["CU"] }, { counterparty: "FOCUS" })).toEqual([0, null]);
    expect(one({ excludeKeywords: ["배달"] }, { memo: "배달 주문" })).toEqual([0, null]);
    // 2026-11-10 은 화요일, 11-14 는 토요일이다.
    expect(one({ days: "weekend" }, {})).toEqual([0, null]);
    expect(one({ days: "weekend" }, { occurredAt: "2026-11-14T10:00" })).toEqual([1_000, null]);
    expect(one({ minAmount: 10_001 }, {})).toEqual([0, "minAmount"]);
    expect(one({ maxPerUse: 300 }, {})).toEqual([300, null]);
    expect(one({ unit: "won", tiers: [{ minSpend: 0, value: 2_000, monthlyCap: null }] }, { amount: 1_500 })).toEqual([1_500, null]);
    expect(one({ dailyCount: 1 }, {}, [tx({ occurredAt: "2026-11-10T09:00" })])).toEqual([0, "count"]);
    expect(one({ dailyCount: 1 }, {}, [tx({ occurredAt: "2026-11-09T09:00" })])).toEqual([1_000, null]);
    expect(one({ monthlyCount: 1 }, {}, [tx({ occurredAt: "2026-11-09T09:00" })])).toEqual([0, "count"]);
    expect(one({ tiers: [{ minSpend: 0, value: 0.7, monthlyCap: null }] }, { amount: 30_000 })).toEqual([210, null]);
  });

  it("여러 혜택에 맞으면 가장 큰 하나만 주고 통합 한도를 넘지 않는다", () => {
    const b = benefits({ rules: [rule({ all: true, categoryIds: [], tiers: [{ minSpend: 0, value: 1, monthlyCap: null }] }), rule()], totalCaps: [{ minSpend: 0, monthlyCap: 1_500 }] });
    expect(recommend([card("a", b)], [])[0]!.amount).toBe(1_000);
    expect(recommend([card("a", b)], [tx()])[0]!.amount).toBe(500);
  });

  it("실적 제외 항목은 모든 가맹점 혜택에서도 빠진다", () => {
    const b = benefits({ excludedCategoryIds: [TAX], rules: [rule({ all: true, categoryIds: [] })] });
    expect(recommend([card("a", b)], [], { categoryId: TAX })[0]!.amount).toBe(0);
  });

  it("다른 가족의 카드, 미사용 카드, 미등록 카드는 빼고 혜택이 같으면 실적이 급한 카드를 앞에 둔다", () => {
    const b = (minSpend: number) => benefits({ rules: [rule({ categoryIds: [CAFE], tiers: [{ minSpend, value: 10, monthlyCap: null }] })] });
    const methods = [
      card("far", b(500_000)), card("near", b(200_000), { sortOrder: 9 }), card("done", benefits(), { sortOrder: 1 }),
      card("family", b(1), { holderMemberId: "spouse" }), card("child", b(1), { holderName: "첫째" }), card("mine", b(900_000), { holderMemberId: "me" }), card("old", b(1), { archived: true }), card("unknown", null),
    ];
    expect(recommend(methods, []).map((r) => r.method.id)).toEqual(["near", "far", "mine", "done"]);
    expect(recommend(methods, [], {}, true).map((r) => r.method.id)).toContain("family");
  });
});

describe("놓친 혜택", () => {
  it("다른 카드의 남은 한도 안에서 차이가 큰 결제부터 센다", () => {
    const methods = [
      card("a", benefits({ rules: [rule({ all: true, categoryIds: [], tiers: [{ minSpend: 0, value: 1, monthlyCap: null }] })] })),
      card("b", benefits({ rules: [rule({ tiers: [{ minSpend: 0, value: 10, monthlyCap: 6_000 }] })] })),
    ];
    const big = tx({ amount: 50_000 });
    const small = tx({ amount: 20_000, occurredAt: "2026-11-02T10:00" });
    const own = tx({ paymentMethodId: "b", amount: 5_000 });
    const report = benefitReport({ month: "2026-11", paymentMethods: methods, categories, transactions: [small, big, own, tx({ occurredAt: "2026-10-01T10:00" })] });
    expect(report.received).toBe(500 + 200 + 500);
    // b의 한도 6,000원 중 500원은 이미 썼다. 큰 건이 5,000원을 쓰고 작은 건에는 500원만 남는다.
    expect(report.missed.map((m) => [m.transaction.id, m.better.id, m.gain])).toEqual([[big.id, "b", 4_500], [small.id, "b", 300]]);
    expect(report.missedTotal).toBe(4_800);
  });

  it("월 목표를 채우는 결제는 합계에서 빼고, 남은 한도는 실제로 놓친 결제에 먼저 준다", () => {
    const run = (monthlyTargetAmount: number | null, transactions: Transaction[]) => benefitReport({
      month: "2026-11", categories, transactions,
      paymentMethods: [card("a", benefits(), { monthlyTargetAmount, targetExcludedCounterparties: ["보험사"] }), card("b", benefits({ rules: [rule({ tiers: [{ minSpend: 0, value: 10, monthlyCap: 5_000 }] })] }))],
    });
    const summary = (r: ReturnType<typeof run>) => r.missed.map((m) => [m.transaction.id, m.gain, m.forTarget]);
    const first = tx({ amount: 50_000, occurredAt: "2026-11-01T10:00" });
    const later = tx({ amount: 30_000, occurredAt: "2026-11-28T10:00" });

    const filled = run(50_000, [later, first]);
    expect(summary(filled)).toEqual([[later.id, 3_000, false], [first.id, 2_000, true]]);
    expect(filled.missedTotal).toBe(3_000);

    // 목표를 넘긴 결제까지는 실적을 채우는 결제다.
    expect(run(50_001, [later, first]).missedTotal).toBe(0);
    // 목표가 없으면 모두 놓친 혜택이다.
    expect(summary(run(null, [later, first]))).toEqual([[first.id, 5_000, false]]);
    // 집계 제외 지출처와 지난달 결제는 목표를 채우지 않는다.
    const excluded = tx({ amount: 20_000, occurredAt: "2026-11-01T09:00", counterparty: "보험사" });
    const previous = tx({ amount: 50_000, occurredAt: "2026-10-20T09:00" });
    expect(summary(run(50_000, [previous, excluded, first]))).toEqual([[excluded.id, 2_000, false], [first.id, 3_000, true]]);
  });

  it("실적으로 인정되지 않는 결제는 월 목표를 채우지 않는다", () => {
    const tax = tx({ amount: 50_000, categoryId: TAX, occurredAt: "2026-11-01T10:00" });
    const meal = tx({ amount: 50_000, occurredAt: "2026-11-02T10:00" });
    const methods = [
      card("a", benefits({ excludedCategoryIds: [TAX] }), { monthlyTargetAmount: 50_000 }),
      card("b", benefits({ rules: [rule({ categoryIds: [FIN, FOOD] })] })),
    ];
    const report = benefitReport({ month: "2026-11", paymentMethods: methods, categories, transactions: [tax, meal] });
    expect(report.missed.map((m) => [m.transaction.id, m.forTarget])).toEqual([[tax.id, false], [meal.id, true]]);
  });

  it("전월 실적이 모자라 받지 못한 혜택을 따로 알린다", () => {
    const methods = [card("a", benefits({ rules: [rule({ tiers: [{ minSpend: 300_000, value: 10, monthlyCap: 3_000 }] })] }))];
    const report = benefitReport({ month: "2026-11", paymentMethods: methods, categories, transactions: [tx({ occurredAt: "2026-10-09T10:00", amount: 280_000 }), tx({ amount: 50_000 })] });
    expect(report.cards[0]).toMatchObject({ previousSpend: 280_000, spend: 50_000, received: 0, shortfall: { required: 300_000, lacking: 20_000, lost: 3_000 } });
    expect(report.missed).toEqual([]);
  });

  it("혜택을 모르는 카드의 결제는 비교하지 않고, 현금은 대상이 정해진 혜택만 비교한다", () => {
    const methods = [
      card("b", benefits({ rules: [rule(), rule({ all: true, categoryIds: [], tiers: [{ minSpend: 0, value: 1, monthlyCap: null }] })] })),
      card("unknown", null), card("cash", null, { type: "cash", cardKind: null }),
    ];
    const cashMeal = tx({ paymentMethodId: "cash" });
    const report = benefitReport({ month: "2026-11", paymentMethods: methods, categories, transactions: [cashMeal, tx({ paymentMethodId: "cash", categoryId: TAX }), tx({ paymentMethodId: "unknown" })] });
    expect(report.missed.map((m) => m.transaction.id)).toEqual([cashMeal.id]);
    expect(report.unregistered.map((u) => [u.method.id, u.count])).toEqual([["unknown", 1]]);
  });

  it("배우자가 쓴 건은 배우자가 쓸 수 있는 카드와만 비교한다", () => {
    const methods = [card("mine", benefits({ rules: [rule()] }), { holderMemberId: "me" }), card("spouse", benefits(), { holderMemberId: "spouse" })];
    const run = (memberId: string) => benefitReport({ month: "2026-11", paymentMethods: methods, categories, transactions: [tx({ paymentMethodId: "spouse", memberId })] }).missedTotal;
    expect(run("spouse")).toBe(0);
    expect(run("me")).toBe(1_000);
  });
});

describe("혜택 형식", () => {
  it("소분류 이름을 그대로 적으면 그 분류를 찾고, 여럿이거나 대분류면 정하지 않는다", () => {
    const twice = [...categories, cat("x", FIN, "기타"), cat("y", FOOD, "기타")];
    expect(["외식", "카페", " 카페/간식 ", "기타", "식비", "한우식당", ""].map((n) => categoryByName(n, twice))).toEqual([OUT, CAFE, CAFE, null, null, null, null]);
  });

  it("대상이 없거나 구간이 겹치거나 100%를 넘으면 거절한다", () => {
    const ok = (r: Partial<BenefitRule>) => cardBenefitsSchema.safeParse(benefits({ rules: [rule(r)] })).success;
    expect(ok({})).toBe(true);
    expect(ok({ categoryIds: [] })).toBe(false);
    expect(ok({ tiers: [{ minSpend: 0, value: 1, monthlyCap: null }, { minSpend: 0, value: 2, monthlyCap: null }] })).toBe(false);
    expect(ok({ tiers: [{ minSpend: 0, value: 101, monthlyCap: null }] })).toBe(false);
  });

  it("AI 응답의 분류 이름을 번호로 바꾸고, 쓸 수 없는 혜택은 이름을 알린다", () => {
    const raw = {
      rules: [
        { name: "외식 10%", kind: "discount", unit: "percent", all: false, categories: ["식비 > 외식", "없는 분류"], keywords: ["스타벅스", "스타벅스"], tiers: [{ minSpend: 300000, value: 10, monthlyCap: 10000 }] },
        { name: "대상 없음", unit: "percent", categories: ["없는 분류"], tiers: [{ minSpend: 0, value: 5 }] },
      ],
      totalCaps: [{ minSpend: 300000, monthlyCap: 20000 }],
      excludedCategories: ["금융"],
    };
    const result = cardBenefitsFromAi(raw, categories, generateId)!;
    expect(result.skipped).toEqual(["대상 없음"]);
    expect(result.benefits).toMatchObject({ excludedCategoryIds: [FIN], totalCaps: [{ minSpend: 300000, monthlyCap: 20000 }], rules: [{ categoryIds: [OUT], keywords: ["스타벅스"], days: "all", minAmount: null }] });
    expect(result.packages).toEqual([]);
    expect(cardBenefitsFromAi({ foo: 1 }, categories, generateId)).toBeNull();
  });

  it("묶음을 고르는 카드는 고른 묶음과 공통 혜택만 남긴다", () => {
    const one = (name: string, option: string | null) => ({ name, unit: "percent", keywords: [name], tiers: [{ value: 1 }], option });
    const result = cardBenefitsFromAi({ rules: [one("카페", "일상팩"), one("네이버", "온라인팩"), one("편의점", "일상팩 "), one("기본", null)] }, categories, generateId)!;
    expect(result.packages.map((p) => p.name)).toEqual(["일상팩", "온라인팩"]);
    expect(["일상팩", "온라인팩"].map((n) => pickPackage(result, n).rules.map((r) => r.name))).toEqual([["카페", "편의점", "기본"], ["네이버", "기본"]]);
    expect(cardBenefitsFromAi({ rules: [one("카페", "일상팩"), one("기본", null)] }, categories, generateId)!.packages).toEqual([]);
  });
});
