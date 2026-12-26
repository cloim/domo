import { describe, expect, it } from "vitest";
import { amountAppearsIn, detectNotification, findDuplicate, groupDuplicateNotifications, matchPaymentHint } from "./notify-heuristic.ts";

// 상호, 이름과 번호는 모두 지어낸 것이다.
const at = "2026-12-26T14:10";
const detect = (title: string, text: string, postedAt = at) => detectNotification(title, text, postedAt);

describe("무설정 금융 알림 인식", () => {
  it.each([
    ["카드 승인", "KB국민카드", "KB국민카드 1234 승인\n23,400원 일시불\n12/26 14:08\n(주)달빛식당\n누적 1,240,500원", { txType: "expense", amount: 23400, counterparty: "(주)달빛식당", occurredAt: "2026-12-26T14:08", paymentHint: "KB국민카드 1234" }],
    ["문자 승인", "15440000", "[Web발신]\n신한체크승인 김*늘(1234) 12/26 14:08 (금액)8,200원 별빛분식", { txType: "expense", amount: 8200, counterparty: "별빛분식" }],
    ["간편결제", "토스", "초록고래커피에서 5,500원을 썼어요\n남은 돈 120,000원", { txType: "expense", amount: 5500, counterparty: "초록고래커피" }],
    ["할부", "신한카드", "신한카드(1234)승인 김*늘님 450,000원(3개월)12/26 14:08 나래가구 누적1,450,000원", { txType: "expense", amount: 450000, installmentMonths: 3, counterparty: "나래가구" }],
    ["해외결제", "카드", "해외승인 USD 12.50 (17,300원) 12/26 14:08 EXAMPLE STORE", { txType: "expense", amount: 17300, foreignAmount: "USD 12.50", counterparty: "EXAMPLE STORE" }],
    ["입금", "은행", "입금 50,000원 김하늘 잔액 1,250,000원", { txType: "income", kind: "income", amount: 50000 }],
    ["타인이체", "은행", "김하늘님에게 30,000원을 보냈어요", { txType: "transfer_external", kind: "expense", amount: 30000, counterparty: "김하늘", shouldRegister: true }],
    ["내부이체", "은행", "내 계좌로 100,000원 이체 완료", { txType: "transfer_internal", shouldRegister: false }],
    ["취소", "카드", "[카드] 승인취소 12,000원 12/26 14:08 달빛식당", { txType: "cancel", isCancel: true, amount: 12000 }],
    ["부분취소", "카드", "부분취소 5,000원\n원거래 20,000원\n달빛식당", { txType: "partial_cancel", isCancel: true, amount: 5000 }],
    ["상호에 배달이 든 승인", "카드", "승인 23,000원 12/26 14:08 배달의민족", { txType: "expense", amount: 23000, counterparty: "배달의민족" }],
    ["상호에 할인이 든 승인", "카드", "승인 23,000원 12/26 14:08 행복할인마트", { txType: "expense", amount: 23000, counterparty: "행복할인마트" }],
  ])("%s", (_name, title, text, expected) => expect(detect(title, text)).toMatchObject(expected));

  it.each([
    ["광고", "(광고) 카드", "지금 결제하면 5,000원 할인"],
    ["혜택", "카드", "이번 달 받은 혜택 12,000원"],
    ["실적", "카드", "전월 실적까지 120,000원 남았습니다"],
    ["인증번호", "카드", "인증번호 [123456] 25,000원 결제"],
    ["배송", "쇼핑", "주문하신 상품(23,000원)이 배송을 시작했습니다"],
    ["예정", "카드", "12월 결제예정금액 340,000원"],
    ["거절", "카드", "잔액부족으로 12,000원 승인이 거절되었습니다"],
    ["금액 없음", "카드", "카드 이용 안내"],
    ["대화", "김하늘", "내일 점심 같이 먹자"],
  ])("거래가 아닌 %s 알림은 넘긴다", (_name, title, text) => expect(detect(title, text)).toBeNull());

  it("외화만 적힌 결제는 원화 금액을 지어내지 않는다", () => {
    expect(detect("카드", "해외승인 USD 12.50 EXAMPLE STORE")).toMatchObject({ txType: "expense", amount: null, foreignAmount: "USD 12.50" });
  });

  it("돌려준 금액은 언제나 원문에 있는 양수다", () => {
    const text = "승인 0원\n1,234원 결제 달빛식당 잔액 99,000원";
    expect(detect("카드", text)!.amount).toBe(1234);
    expect(amountAppearsIn(text, 1234)).toBe(true);
    expect(amountAppearsIn(text, 234)).toBe(false);
    expect(detect("카드", "승인 0원 달빛식당")).toBeNull();
  });

  it("날짜 없이 온 자정 전 결제는 전날로 본다", () => {
    expect(detect("카드", "23:58 7,000원 승인 별빛편의점", "2026-01-01T00:02")!.occurredAt).toBe("2025-12-31T23:58");
    expect(detect("카드", "7,000원 승인 별빛편의점")!.occurredAt).toBe(at);
  });

  it("규칙이 느려질 만한 긴 원문도 바로 끝낸다", () => {
    const start = performance.now();
    for (const unit of ["승인취소", " ", "\n ", "12-**-***", "9", "(", "KB카드 ", "누적금액 : (", "일시불 "]) detect("카드", `1,000원 결제 ${unit.repeat(4000 / unit.length)}`);
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("지출수단 찾기", () => {
  const methods = [
    { id: "a", issuer: "신한카드", last4: "1234", archived: false }, { id: "b", issuer: "신한카드", last4: "5678", archived: false },
    { id: "c", issuer: "KB국민카드", last4: null, archived: false }, { id: "d", issuer: "삼성카드", last4: "9999", archived: true },
  ];
  it("끝번호나 카드사가 하나로 정해질 때만 고른다", () => {
    expect(matchPaymentHint("신한카드(1234)", methods)?.id).toBe("a");
    expect(matchPaymentHint("신한카드", methods)).toBeNull();
    expect(matchPaymentHint("KB국민", methods)?.id).toBe("c");
    expect(matchPaymentHint("신한카드(0000)", methods)).toBeNull();
    expect(matchPaymentHint("삼성9999", methods)).toBeNull();
    expect(matchPaymentHint(null, methods)).toBeNull();
  });
});

describe("앱 간 중복 묶음", () => {
  const n = (id: string, packageName: string, seconds: number, over: object = {}) => ({ id, packageName, postedAt: seconds * 1000, kind: "expense" as const, amount: 12000, isCancel: false, ...over });

  it("다른 앱에서 3분 안에 온 같은 금액의 알림을 한 묶음으로 표시한다", () => {
    const groups = groupDuplicateNotifications([n("card", "card.app", 0), n("sms", "sms.app", 40), n("pay", "pay.app", 170), n("late", "bank.app", 181 + 170)]);
    expect([...groups]).toEqual([["card", "card"], ["sms", "card"], ["pay", "card"]]);
  });

  it("같은 앱, 다른 금액, 취소 여부나 종류가 다르면 묶지 않는다", () => {
    expect(groupDuplicateNotifications([n("a", "card.app", 0), n("b", "card.app", 10)]).size).toBe(0);
    expect(groupDuplicateNotifications([n("a", "card.app", 0), n("b", "sms.app", 10, { amount: 12001 })]).size).toBe(0);
    expect(groupDuplicateNotifications([n("a", "card.app", 0), n("b", "sms.app", 10, { isCancel: true })]).size).toBe(0);
    expect(groupDuplicateNotifications([n("a", "card.app", 0), n("b", "bank.app", 10, { kind: "income" })]).size).toBe(0);
    expect(groupDuplicateNotifications([n("a", "card.app", 0, { isCancel: true }), n("b", "sms.app", 10, { isCancel: true })]).size).toBe(2);
  });

  it("같은 금액을 연달아 두 번 결제하면 두 묶음으로 나눈다", () => {
    const groups = groupDuplicateNotifications([n("card1", "card.app", 0), n("sms1", "sms.app", 5), n("card2", "card.app", 60), n("sms2", "sms.app", 65)]);
    expect(groups.get("sms1")).toBe("card1");
    expect(groups.get("sms2")).toBe(groups.get("card2"));
    expect(groups.get("sms2")).not.toBe(groups.get("sms1"));
  });

  it("간격을 바꿀 수 있다", () => {
    const other = { ...n("b", "sms.app", 0), duplicateGroupId: null };
    expect(findDuplicate(n("a", "card.app", 200), [other])).toBeNull();
    expect(findDuplicate(n("a", "card.app", 200), [other], 5 * 60_000)?.id).toBe("b");
  });
});
