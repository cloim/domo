import { describe, expect, it } from "vitest";
import fixture from "../fixtures/category-model.json" with { type: "json" };
import { categoryModelSchema, prepareCategoryModel, scoreCategoryModel, softmax } from "./category-linear.ts";
import { suggestCategories, type CategorizeHistory } from "./categorize.ts";
import type { Category } from "./ledger.ts";

const categories = fixture.categories.map((c, i) => ({ ...c, sortOrder: i })) as Category[];
const models = fixture.models.map((m) => ({ ...m, model: prepareCategoryModel(categoryModelSchema.parse(m.artifact)) }));
const top = (scores: ArrayLike<number>) => Array.from(scores).indexOf(Math.max(...Array.from(scores)));

describe("선형 분류 모델 추론", () => {
  it.each(models)("$artifact.mode 모델의 점수가 학습 스크립트(Python)와 같다", ({ model, samples }) => {
    expect(samples.length).toBeGreaterThan(10);
    for (const { input, scores } of samples) {
      const own = scoreCategoryModel(model, input);
      own.forEach((v, i) => expect(v).toBeCloseTo(scores[i]!, 4));
      expect(top(own)).toBe(top(scores));
    }
  });

  it("크기, 분류와 가중치가 어긋난 모델은 거절한다", () => {
    const good = fixture.models[0]!.artifact;
    expect(categoryModelSchema.safeParse(good).success).toBe(true);
    for (const bad of [
      { ...good, format: 2 }, { ...good, coef: good.coef.slice(4) }, { ...good, classes: [good.classes[0], ...good.classes.slice(0, -1)] },
      { ...good, rowScale: good.rowScale.slice(1) }, { ...good, mode: "with_memo" }, { ...good, contextOff: good.contextOff - 1 },
      { ...good, chars: { ...good.chars, off: good.nfeat } }, { ...good, version: "<script>" },
    ]) expect(categoryModelSchema.safeParse(bad).success).toBe(false);
  });

  it("모르는 상호, 빈 값과 0원에도 유한한 점수를 낸다", () => {
    for (const input of [{ occurredAt: "2026-01-01T00:00" }, { counterparty: "\u{1F600}", memo: "", amount: 0, occurredAt: "2026-02-28T23:59" }]) {
      const p = softmax(scoreCategoryModel(models[1]!.model, input));
      expect(p.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
    }
  });
});

describe("이력, 키워드와 모델의 결합 추천", () => {
  const { model } = models[0]!;
  const cafe = categories.find((c) => c.name === "카페/간식")!.id;
  const now = new Date("2026-01-05T12:00:00");
  const input = { kind: "expense" as const, counterparty: "초록고래커피", amount: 5500, occurredAt: "2026-01-05T12:00" };

  it("상위 3개 확률이 내려가는 순서이고 합이 1을 넘지 않으며 모델 버전을 남긴다", () => {
    const s = suggestCategories(input, [], categories, { model, now })!;
    expect(s).toMatchObject({ categoryId: cafe, modelVersion: "fixture-no_memo", paymentMethodId: null });
    expect(s.top3).toHaveLength(3);
    expect(s.top3[0]).toMatchObject({ categoryId: cafe, confidence: s.confidence });
    expect(s.top3.map((c) => c.confidence)).toEqual(s.top3.map((c) => c.confidence).sort((a, b) => b - a));
    expect(s.top3.reduce((a, c) => a + c.confidence, 0)).toBeLessThanOrEqual(1.0001);
    expect(s.autoSelectRecommended).toBe(s.confidence >= 0.9);
  });

  it("보관한 분류는 모델이 가장 높게 보아도 빼고, 다른 종류의 기록에는 모델을 쓰지 않는다", () => {
    const archived = categories.map((c) => (c.id === cafe ? { ...c, archived: true } : c));
    const s = suggestCategories(input, [], archived, { model, now })!;
    expect(s.top3.map((c) => c.categoryId)).not.toContain(cafe);
    expect(suggestCategories({ ...input, kind: "income" }, [], categories, { model, now })).toBeNull();
  });

  it("모델이 배우지 못한 분류도 지난 기록이 있으면 후보에 넣고 지출수단을 이어받는다", () => {
    const added = [...categories, { id: "new", parentId: categories[0]!.id, name: "새 분류", kind: "expense" as const, sortOrder: 9, archived: false }];
    const history: CategorizeHistory[] = Array.from({ length: 5 }, (_, i) => ({ kind: "expense", counterparty: "처음 온 곳", memo: null, amount: 9000, categoryId: "new", paymentMethodId: "card", occurredAt: `2026-01-0${i + 1}T10:00` }));
    const blend = { linearTemperature: 1, temperature: 1, weights: Array(4).fill({ history: 0.9, keyword: 0 }) };
    expect(suggestCategories({ ...input, counterparty: "처음 온 곳" }, history, added, { model: { ...model, blend }, now })).toMatchObject({ categoryId: "new", source: "history", paymentMethodId: "card" });
  });
});
