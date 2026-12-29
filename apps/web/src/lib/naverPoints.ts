import { Capacitor, registerPlugin } from "@capacitor/core";
import { matchNaverPoints, naverCards, naverStatement, shiftMonth, type NaverMatch, type Transaction, type YearMonth } from "@domo/core";
import { useMemo, useSyncExternalStore } from "react";
import { z } from "zod";
import { session } from "./api.ts";
import type { HouseholdData } from "./queries.ts";

const reader = registerPlugin<{ read(options: { member: string }): Promise<unknown> }>("NaverPoints");
const available = Capacitor.getPlatform() === "android" && Capacitor.isPluginAvailable("NaverPoints");
const changed = "domo:naver-points";
const saved = z.object({ cardId: z.string(), statement: naverStatement, readAt: z.number() });

function subscribe(notify: () => void) {
  window.addEventListener(changed, notify);
  return () => window.removeEventListener(changed, notify);
}

function useStatement(prefix: string, month: YearMonth) {
  const key = prefix && prefix + month;
  const raw = useSyncExternalStore(subscribe, () => key ? localStorage.getItem(key) : null);
  return useMemo(() => {
    if (!raw) return null;
    try {
      const data = saved.parse(JSON.parse(raw));
      return data.statement.month === month ? data : null;
    } catch { return null; }
  }, [raw, month]);
}

/** 월 단위로 교체한다. 거래 편집, 삭제, 새 승인 때마다 연결은 다시 계산한다. */
export function useNaverStatements(data: HouseholdData | undefined, month: YearMonth) {
  const member = data?.me.memberId ?? "";
  const prefix = available && data ? ["domo.naver.v1", data.household.id, member, ""].join(".") : "";
  const cards = useMemo(() => data && prefix ? naverCards(data.paymentMethods, member) : [], [data, member, prefix]);
  const current = useStatement(prefix, month);
  const next = useStatement(prefix, shiftMonth(month, 1));
  const active = !!(current || next) && cards.length > 0;
  const reconcile = useMemo(() => (transactions: Transaction[]) => {
    if (!data || !active) return;
    const matched = new Map<string, NaverMatch>();
    const pending = new Set<string>();
    for (const card of cards) {
      const statements = [current, next].flatMap((v) => v?.cardId === card.id ? [v.statement] : []);
      const result = matchNaverPoints(card, member, statements, transactions, data.categories, month);
      result.matched.forEach((item, id) => matched.set(id, item));
      result.pending.forEach((id) => pending.add(id));
    }
    return { matched, pending };
  }, [data, active, cards, current, next, member, month]);

  async function read(cardId: string) {
    const identity = session.get();
    if (!identity || !prefix || !cards.some((c) => c.id === cardId)) throw new Error("연결할 카드를 확인해 주세요.");
    const result = await reader.read({ member });
    if (z.object({ cancelled: z.literal(true) }).safeParse(result).success) return null;
    if (identity !== session.get()) throw new Error("계정이 변경됐어요. 다시 조회해 주세요.");
    const parsed = naverStatement.safeParse(result);
    if (!parsed.success) throw new Error("월별 적립 합계가 맞지 않아 기존 연결을 유지했어요.");
    const statement = parsed.data;
    if (statement.month !== month) throw new Error("네이버에서 " + month + "월로 바꾸거나 도모에서 " + statement.month + "월을 선택해 주세요.");
    const snapshot = { cardId, statement, readAt: Date.now() };
    localStorage.setItem(prefix + month, JSON.stringify(snapshot));
    window.dispatchEvent(new Event(changed));
    return snapshot;
  }

  function clear() {
    if (!prefix) return;
    localStorage.removeItem(prefix + month);
    window.dispatchEvent(new Event(changed));
  }
  return { cards, current, next, active, reconcile, read, clear };
}
