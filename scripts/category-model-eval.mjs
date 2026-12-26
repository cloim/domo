// train-category-model.py 가 부르는 보조 도구. 운영과 같은 TypeScript 추론 코드로 결합 비중을 맞추고 결과를 확인한다.
// 입력은 표준 입력의 JSON 이고, 가계 데이터가 남지 않도록 파일을 만들지 않는다.
//   node scripts/category-model-eval.mjs calibrate   검증 구간으로 이력, 키워드, 모델의 결합 비중과 확신도를 맞춘다.
//   node scripts/category-model-eval.mjs check       Python 점수와 TypeScript 점수가 같은지 확인한다.
import { AUTO_SELECT_CONFIDENCE, BASELINE_VERSION, blendCategoryEvidence, categoryEvidence, DEFAULT_CATEGORY_BLEND, suggestCategories } from "../packages/core/src/categorize.ts";
import { categoryModelSchema, prepareCategoryModel, scoreCategoryModel, softmax } from "../packages/core/src/category-linear.ts";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const job = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const load = (artifact) => prepareCategoryModel(categoryModelSchema.parse(artifact));

/** 운영 서버가 추천할 때 읽는 지난 기록 수(routes/ledger.ts)와 같다. */
const HISTORY_LIMIT = 3000;
const MAX_EVALUATED = 1200;
/** 구간에 표본이 이보다 적으면 기본 비중을 쓴다. */
const MIN_BUCKET = 30;

const nll = (p) => -Math.log(Math.max(p, 1e-6));
const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);
const best = (values, loss) => values.map((v) => [loss(v), v]).reduce((a, b) => (b[0] < a[0] ? b : a))[1];
/** 정답이 혼자 1순위일 때만 맞은 것으로 센다. 동점을 맞았다고 하면 근거가 없어 모든 분류가 같아지는 비중이 뽑힌다. */
const onlyTop = (p, at) => p.every((v, i) => i === at || v < p[at]);
const TEMPERATURES = Array.from({ length: 41 }, (_, i) => Number((0.3 * 100 ** (i / 40)).toFixed(4)));

function calibrate({ artifact, rows, categories, calibrateFrom, testFrom, withMemo }) {
  const model = load(artifact);
  const evaluate = (from, to) => {
    const step = Math.max(1, Math.ceil((to - from) / MAX_EVALUATED));
    const cases = [];
    for (let i = from; i < to; i += step) {
      const r = rows[i];
      if (r.auto) continue;
      const input = { kind: r.kind, counterparty: r.counterparty, memo: withMemo ? r.memo : null, amount: r.amount, paymentMethodId: r.paymentMethodId, occurredAt: r.occurredAt };
      cases.push({ input, history: rows.slice(Math.max(0, i - HISTORY_LIMIT), i).reverse(), now: new Date(r.occurredAt), answer: r.categoryId });
    }
    return cases;
  };
  const evidence = evaluate(calibrateFrom, testFrom).flatMap(({ input, history, now, answer }) => {
    const e = categoryEvidence(input, history, categories, model, now);
    const at = e ? e.categoryIds.indexOf(answer) : -1;
    return at >= 0 ? [{ e, at }] : [];
  });
  const blend = structuredClone(DEFAULT_CATEGORY_BLEND);
  if (evidence.length >= MIN_BUCKET) {
    blend.linearTemperature = best(TEMPERATURES, (t) => mean(evidence.map(({ e, at }) => nll(softmax(e.linear, t)[at]))));
    const grid = [];
    for (let h = 0; h <= 10; h++) for (const keyword of [0, 0.05, 0.1, 0.2, 0.3, 0.45]) if (h / 10 + keyword <= 1) grid.push({ history: h / 10, keyword });
    blend.weights = blend.weights.map((fallback, bucket) => {
      const own = evidence.filter(({ e }) => e.bucket === bucket);
      if (own.length < MIN_BUCKET) return fallback;
      return best(grid, (w) => {
        const trial = { ...blend, temperature: 1, weights: Array(4).fill(w) };
        return mean(own.map(({ e, at }) => { const p = blendCategoryEvidence(e, trial); return (onlyTop(p, at) ? 0 : 1) + 0.05 * nll(p[at]); }));
      });
    });
    blend.temperature = best(TEMPERATURES, (t) => mean(evidence.map(({ e, at }) => nll(blendCategoryEvidence(e, { ...blend, temperature: t })[at]))));
  }

  // 비중을 맞출 때 쓰지 않은 마지막 구간으로 지표를 낸다.
  const score = (use) => {
    const results = evaluate(testFrom, rows.length).map(({ input, history, now, answer }) => {
      const s = suggestCategories(input, history, categories, { model: use, now });
      return { rank: s ? s.top3.findIndex((c) => c.categoryId === answer) : -1, auto: !!s?.autoSelectRecommended };
    });
    const auto = results.filter((r) => r.auto);
    return { tested: results.length, top1: mean(results.map((r) => +(r.rank === 0))), top3: mean(results.map((r) => +(r.rank >= 0))), autoCoverage: auto.length / (results.length || 1), autoPrecision: auto.length ? mean(auto.map((r) => +(r.rank === 0))) : null };
  };
  const tuned = score({ ...model, blend });
  const baseline = score(null);
  const fixed = (v) => (v === null ? null : Number(v.toFixed(4)));
  return {
    blend,
    metrics: { calibrated: evidence.length, tested: tuned.tested, top1: fixed(tuned.top1), top3: fixed(tuned.top3), autoThreshold: AUTO_SELECT_CONFIDENCE, autoCoverage: fixed(tuned.autoCoverage), autoPrecision: fixed(tuned.autoPrecision), baseline: BASELINE_VERSION, baselineTop1: fixed(baseline.top1), baselineTop3: fixed(baseline.top3) },
  };
}

function check({ artifact, samples }) {
  const model = load(artifact);
  let maxDiff = 0;
  let top1 = 0;
  for (const { input, scores } of samples) {
    const own = [...scoreCategoryModel(model, input)];
    maxDiff = Math.max(maxDiff, ...own.map((v, i) => Math.abs(v - scores[i])));
    if (own.indexOf(Math.max(...own)) === scores.indexOf(Math.max(...scores))) top1++;
  }
  return { samples: samples.length, maxDiff, top1 };
}

const run = { calibrate, check }[process.argv[2]];
if (!run) throw new Error("calibrate 또는 check 를 지정해 주세요.");
process.stdout.write(JSON.stringify(run(job)));
