import { describe, expect, it } from "vitest";
import { groupPendingRegistrations, likelyExcludeReason, type PendingRegistration } from "./notifyPending.ts";

const item = (id: string, extra: Partial<PendingRegistration> = {}): PendingRegistration => ({
  id, deviceId: "device", eventKey: id, packageName: "bank.app", postedAt: 0,
  prefill: { kind: "expense", amount: 1000, counterparty: "가게", memo: null, occurredAt: "2026-12-26T12:00", paymentMethodId: null, categoryId: null },
  ...extra,
});

describe("등록 대기함 묶음", () => {
  it("중복 의심 알림을 먼저 나온 자리에 모으고 나머지 순서는 지킨다", () => {
    const groups = groupPendingRegistrations([item("a", { duplicateGroupId: "g" }), item("b"), item("c", { duplicateGroupId: "g" }), item("d", { duplicateGroupId: null })]);
    expect(groups.map((g) => g.map((i) => i.id))).toEqual([["a", "c"], ["b"], ["d"]]);
  });
  it("알림 상태로 제외하는 까닭을 짐작한다", () => {
    expect(likelyExcludeReason(item("a"))).toBeNull();
    expect(likelyExcludeReason(item("a", { duplicateGroupId: "g" }))).toBe("duplicate");
    expect(likelyExcludeReason(item("a", { isCancel: true, duplicateGroupId: "g" }))).toBe("cancel");
  });
});
