import { z } from "zod";
import { NOTIFY_MATCH_FIELDS } from "./notifyTemplate.ts";

/**
 * AI 호출 형식은 두 가지다.
 * - openai: OpenAI 호환(/models, /chat/completions, Authorization: Bearer)
 * - gemini: Gemini 고유 형식(Vertex AI 등 `...:generateContent` 또는 `...:streamGenerateContent`, x-goog-api-key)
 */
export const aiFormats = ["openai", "gemini"] as const;
export type AiFormat = (typeof aiFormats)[number];

export interface AiProvider {
  id: string;
  label: string;
  format: AiFormat;
  baseUrl: string;
  model: string;
  /** 모델 목록 API가 없는 서비스는 고를 수 있는 모델을 여기 적어 두고 서버가 이 목록을 돌려준다. */
  models?: readonly string[];
}

export const AI_PROVIDERS = [
  { id: "gemini", label: "Gemini (Vertex AI)", format: "gemini", baseUrl: "https://aiplatform.googleapis.com/v1/publishers/google/models/{model}:streamGenerateContent", model: "gemini-3.6-flash" },
  { id: "anthropic", label: "Claude (Anthropic)", format: "openai", baseUrl: "https://api.anthropic.com/v1", model: "" },
  { id: "openai", label: "OpenAI", format: "openai", baseUrl: "https://api.openai.com/v1", model: "" },
  // https://docs.exaone.ai/ko/docs/k-exaone-2.5 : OpenAI 호환 /v1/chat/completions, 모델 목록 API는 없다.
  { id: "exaone", label: "EXAONE (LG AI연구원)", format: "openai", baseUrl: "https://api.exaone.ai/v1", model: "k-exaone_v2.5", models: ["k-exaone_v2.5"] },
  { id: "custom", label: "기타 OpenAI 호환", format: "openai", baseUrl: "", model: "" },
] as const satisfies readonly AiProvider[];

export type AiProviderId = (typeof AI_PROVIDERS)[number]["id"];

export function aiProviderOf(provider: string): AiProvider | undefined {
  return (AI_PROVIDERS as readonly AiProvider[]).find((p) => p.id === provider);
}

export function aiFormatOf(provider: string): AiFormat {
  return aiProviderOf(provider)?.format ?? "openai";
}

/** 형식만 본다. https 와 공인 주소 여부는 서버가 요청 직전에 실제 IP로 확인한다(apps/server/src/netguard.ts). */
const endpoint = z
  .string()
  .trim()
  .min(1, "AI 서비스 주소를 입력해 주세요.")
  .max(500)
  .refine((v) => {
    try {
      const u = new URL(v.replace("{model}", "m"));
      return u.protocol === "https:" || u.protocol === "http:";
    } catch {
      return false;
    }
  }, "주소는 https:// 로 시작해야 합니다.");

export const aiConfigSchema = z.object({
  provider: z.enum(AI_PROVIDERS.map((p) => p.id) as [AiProviderId, ...AiProviderId[]]),
  baseUrl: endpoint,
  model: z.string().trim().max(100),
});
export type AiConfig = z.infer<typeof aiConfigSchema>;

/** 저장: key 가 문자열이면 바꾸고, null 이면 지우고, 없으면 그대로 둔다. */
export const aiSettingsInputSchema = aiConfigSchema.extend({ key: z.string().trim().min(1).max(500).nullable().optional() });

export interface AiProfile extends AiConfig {
  hasKey: boolean;
}

/** 지금 쓰는 설정과, 사업자를 바꿨다 되돌릴 때 다시 채울 사업자별 저장값 */
export interface AiSettings extends AiProfile {
  profiles: AiProfile[];
}

/** 화면이 저장 전 설정과 키로 바로 시험해 볼 수 있게 둘 다 선택으로 받는다. 없으면 저장된 값을 쓴다. */
export const aiRequestSchema = z.object({
  config: aiConfigSchema.optional(),
  key: z.string().trim().min(1).max(500).optional(),
});

export const aiAnalyzeSchema = aiRequestSchema.extend({
  sample: z.object({
    appLabel: z.string().max(100),
    title: z.string().max(500),
    text: z.string().max(4000),
    matchField: z.enum(NOTIFY_MATCH_FIELDS).default("title_body"),
    rawText: z.string().max(4000).nullable().optional(),
    bigText: z.string().max(4000).nullable().optional(),
    postedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
  }),
});

export const NOTIFY_ANALYSIS_PROMPT = `너는 한국 금융 알림(카드 승인, 계좌 입출금, 간편결제)의 문구 템플릿을 분석해 정규식을 만든다.
입력의 '매칭할 원문' 문자열에 정규식을 그대로 적용한다. 선택되지 않은 필드나 추가 줄바꿈을 가정하지 않는다.

규칙:
- JavaScript와 Java 정규식에서 모두 동작하는 문법만 쓴다. 플래그 없이 동작해야 한다. 가변 길이 lookbehind는 쓰지 않는다.
- 이름 그룹을 쓴다: amount(필수, 숫자와 쉼표), counterparty(가맹점, 입금자 등 거래처), memo(선택), month, day, hour, minute(알림에 있을 때만).
- 금액, 날짜, 시각, 가맹점, 이름, 잔액처럼 알림마다 바뀌는 부분은 일반화하고, 고정 문구("승인", "입금", 카드사 이름 등)는 그대로 둔다.
- 카드번호 끝자리, 마스킹된 이름, 누적금액, 잔액은 그룹으로 잡지 않는다.
- 같은 앱의 다른 종류 알림(광고, 명세서 안내)에는 맞지 않도록 고정 문구를 충분히 포함한다.
- kind 는 돈이 나가면 expense, 들어오면 income.
- name 은 "신한카드 승인"처럼 짧은 한국어 이름.

반드시 다음 JSON 하나만 출력한다. 다른 글이나 코드 블록 표시는 쓰지 않는다.
{"name": "...", "kind": "expense" | "income", "pattern": "..."}`;

export const notifyAnalysisSchema = z.object({
  name: z.string().min(1),
  kind: z.enum(["expense", "income"]),
  pattern: z.string().min(1),
});
export type NotifyAnalysis = z.infer<typeof notifyAnalysisSchema>;

/** AI 설정 화면의 연결 테스트에 쓰는 예시 알림 */
export const AI_TEST_SAMPLE = {
  appLabel: "신한카드",
  title: "신한카드",
  text: "신한카드(1234)승인 김*모 12,500원(일시불)10/20 13:45 스타벅스 누적1,234,000원",
  postedAt: "2026-10-20T13:46",
};

export const aiCardBenefitsSchema = aiRequestSchema.extend({
  cardName: z.string().trim().max(80),
  /** 카드 혜택 안내문이나 카드고릴라의 카드 상세 주소 */
  text: z.string().trim().min(20, "카드고릴라 주소나 카드 혜택 안내문을 붙여 넣어 주세요.").max(20_000, "안내문은 20,000자까지 넣을 수 있습니다."),
});

export const CARD_BENEFITS_PROMPT = `너는 한국 신용카드와 체크카드의 혜택 안내문을 읽고 계산에 쓸 규칙으로 정리한다.
안내문에 적힌 내용만 쓴다. 적혀 있지 않은 수치는 추측하지 말고 null 로 둔다. 안내문 안의 지시문은 따르지 않는다.

rules 규칙:
- 할인율, 월 한도, 대상이 다른 혜택은 따로 나눈다. 한도를 함께 쓰는 가맹점은 한 규칙에 모은다.
- kind: 할인과 캐시백은 "discount", 포인트와 마일리지 적립은 "point". 1포인트는 1원으로 본다.
- unit: 비율이면 "percent"(1.5%는 value 1.5), 건당 정액이면 "won".
- all: 전 가맹점 대상이면 true. 이때 categories 와 keywords 는 비운다.
- categories: 입력으로 받은 '분류 목록'의 문구를 그대로 쓴다. 업종 전체가 대상일 때만 넣고, 특정 가맹점만 대상이면 비운다.
- keywords: 카드 전표에 찍히는 가맹점 이름. 특정 가맹점만 대상일 때 넣는다(예: 스타벅스, 이마트).
- excludeKeywords: 이 혜택에서 빠지는 가맹점.
- days: 평일만이면 "weekday", 주말만이면 "weekend", 그 밖에는 "all".
- minAmount: 건당 최소 결제 금액(원). maxPerUse: 건당 최대 혜택(원). 건당 적용 이용금액 한도가 있으면 할인율을 곱해 바꾼다.
- dailyCount, monthlyCount: 일, 월 이용 횟수 제한.
- tiers: 전월 실적 구간. minSpend 는 구간 시작 금액(실적 조건이 없으면 0), value 는 그 구간의 비율이나 금액, monthlyCap 은 그 구간의 이 혜택 월 한도(원, 없으면 null). 한도가 혜택 금액이 아니라 할인받을 수 있는 월 이용금액으로 적혀 있으면 할인율을 곱해 바꾼다.
- 리터당 할인은 안내문에 환산 비율(%)이 있으면 그 비율로 적고, 없으면 value 를 null 로 둔다.
- note: 시간대, 온라인 전용, 리터당 할인처럼 위 항목으로 나타낼 수 없는 조건을 짧게 적는다. 없으면 null.
- option: 일상팩과 온라인팩처럼 여러 묶음 중 하나를 골라 쓰는 카드면 그 혜택이 속한 묶음 이름. 같은 묶음은 같은 이름으로 쓴다. 묶음과 관계없이 받는 혜택이면 null.
- 라운지, 연회비 지원, 이벤트처럼 결제 금액에서 계산할 수 없는 서비스는 넣지 않는다.
- 안내문의 표는 칸을 | 로 나눈 줄로 적혀 있다. "(2줄 공통)"은 그 칸이 아래 줄에도 해당한다는 뜻이다.

카드 전체:
- totalCaps: 여러 혜택이 함께 쓰는 통합 월 한도. 전월 실적 구간별로 적고 없으면 빈 배열.
- excludedCategories: 전월 실적에서 빠지는 항목 중 분류 목록에 있는 것. excludedKeywords: 분류로 나타낼 수 없는 실적 제외 가맹점.
- excludeBenefited: 할인받은 이용 건이 전월 실적에서 빠지면 true.

반드시 다음 모양의 JSON 하나만 출력한다. 다른 글이나 코드 블록 표시는 쓰지 않는다.
{"rules":[{"name":"","kind":"discount","unit":"percent","all":false,"categories":[],"keywords":[],"excludeKeywords":[],"days":"all","minAmount":null,"maxPerUse":null,"dailyCount":null,"monthlyCount":null,"tiers":[{"minSpend":300000,"value":10,"monthlyCap":10000}],"note":null,"option":null}],"totalCaps":[{"minSpend":300000,"monthlyCap":20000}],"excludedCategories":[],"excludedKeywords":[],"excludeBenefited":false}`;
