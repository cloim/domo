import { describe, expect, it } from "vitest";
import { BASELINE_VERSION, suggestCategories, suggestCategory, type CategorizeHistory } from "./categorize.ts";
import { DEFAULT_CATEGORIES } from "./defaults.ts";
import type { Category } from "./ledger.ts";

/** 기본 분류 체계를 그대로 만든다. 소분류 id는 "대분류/소분류" 다. */
const categories: Category[] = (["expense", "income"] as const).flatMap((kind) =>
  DEFAULT_CATEGORIES[kind].flatMap(([parent, children], i) => [
    { id: `${kind}:${parent}`, parentId: null, name: parent, kind, sortOrder: i, archived: false },
    ...children.map((child, j) => ({ id: `${parent}/${child}`, parentId: `${kind}:${parent}`, name: child, kind, sortOrder: j, archived: false })),
  ]),
);
const now = new Date("2026-12-12T12:00:00");
const h = (over: Partial<CategorizeHistory>): CategorizeHistory => ({
  kind: "expense", counterparty: "마트", memo: null, amount: 10000, categoryId: "식비/장보기", paymentMethodId: "card", occurredAt: "2026-12-01T10:00", ...over,
});
const suggest = (input: Parameters<typeof suggestCategory>[0], history: CategorizeHistory[] = []) => suggestCategory(input, history, categories, now);

describe("분류 자동 지정", () => {
  it("같은 거래처의 지난 분류와 지출수단을 따른다", () => {
    expect(suggest({ kind: "expense", counterparty: "동네 정육점" }, [h({ counterparty: "동네 정육점", categoryId: "식비/장보기" })])).toEqual({ categoryId: "식비/장보기", paymentMethodId: "card", source: "history" });
  });

  it("법인 표기, 대소문자, 지점 이름이 달라도 같은 상호로 본다", () => {
    const history = [h({ counterparty: "스타벅스 강남역점", categoryId: "식비/카페/간식" }), h({ counterparty: "(주)우리동네빵집", categoryId: "식비/외식" })];
    expect(suggest({ kind: "expense", counterparty: "스타벅스 역삼점" }, history)?.categoryId).toBe("식비/카페/간식");
    expect(suggest({ kind: "expense", counterparty: "우리동네빵집" }, history)).toMatchObject({ categoryId: "식비/외식", source: "history" });
  });

  it("같은 거래처라도 금액이 같은 지난 기록의 분류를 고른다", () => {
    const history = [
      ...Array.from({ length: 6 }, (_, i) => h({ counterparty: "쿠팡", amount: 20000 + i * 7000, categoryId: "생활용품/생활잡화", occurredAt: `2026-11-${String(10 + i).padStart(2, "0")}T10:00` })),
      ...Array.from({ length: 3 }, (_, i) => h({ counterparty: "쿠팡", amount: 7890, categoryId: "문화/여가/구독/스트리밍", occurredAt: `2026-${String(9 + i).padStart(2, "0")}-05T00:00` })),
    ];
    expect(suggest({ kind: "expense", counterparty: "쿠팡", amount: 7890 }, history)?.categoryId).toBe("문화/여가/구독/스트리밍");
    expect(suggest({ kind: "expense", counterparty: "쿠팡", amount: 35000 }, history)?.categoryId).toBe("생활용품/생활잡화");
  });

  it("같은 거래처라도 지출내용이 같은 지난 기록의 분류를 고른다", () => {
    const history = [
      h({ counterparty: "다이소", memo: "주방세제", categoryId: "생활용품/주방/욕실" }),
      h({ counterparty: "다이소", memo: "주방세제", categoryId: "생활용품/주방/욕실", occurredAt: "2026-11-01T10:00" }),
      h({ counterparty: "다이소", memo: "볼펜, 노트", categoryId: "생활용품/문구/사무" }),
    ];
    expect(suggest({ kind: "expense", counterparty: "다이소", memo: "볼펜" }, history)?.categoryId).toBe("생활용품/문구/사무");
    expect(suggest({ kind: "expense", counterparty: "다이소", memo: "주방세제" }, history)?.categoryId).toBe("생활용품/주방/욕실");
  });

  it("거래처가 처음이어도 지출내용이 같은 지난 기록을 따른다", () => {
    expect(suggest({ kind: "expense", counterparty: "네이버페이", memo: "강아지 사료" }, [h({ counterparty: "스마트스토어", memo: "강아지 사료", categoryId: "생활용품/기타" })])?.categoryId).toBe("생활용품/기타");
  });

  it("최근에 바꾼 분류를 오래된 분류보다 앞세운다", () => {
    const history = [
      h({ counterparty: "헬스장", categoryId: "건강/의료/기타", occurredAt: "2025-06-01T10:00" }),
      h({ counterparty: "헬스장", categoryId: "건강/의료/기타", occurredAt: "2025-07-01T10:00" }),
      h({ counterparty: "헬스장", categoryId: "건강/의료/운동/헬스", occurredAt: "2026-12-01T10:00" }),
    ];
    expect(suggest({ kind: "expense", counterparty: "헬스장" }, history)?.categoryId).toBe("건강/의료/운동/헬스");
  });

  it("지난 기록이 없으면 상호와 품목 키워드로 기본 분류를 찾는다", () => {
    const cases: [Parameters<typeof suggest>[0], string][] = [
      [{ kind: "expense", counterparty: "배달의민족" }, "식비/배달"],
      [{ kind: "expense", counterparty: "쿠팡이츠" }, "식비/배달"],
      [{ kind: "expense", counterparty: "이마트24 역삼점" }, "식비/카페/간식"],
      [{ kind: "expense", counterparty: "이마트 성수점" }, "식비/장보기"],
      [{ kind: "expense", counterparty: "행복마트" }, "식비/장보기"],
      [{ kind: "expense", counterparty: "GS칼텍스 강남주유소" }, "교통/차량/주유"],
      [{ kind: "expense", counterparty: "카카오T" }, "교통/차량/택시/렌트"],
      [{ kind: "expense", counterparty: "NETFLIX.COM" }, "문화/여가/구독/스트리밍"],
      [{ kind: "expense", counterparty: "온누리약국" }, "건강/의료/약국/의약품"],
      [{ kind: "expense", counterparty: "KT 통신요금" }, "주거/통신/통신비"],
      [{ kind: "expense", counterparty: "코레일 KTX" }, "교통/차량/대중교통"],
      [{ kind: "expense", counterparty: "이자카야 하루" }, "식비/술/유흥"],
      [{ kind: "income", counterparty: "회사", memo: "11월 급여" }, "근로소득/급여"],
      [{ kind: "income", counterparty: "당근마켓" }, "기타소득/중고판매"],
    ];
    for (const [input, expected] of cases) expect(suggest(input)?.categoryId, input.counterparty ?? "").toBe(expected);
  });

  it("스마트스토어처럼 키워드 일부만 겹치는 상호는 잘못 고르지 않는다", () => {
    expect(suggest({ kind: "expense", counterparty: "네이버페이 스마트스토어" })).toBeNull();
  });

  it("지출내용의 품목을 거래처보다 먼저 본다", () => {
    expect(suggest({ kind: "expense", counterparty: "쿠팡", memo: "기저귀" })?.categoryId).toBe("교육/육아/육아용품");
  });

  it("지난 기록이 어렴풋하면 키워드를, 확실하면 지난 기록을 따른다", () => {
    const history = [h({ counterparty: "이마트", categoryId: "식비/장보기" })];
    expect(suggest({ kind: "expense", counterparty: "이마트" }, [h({ counterparty: "이마트", categoryId: "생활용품/생활잡화" })])?.categoryId).toBe("생활용품/생활잡화");
    expect(suggest({ kind: "expense", counterparty: "GS25" }, history)?.categoryId).toBe("식비/카페/간식");
  });

  it("보관한 분류, 다른 종류의 기록과 대분류는 추천하지 않는다", () => {
    const archived = categories.map((c) => (c.id === "식비/장보기" ? { ...c, archived: true } : c));
    expect(suggestCategory({ kind: "expense", counterparty: "동네 정육점" }, [h({ counterparty: "동네 정육점" })], archived, now)).toBeNull();
    expect(suggest({ kind: "income", counterparty: "동네 정육점" }, [h({ counterparty: "동네 정육점" })])).toBeNull();
    expect(suggest({ kind: "expense", counterparty: "" }, [h({})])).toBeNull();
  });
});

describe("모델 없는 상위 3개 추천", () => {
  const top3 = (input: Parameters<typeof suggestCategories>[0], history: CategorizeHistory[] = [], list = categories) => suggestCategories(input, history, list, { now });
  const repeat = (n: number, over: Partial<CategorizeHistory>) => Array.from({ length: n }, (_, i) => h({ occurredAt: `2026-12-${String(11 - i).padStart(2, "0")}T10:00`, ...over }));

  it("1순위는 기존 추천과 같고 다른 이력과 키워드 후보를 이어 준다", () => {
    const history = [...repeat(4, { counterparty: "쿠팡", categoryId: "생활용품/생활잡화" }), ...repeat(2, { counterparty: "쿠팡", categoryId: "식비/장보기" })];
    const input = { kind: "expense" as const, counterparty: "쿠팡", memo: "기저귀" };
    const s = top3(input, history)!;
    expect(s.top3.map((c) => c.categoryId)).toEqual(["생활용품/생활잡화", "식비/장보기", "교육/육아/육아용품"]);
    expect(s).toMatchObject({ ...suggest(input, history), modelVersion: BASELINE_VERSION, confidence: s.top3[0]!.confidence });
    expect(s.top3.reduce((a, c) => a + c.confidence, 0)).toBeLessThanOrEqual(1);
    expect(s.top3.at(-1)!.source).toBe("keyword");
  });

  it("같은 분류가 여러 번 이어진 거래처만 자동 선택을 권한다", () => {
    const same = { counterparty: "동네 정육점", categoryId: "식비/장보기" };
    const input = { kind: "expense" as const, counterparty: "동네 정육점" };
    expect(top3(input, repeat(6, same))).toMatchObject({ autoSelectRecommended: true });
    expect(top3(input, repeat(1, { ...same, categoryId: "식비/외식" }))).toMatchObject({ autoSelectRecommended: false, categoryId: "식비/외식" });
    expect(top3(input, [...repeat(5, same), ...repeat(4, { ...same, categoryId: "식비/외식" })])!.autoSelectRecommended).toBe(false);
    // 처음 보는 거래처는 키워드만으로 자동 선택하지 않는다.
    expect(top3({ kind: "expense", counterparty: "온누리약국" })).toMatchObject({ source: "keyword", autoSelectRecommended: false });
  });

  it("보관한 분류는 모든 후보에서 빠진다", () => {
    const history = [...repeat(3, { counterparty: "쿠팡", categoryId: "생활용품/생활잡화" }), ...repeat(2, { counterparty: "쿠팡", categoryId: "식비/장보기" })];
    const archived = categories.map((c) => (c.id === "생활용품/생활잡화" ? { ...c, archived: true } : c));
    expect(top3({ kind: "expense", counterparty: "쿠팡" }, history, archived)!.top3.map((c) => c.categoryId)).toEqual(["식비/장보기"]);
  });

  it("추천할 근거가 없으면 null 이다", () => {
    expect(top3({ kind: "expense", counterparty: "없는 곳" })).toBeNull();
    expect(top3({ kind: "expense", counterparty: " " }, repeat(1, {}))).toBeNull();
  });
});
