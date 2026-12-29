import { z } from "zod";
import { isRealDate, monthOf, parseYearMonth, type YearMonth } from "./dates.ts";
import type { Category, PaymentMethod, Transaction } from "./ledger.ts";
import { isCardPayment } from "./summary.ts";

export const naverStatement = z.object({
  month: z.string().refine((value) => !!parseYearMonth(value)),
  expected: z.number().int().nonnegative(),
  items: z.array(z.object({
    date: z.string().refine(isRealDate),
    store: z.string().trim().min(1).max(100),
    points: z.number().int(),
  })).min(1).max(5000),
}).refine(({ month, items, expected }) => items.every((i) => monthOf(i.date) === month)
  && items.reduce((sum, i) => sum + i.points, 0) === expected);

export type NaverStatement = z.infer<typeof naverStatement>;
export interface NaverMatch {
  date: string;
  points: number;
  rate: number;
  ruleId: string;
}
export interface NaverReconciliation {
  matched: Map<string, NaverMatch>;
  pending: Set<string>;
}

function merchant(name: string) {
  const key = name.toLowerCase().replace(/\s|주식회사|\(주\)|㈜/g, "");
  return /^(네이버페이|네이버파이낸셜|네이버쇼핑|스마트스토어|npay|naverpay)$/.test(key) ? "npay" : key;
}

export function naverCards(methods: PaymentMethod[], member: string) {
  return methods.filter((m) => !m.archived && m.type === "card" && m.benefits
    && (m.holderMemberId ? m.holderMemberId === member : !m.holderName)
    && /네이버현대|현대네이버|naver현대/i.test(m.name.replace(/\s|카드/g, ""))
    && m.benefits.rules.some((r) => r.kind === "point" && r.unit === "percent"));
}

const day = (date: string) => Date.parse(date.slice(0, 10)) / 86400000;

/** 매입일은 승인일부터 3일 이내로 한정한다. 순서나 근접도로 동률을 깨지 않는다. */
export function matchNaverPoints(card: PaymentMethod, member: string, statements: NaverStatement[], transactions: Transaction[], categories: Category[], month: YearMonth): NaverReconciliation {
  const matched = new Map<string, NaverMatch>();
  const pending = new Set<string>();
  if (!statements.length || !naverCards([card], member).length) return { matched, pending };
  const rules = card.benefits!.rules.filter((r) => r.kind === "point" && r.unit === "percent");
  const items = statements.flatMap((s) => s.items);
  const reversed = items.filter((i) => i.points < 0);
  const candidates = new Map<string, number>();
  const counts = new Map<number, number>();
  const links: { id: string; index: number; match: NaverMatch }[] = [];
  for (const t of transactions) {
    if (t.paymentMethodId !== card.id || t.kind !== "expense" || t.settlementMethodId || t.amount <= 0 || isCardPayment(t.categoryId, categories)) continue;
    const key = merchant(t.counterparty);
    if (!key) continue;
    const eligible = !!card.holderMemberId || t.memberId === member;
    const visible = monthOf(t.occurredAt) === month && eligible;
    if (visible && key === "npay" && statements.some((s) => s.month === month
      || (day(s.month + "-01") > day(t.occurredAt) && day(s.month + "-01") - day(t.occurredAt) <= 3))) pending.add(t.id);
    items.forEach((row, index) => {
      const lag = day(row.date) - day(t.occurredAt);
      if (row.points <= 0 || lag < 0 || lag > 3 || merchant(row.store) !== key) return;
      for (const rule of rules) {
        if (!rule.all && (key !== "npay" || !rule.keywords.some((k) => merchant(k) === key))) continue;
        for (const rate of new Set(rule.tiers.map((tier) => tier.value))) {
          if (Math.floor(t.amount * Math.round(rate * 1000) / 100_000) !== row.points) continue;
          // 다른 회원의 공용 카드 승인도 후보 수에 포함해 잘못된 단독 연결을 막는다.
          counts.set(index, (counts.get(index) ?? 0) + 1);
          if (!visible) continue;
          const match = { date: row.date, points: row.points, rate, ruleId: rule.id };
          links.push({ id: t.id, index, match });
          candidates.set(t.id, (candidates.get(t.id) ?? 0) + 1);
        }
      }
    });
  }
  for (const { id, index, match } of links) {
    if (counts.get(index) !== 1 || candidates.get(id) !== 1) continue;
    if (reversed.some((r) => merchant(r.store) === merchant(items[index]!.store) && r.date >= match.date && -r.points <= match.points)) continue;
    matched.set(id, match);
    pending.delete(id);
  }
  return { matched, pending };
}
