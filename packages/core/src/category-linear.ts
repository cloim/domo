import { z } from "zod";

/**
 * 가계별로 학습한 선형 분류기(LinearSVC)를 추론한다. 외부 ML 런타임 없이 순수 TypeScript로만 계산한다.
 * 특징 추출 규칙은 scripts/train-category-model.py 와 한 글자도 다르면 안 된다. 한쪽을 고치면 다른 쪽과
 * CATEGORY_MODEL_FORMAT 을 함께 고치고, 학습 스크립트의 --self-test 로 두 결과가 같은지 확인한다.
 */
export const CATEGORY_MODEL_FORMAT = 1;

/** 내용(메모)을 쓰지 않는 모델과 쓰는 모델을 따로 둔다. */
export const categoryModelModes = ["no_memo", "with_memo"] as const;
export type CategoryModelMode = (typeof categoryModelModes)[number];

const MAX_FEATURES = 400_000;
const MAX_CLASSES = 500;
/** 금액 구간, 지출수단, 요일, 시간대, 정확한 금액, 상호, 상호와 금액 구간 */
const CATEGORICAL_COUNT = 7;
/** 금액 크기와 끝자리, 요일과 시각 주기 */
const CONTEXT_COUNT = 9;
const CONTEXT_SCALE = 0.5;

const finite = z.number().finite();
const offset = z.number().int().min(0).max(MAX_FEATURES);
const textBlock = z.object({ off: offset, scale: finite, vocab: z.array(z.string().max(200)).max(MAX_FEATURES), idf: z.array(finite).max(MAX_FEATURES) });
const share = z.number().min(0).max(1);

/** 지난 기록, 키워드, 선형 모델을 섞는 비중. 지난 기록이 닮은 정도(4구간)마다 다르다. 남는 비중이 선형 모델 몫이다. */
export const categoryBlendSchema = z.object({
  linearTemperature: z.number().positive().max(1000),
  weights: z.array(z.object({ history: share, keyword: share }).refine((w) => w.history + w.keyword <= 1.000001, "결합 비중의 합이 1을 넘습니다.")).length(4),
  temperature: z.number().positive().max(1000),
});
export type CategoryBlend = z.infer<typeof categoryBlendSchema>;

/** 학습 스크립트가 만들고 서버가 DB에 보관하는 모델 파일(gzip JSON)의 내용 */
export const categoryModelSchema = z
  .object({
    format: z.literal(CATEGORY_MODEL_FORMAT),
    mode: z.enum(categoryModelModes),
    version: z.string().regex(/^[\w.:-]{1,64}$/),
    trainedAt: z.iso.datetime({ offset: true }),
    metrics: z.record(z.string().max(60), z.union([finite, z.string().max(200), z.null()])).refine((m) => Object.keys(m).length <= 40, "요약 지표가 너무 많습니다."),
    /** 분류 ID */
    classes: z.array(z.uuid()).min(2).max(MAX_CLASSES),
    nfeat: z.number().int().positive().max(MAX_FEATURES),
    intercept: z.array(finite),
    chars: textBlock,
    words: textBlock,
    memo: textBlock.nullable(),
    categorical: z.array(z.object({ off: offset, scale: finite, map: z.record(z.string().max(200), offset), unknown: offset })).length(CATEGORICAL_COUNT),
    contextOff: offset,
    /** 특징마다 가중치를 int8 로 줄인 배율 */
    rowScale: z.array(finite),
    /** 특징 순서대로 분류별 int8 가중치를 이어 붙인 base64 */
    coef: z.string(),
    blend: categoryBlendSchema.optional(),
  })
  .superRefine((m, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    if (new Set(m.classes).size !== m.classes.length) fail("모델의 분류가 겹칩니다.");
    if (m.intercept.length !== m.classes.length || m.rowScale.length !== m.nfeat) fail("모델의 가중치 크기가 맞지 않습니다.");
    if ((m.mode === "with_memo") !== (m.memo !== null)) fail("모델 종류와 내용 특징이 맞지 않습니다.");
    for (const b of [m.chars, m.words, m.memo]) if (b && (b.vocab.length !== b.idf.length || b.off + b.vocab.length > m.nfeat)) fail("모델의 어휘 크기가 맞지 않습니다.");
    for (const c of m.categorical) if (c.off + c.unknown >= m.nfeat || Object.values(c.map).some((i) => c.off + i >= m.nfeat)) fail("모델의 범주 범위가 맞지 않습니다.");
    if (m.contextOff + CONTEXT_COUNT !== m.nfeat) fail("모델의 특징 개수가 맞지 않습니다.");
    // base64 는 3바이트를 4글자로 적는다. 풀지 않고 길이만 먼저 본다.
    if (m.coef.length !== Math.ceil((m.nfeat * m.classes.length) / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(m.coef)) fail("모델의 가중치 크기가 맞지 않습니다.");
  });
export type CategoryModelArtifact = z.infer<typeof categoryModelSchema>;

interface Block { off: number; scale: number; index: Map<string, number>; idf: number[] }

/** 바로 계산할 수 있게 풀어 둔 모델 */
export interface CategoryModel {
  mode: CategoryModelMode;
  version: string;
  classes: string[];
  intercept: number[];
  chars: Block;
  words: Block;
  memo: Block | null;
  categorical: { off: number; scale: number; map: Map<string, number>; unknown: number }[];
  contextOff: number;
  rowScale: Float64Array;
  coef: Int8Array;
  blend: CategoryBlend | null;
}

export interface CategoryModelInput {
  counterparty?: string | null;
  memo?: string | null;
  amount?: number | null;
  paymentMethodId?: string | null;
  /** YYYY-MM-DDTHH:mm. 00:00 은 시각을 모르는 기록으로 본다. */
  occurredAt: string;
}

/** 검증을 마친 모델 파일을 추론용으로 푼다. */
export function prepareCategoryModel(m: CategoryModelArtifact): CategoryModel {
  const block = (b: z.infer<typeof textBlock>): Block => ({ off: b.off, scale: b.scale, index: new Map(b.vocab.map((v, i) => [v, i])), idf: b.idf });
  const bytes = atob(m.coef);
  const coef = new Int8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) coef[i] = bytes.charCodeAt(i);
  if (coef.length !== m.nfeat * m.classes.length) throw new Error("모델의 가중치 크기가 맞지 않습니다.");
  return {
    mode: m.mode, version: m.version, classes: m.classes, intercept: m.intercept,
    chars: block(m.chars), words: block(m.words), memo: m.memo && block(m.memo),
    categorical: m.categorical.map((c) => ({ off: c.off, scale: c.scale, map: new Map(Object.entries(c.map)), unknown: c.unknown })),
    contextOff: m.contextOff, rowScale: Float64Array.from(m.rowScale), coef, blend: m.blend ?? null,
  };
}

const CORP = /\(주\)|\(유\)|\(사\)|\(재\)|㈜|주식회사|유한회사/g;
/** 상호 앞에 붙는 결제대행사 이름 */
const GATEWAY = /^(네이버파이낸셜|네이버페이|카카오페이|토스페이먼츠|토스페이|페이코|kg이니시스|이니시스|나이스페이먼츠|나이스페이|nhn\s?kcp|kcp|다날|스마일페이|스마트로|kicc|ksnet)[\s_\-:*/·]+/i;
const BRANCH = /(본점|지점|직영점|매장|센터|\d+호점|점)$/;
/** 가져온 내역의 내용 칸에 늘 붙는 꼬리표 */
const MEMO_STOP = "태그";

export function modelText(value: string | null | undefined): string {
  return (value ?? "").normalize("NFKC").toLowerCase().replace(CORP, " ").trim().replace(GATEWAY, "").replace(/[^0-9a-z가-힣]+/g, " ").trim();
}

/** 지점 이름과 끝 번호를 뗀 상호 */
function merchantCore(normal: string): string {
  const [head = "", ...rest] = normal.split(" ");
  const joined = [head, ...rest.filter((w) => !BRANCH.test(w))].join("");
  return joined.replace(/\d+$/, "") || joined;
}

/** scikit-learn 의 char_wb 와 같은 글자 조각. 낱말 양쪽에 공백을 붙이고 낱말 안에서만 자른다. */
function charGrams(text: string, max: number): string[] {
  const out: string[] = [];
  for (const word of text.split(" ")) {
    if (!word) continue;
    const w = ` ${word} `;
    for (let n = 1; n <= max; n++) {
      let at = 0;
      out.push(w.slice(0, n));
      while (at + n < w.length) out.push(w.slice(++at, at + n));
      if (at === 0) break;
    }
  }
  return out;
}

/** 분류별 점수(결정 함수 값). 순서는 model.classes 와 같다. */
export function scoreCategoryModel(model: CategoryModel, input: CategoryModelInput): Float64Array {
  const size = model.classes.length;
  const scores = Float64Array.from(model.intercept);
  const add = (feature: number, value: number) => {
    if (!value) return;
    const v = value * model.rowScale[feature]!;
    const at = feature * size;
    for (let c = 0; c < size; c++) scores[c]! += v * model.coef[at + c]!;
  };
  const addText = (block: Block, tokens: string[]) => {
    const counts = new Map<number, number>();
    for (const t of tokens) {
      const i = block.index.get(t);
      if (i !== undefined) counts.set(i, (counts.get(i) ?? 0) + 1);
    }
    const values = [...counts].map(([i, n]) => [i, (1 + Math.log(n)) * block.idf[i]!] as const);
    const norm = Math.sqrt(values.reduce((sum, [, v]) => sum + v * v, 0)) || 1;
    for (const [i, v] of values) add(block.off + i, (v / norm) * block.scale);
  };

  const merchant = modelText(input.counterparty);
  addText(model.chars, charGrams(merchant, 4));
  addText(model.words, merchant.split(" ").filter(Boolean));
  if (model.memo) addText(model.memo, charGrams(modelText(input.memo).split(" ").filter((w) => w !== MEMO_STOP).join(" "), 3));

  const amount = Math.max(0, Math.trunc(input.amount ?? 0));
  const time = input.occurredAt.slice(11, 16);
  const hour = time && time !== "00:00" ? Number(time.slice(0, 2)) : null;
  // 월요일이 0 이다.
  const weekday = (new Date(`${input.occurredAt.slice(0, 10)}T00:00:00Z`).getUTCDay() + 6) % 7;
  const bucket = String(Math.trunc(Math.log2(Math.max(amount, 1)) * 2));
  const core = merchantCore(merchant);
  const keys = [bucket, input.paymentMethodId ?? "-", String(weekday), hour === null ? "-" : String(Math.floor(hour / 4)), String(amount), core, `${core}|${bucket}`];
  model.categorical.forEach((c, i) => add(c.off + (c.map.get(keys[i]!) ?? c.unknown), c.scale));

  const turn = 2 * Math.PI;
  const context = [
    Math.log1p(amount) / 12, amount % 1000 === 0 ? 1 : 0, amount % 100 !== 0 ? 1 : 0,
    Math.sin((turn * weekday) / 7), Math.cos((turn * weekday) / 7), weekday >= 5 ? 1 : 0,
    hour === null ? 0 : 1, hour === null ? 0 : Math.sin((turn * hour) / 24), hour === null ? 0 : Math.cos((turn * hour) / 24),
  ];
  context.forEach((v, i) => add(model.contextOff + i, v * CONTEXT_SCALE));
  return scores;
}

/** 점수를 확률로 바꾼다. scale 이 클수록 1등에 몰린다. */
export function softmax(scores: ArrayLike<number>, scale = 1): number[] {
  const values = Array.from(scores, (s) => s * scale);
  const top = values.reduce((a, b) => Math.max(a, b), -Infinity);
  const exp = values.map((v) => Math.exp(v - top));
  const sum = exp.reduce((a, b) => a + b, 0);
  return exp.map((v) => v / sum);
}
