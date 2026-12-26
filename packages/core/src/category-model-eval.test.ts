import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import fixture from "../fixtures/category-model.json" with { type: "json" };
import { categoryModelSchema, prepareCategoryModel, scoreCategoryModel, type CategoryBlend } from "./category-linear.ts";

const script = fileURLToPath(new URL("../../../scripts/category-model-eval.mjs", import.meta.url));

/** 서로 닮지 않은 지어낸 상호. 글자가 하나도 겹치지 않아 이력에서 찾을 수 없다. */
const unseen = (n: number) => String.fromCharCode(...Array.from({ length: 4 }, (_, i) => 0xac00 + n * 4 + i));

describe("학습 스크립트의 결합 비중 보정", () => {
  it("닮은 이력이 없는 구간에서 동점을 정답으로 세지 않고 모델을 믿는다", () => {
    const artifact = fixture.models[0]!.artifact;
    const model = prepareCategoryModel(categoryModelSchema.parse(artifact));
    // 모델이 세 번에 두 번 맞는 기록. 모두 처음 보는 상호라 이력만 쓰면 모든 분류가 동점이 된다.
    const rows = Array.from({ length: 180 }, (_, n) => {
      const input = { counterparty: unseen(n), amount: 3000 + n * 700, paymentMethodId: null, occurredAt: `2026-0${1 + Math.floor(n / 30)}-${String(1 + (n % 28)).padStart(2, "0")}T12:00` };
      const scores = Array.from(scoreCategoryModel(model, input));
      const best = scores.indexOf(Math.max(...scores));
      return { ...input, kind: "expense", memo: null, auto: false, categoryId: artifact.classes[n % 3 ? best : (best + 1) % artifact.classes.length] };
    });
    const job = { artifact, rows, categories: fixture.categories, calibrateFrom: 0, testFrom: 120, withMemo: false };
    const { blend, metrics } = JSON.parse(execFileSync(process.execPath, [script, "calibrate"], { input: JSON.stringify(job), encoding: "utf8" })) as { blend: CategoryBlend; metrics: { calibrated: number; top1: number } };
    const { history, keyword } = blend.weights[0]!;
    expect(metrics.calibrated).toBe(120);
    expect(history).toBeLessThan(1);
    expect(1 - history - keyword).toBeGreaterThan(0);
    expect(metrics.top1).toBeCloseTo(2 / 3, 2);
  }, 30_000);
});
