import { CARD_ISSUERS } from "./defaults.ts";
import { NOTIFY_MAX_AMOUNT, normalizeNewlines, notifyMatchFromGroups } from "./notifyTemplate.ts";
import type { TransactionKind } from "./schemas.ts";

/**
 * 템플릿 없이 한국어 금융 알림을 읽는 규칙. 앱별 정규식을 두지 않고 범용 금융 낱말, 금액 표기와 줄 구조만 본다.
 * 원문에 있는 금액만 돌려주며, 취소와 부분취소는 지출로 넘기지 않고 따로 표시한다.
 */
export const notifyTxTypes = ["expense", "income", "transfer_external", "transfer_internal", "cancel", "partial_cancel"] as const;
export type NotifyTxType = (typeof notifyTxTypes)[number];

export const isCancelType = (type: string | null | undefined) => type === "cancel" || type === "partial_cancel";

export interface NotifyDetection {
  txType: NotifyTxType;
  isCancel: boolean;
  /** 등록 대기함에 올릴 만한 거래인지. 내 계좌 사이의 이체는 알아보되 올리지 않는다. */
  shouldRegister: boolean;
  /** 취소일 때도 원래 거래의 종류를 뜻할 뿐 새 지출로 기록하라는 말이 아니다. */
  kind: TransactionKind;
  /** 원문에 적힌 원화 금액(항상 양수). 외화만 적힌 알림은 null */
  amount: number | null;
  counterparty: string | null;
  /** 외화 결제면 원문의 외화 금액 */
  foreignAmount: string | null;
  installmentMonths: number;
  /** 알림에 적힌 카드나 계좌 이름 */
  paymentHint: string | null;
  occurredAt: string;
}

/** 규칙이 볼 최대 길이. 금융 알림은 짧고, 긴 글은 앞부분에 거래 내용이 있다. */
const MAX_TEXT = 1500;

const AMOUNT = /(?<![\d.,])(\d{1,3}(?:,\d{3})+|\d+)\s?원/g;
const AMOUNT_NO_UNIT = /(?:출금|입금|금액|이체)\s?[:：]?\s?(\d{1,3}(?:,\d{3})+)(?![\d,]|\s?원)/g;
const FOREIGN = /USD|US\$|\$\s?\d|EUR|JPY|GBP|달러/;
const FOREIGN_AMOUNT = /(?:USD|US\$|\$|EUR|JPY|GBP)\s?\d[\d.,]*|\d[\d.,]*\s?(?:USD|EUR|JPY|GBP|달러)/;
const CANCEL = /취소|환불|돌려받|환급/;
const PARTIAL = /부분|일부/;
const PARTIAL_OF = /원\s?중\s?[\d,]+원\s?취소/;
/** 금액 바로 앞에 이런 말이 있으면 이번 거래의 금액이 아니다. */
const NOT_TRADE_BEFORE = /(잔액|잔고|누적|누계|합계|한도|잔여|남은 ?돈|이번 ?달|이달|월|통장에|원거래|원승인|원금액|승인금액|당초승인|최초 ?결제|보유 ?머니|보관 ?금액|이체 ?후|거래 ?후|결제|목표까지|이용금액)\s?[:：]?\s?$/;
/** 광고, 인증, 예정, 실적과 혜택, 배송, 실패, 요청처럼 거래가 끝나지 않은 알림 */
const IGNORE = /\(광고\)|인증(번호|코드)|본인확인|확인번호|로그인|OTP|예정|예약|명세서|(?<!예상 )청구|납부일|결제일|출금될|거절|실패|부족|한도초과|오류|요청|받아가|드려요|받아보|받았어요\. 내일/;
/** 상호에도 흔히 들어가는 낱말. 승인 시각까지 적힌 카드 승인이면 무시하지 않는다. */
const IGNORE_SOFT = /이벤트|프로모션|쿠폰|수신거부|무료거부|응모|퀴즈|랜덤|지원금|리뷰|실적|이용 ?중|소멸|적립|혜택|할인|배송|배달|택배|운송장|송장|발송|도착/;
const APPROVED_AT = /(?<!\d)\d{1,2}[/.]\d{1,2} \d{1,2}:\d{2}(?!\d)/;
/** 낱말 검사에 걸리지 않게 빼는 말 */
const NEUTRAL = /혜택\s?보기|배달의 ?민족/g;
const INTERNAL = /내 계좌|본인|충전|세이프박스|모으기|저금통|(?<!누)적금|카드 ?대금|카드결제대금|내 \S{1,30} ?계좌에서 내/;
const TRANSFER = /이체|송금|보냈|보내|받는분|수취인|앞 계좌|→/;
const INCOME = /입금|들어왔|보냈습니다|이자|급여|월급|\+\d/;
const SPEND = /승인|결제|사용|출금|썼|이용|체크|납부/;
const CARD_WORD = /카드|체크|페이|은행|뱅크|통장|계좌|머니|현대|삼성|신한|국민|우리|하나|롯데|농협|BC|NH|KB/i;
/** 이 낱말로만 된 조각은 상호가 아니다. */
const NOISE = /^(승인|결제|일시불|할부|누적|누계|잔액|사용|이용|취소|부분취소|승인취소|출금|입금|금액|완료|안내|상점|상호|판매자|가맹점|이용처|사용처|이용내역|구매처|보낸곳|받는분|수취인|일시|체크|타행이체|처리|정상승인|해외승인|현장결제|거래|카드|원|개월|할부승인|원화환산|자동이체|예금이자|예상청구액|통장|이번달)+$/;
const LABELED = /(?:가맹점|상호|상점|판매자|이용처|사용처|이용내역|구매처|보낸곳|받는분|수취인)(?:는|은)?\s?[:：]?\s?([^\n/|]+)/;
const PERSON = [
  /([가-힣]{2,5})\s?님(?:에게|께|이)/, /(?:받는분|수취인|보낸곳)\s?([가-힣A-Za-z]+)/, /→\s?([가-힣]{2,5})\s?\(/,
  /([가-힣]{2,5})\s?→\s?내/, /([가-힣]{2,5})\s?앞\s?계좌/, /(?:급여|월급)\s([가-힣]+)/,
];
const PAYMENT_HINT = /((?:KB|신한|삼성|현대|롯데|우리|하나|BC|NH|농협|국민|토스뱅크|카카오뱅크|카카오페이|네이버페이)[가-힣A-Za-z. ]{0,14}?\s?(?:\(\d{4}\)|\*{4}\d{4}|\d{4})|[가-힣A-Za-z ]{0,8}카드\s?\(?\*{0,4}\d{4}\)?|\d{3}-\*\*-\*{1,9}\d{3}|(?:카카오페이|네이버페이 )머니|(?:토스뱅크 |프렌즈 )?체크카드|(?:KB국민|신한|삼성|현대|롯데|우리|하나|NH농협)카드|(?:국민|신한|우리|하나|농협)은행|토스뱅크|입출금통장)/;

const compact = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^0-9a-z가-힣]/g, "");
const clean = (s: string) => s.replace(/^[\s\-·|/,.:：■▶[\]]+|[\s\-·|/,.:：■▶[\]]+$/g, "").replace(/(예요|이에요|입니다)\.?$/, "").trim();

/** 빈 줄과 이어진 공백을 줄인다. 이후 규칙은 공백이 하나씩만 있다고 본다. */
const tidy = (s: string) => normalizeNewlines(s).slice(0, MAX_TEXT).replace(/[^\S\n]+/g, " ").replace(/ ?\n[ \n]*/g, "\n").trim();

interface Amount { start: number; end: number; value: number; before: string }

function amountsIn(text: string): Amount[] {
  return [...text.matchAll(AMOUNT), ...text.matchAll(AMOUNT_NO_UNIT)]
    .map((m) => {
      const start = m.index + m[0].indexOf(m[1]!);
      return { start, end: m.index + m[0].length, value: Number(m[1]!.replace(/,/g, "")), before: text.slice(Math.max(0, start - 14), start) };
    })
    .filter((a) => a.value > 0 && a.value <= NOTIFY_MAX_AMOUNT)
    .sort((a, b) => a.start - b.start);
}

/** 금액이 원문에 숫자 그대로 있는지 확인한다. 규칙이 만들어 낸 금액을 등록하지 않게 마지막에 한 번 더 본다. */
export function amountAppearsIn(text: string, amount: number): boolean {
  return [...text.matchAll(/\d[\d,]*/g)].some((m) => Number(m[0].replace(/,/g, "")) === amount);
}

/** 여러 금액 가운데 이번 거래의 금액을 고른다. 잔액, 누적, 원거래 금액은 뒤로 미룬다. */
function pickAmount(text: string, all: Amount[], partial: boolean): number | null {
  let good = all.filter((a) => !NOT_TRADE_BEFORE.test(a.before.replace(/[ \-+₩(]+$/, "")));
  if (partial) {
    const canceled = good.find((a) => /^\s?(을|를)?\s?(부분|일부)?\s?(취소|환불)/.test(text.slice(a.end, a.end + 8)) || /(취소|환불)\s?(금액|액)?\s?[:：]?\s?$/.test(a.before));
    if (canceled) return canceled.value;
    const rest = good.filter((a) => !/^\s?중/.test(text.slice(a.end, a.end + 3)));
    if (rest.length) good = rest;
  }
  return (good[0] ?? all.find((a) => /(결제|이용|승인|사용)\s?(금액)?\s?[:：]?\s?$/.test(a.before)) ?? all[0])?.value ?? null;
}

function findCounterparty(title: string, text: string, type: NotifyTxType): string | null {
  const all = `${title}\n${text}`;
  if (type === "transfer_external" || type === "income") {
    for (const p of PERSON) {
      const m = p.exec(all);
      if (m) return m[1]!;
    }
  }
  const labeled = clean(LABELED.exec(all)?.[1] ?? "");
  if (labeled && !/^[\d,원 ]+$/.test(labeled)) return labeled;
  const at = /(?:^|\n|\]|: |\. |원이 |\d )([^\n|/]{2,30}?)에서\s?(?:\d|결제|승인|보낸|사용)/.exec(all);
  if (at) {
    const v = clean(at[1]!.replace(/^.*(?:\d{2}:\d{2}|원이)\s?/, ""));
    if (v && !CARD_WORD.test(v)) return v;
  }

  // 구분자로 나눈 조각에서 금액, 날짜, 카드와 정형어를 지우고 남는 것을 상호로 본다.
  const pieces = text
    .replace(/\[Web발신\]|\[[^\]]*\]/g, "\n")
    .replace(/[가-힣*]{2,5}\s?(고객)?님,?/g, "\n")
    .replace(/\d{2}\/\d{2}|\d{1,2}:\d{2}/g, "\n")
    .replace(/(잔액|누적금액|누적|누계|이번달|월 합계|이달 사용|이용한도 잔여|잔여|금액|원승인|원거래|원금액|당초승인|승인금액|사용금액|취소금액|부분취소 금액|최초 결제)?\s?[:：]?\s?\(?[-+약]?\s?\d[\d,.]{0,20}\s?원(이|을)?\)?/g, "\n")
    .replace(/(USD|US\$|\$|EUR|JPY|GBP|달러)\s?[\d.,]*|\d[\d.,]{0,20} ?(USD|EUR|JPY|GBP|달러)/g, "\n")
    .replace(/\(?\d{1,3}\s?개월\)?|\*{2,}\d*|\d{3}-\*\*-\*+\d+/g, "\n");
  let best: { score: number; value: string } | null = null;
  for (const piece of pieces.split(/[\n|/·,]| - /)) {
    let v = clean(piece);
    // 상호는 짧다. 긴 문장은 건너뛰어 겹치는 낱말 규칙이 오래 돌지 않게 한다.
    if (v.length > 60) continue;
    v = clean(v.replace(/^(일시불 ?승인|일시불|승인|할부|\([^)]*\))\s|에서$/g, ""));
    v = clean(v.replace(/\s(가맹점 승인|현장결제|매출취소 접수|사용|승인|할부|주문 일부가.*|상품 1건이.*|결제가.*|주문이.*|체크카드 ?결제.*|폰뱅킹이체|승인이.*)$/, ""));
    const key = compact(v);
    if (key.length < 2 || (key.length <= 30 && NOISE.test(key)) || /^[\d\s()]+$/.test(v)) continue;
    const score = 2 - (CARD_WORD.test(v) ? 3 : 0) - (/(니다|어요|세요|했어요|됐어요)/.test(v) ? 1 : 0) - (/\d{4}/.test(v) ? 0.5 : 0) - (v.length > 22 ? 1 : 0) - (/^[가-힣]{3}$/.test(v) ? 0.6 : 0);
    if (!best || score > best.score) best = { score, value: v };
  }
  if (best && best.score > 0) return best.value;
  const name = clean(title);
  if (name && !CARD_WORD.test(name) && !SPEND.test(name) && !/\d|알림|안내|pay/i.test(name)) return name;
  return best && best.score > -1 ? best.value : null;
}

function classify(text: string, foreign: boolean): NotifyTxType | null {
  const plain = text.replace(NEUTRAL, "");
  const ignored = IGNORE.test(plain) || (IGNORE_SOFT.test(plain) && !(/승인/.test(plain) && APPROVED_AT.test(plain)));
  if (CANCEL.test(text) && !(ignored && /광고|예정/.test(text))) return PARTIAL.test(text) || PARTIAL_OF.test(text) ? "partial_cancel" : "cancel";
  if (ignored) return null;
  if (INTERNAL.test(text)) return "transfer_internal";
  if (/님이 [\d,]+원을 보냈|→ 내 /.test(text) || (INCOME.test(text) && !/출금|체크카드|에게|께/.test(text))) return "income";
  if ((TRANSFER.test(text) && !/자동이체|자동납부/.test(text)) || /\n[^\n]*출금[^\n]*\d{3}-\*\*|\d{3}-\*\*-\*+\d+\s[\s\S]{0,20}출금/.test(text)) return "transfer_external";
  return SPEND.test(text) || foreign ? "expense" : null;
}

/** 원문의 날짜와 시각. 없으면 알림을 받은 때를 쓴다. */
function timeOf(text: string, postedAt: string): string {
  const date = /(?<![\d/])(\d{2})\/(\d{2})(?![\d/])/.exec(text) ?? /(?<!\d)(\d{1,2})월 ?(\d{1,2})일/.exec(text);
  const time = /(?<![\d:])(\d{1,2}):(\d{2})(?!\d)/.exec(text);
  const at = notifyMatchFromGroups("expense", { amount: "1", month: date?.[1], day: date?.[2], hour: time?.[1], minute: time?.[2] }, postedAt)!.occurredAt;
  // 자정 직후에 온 전날 밤 결제 알림은 날짜 없이 시각만 적혀 있다.
  if (date || at <= postedAt) return at;
  const previous = new Date(Date.parse(`${at.slice(0, 10)}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  return `${previous}${at.slice(10)}`;
}

/**
 * 알림에서 거래를 찾는다. 거래가 아니면 null.
 * @param postedAt 알림을 받은 지역 시각(YYYY-MM-DDTHH:mm)
 */
export function detectNotification(rawTitle: string, rawText: string, postedAt: string): NotifyDetection | null {
  const title = tidy(rawTitle);
  const body = tidy(rawText);
  const text = `${title}\n${body}`;
  if (/\(광고\)/.test(text)) return null;
  const foreign = FOREIGN.test(text);
  const amounts = amountsIn(text);
  if (!amounts.length && !foreign) return null;
  const txType = classify(text, foreign);
  if (!txType) return null;
  const isCancel = isCancelType(txType);
  const amount = pickAmount(text, amounts, txType === "partial_cancel");
  return {
    txType,
    isCancel,
    shouldRegister: txType !== "transfer_internal",
    kind: txType === "income" ? "income" : "expense",
    amount: amount !== null && amountAppearsIn(text, amount) ? amount : null,
    counterparty: txType === "transfer_internal" ? null : (findCounterparty(title, body, txType)?.slice(0, 60) ?? null),
    foreignAmount: FOREIGN_AMOUNT.exec(text)?.[0].replace(/[.,]+$/, "").trim() ?? null,
    installmentMonths: Math.max(1, Number(/(?<!\d)(\d{1,2}) ?개월/.exec(text)?.[1] ?? 1) || 1),
    paymentHint: (PAYMENT_HINT.exec(body) ?? PAYMENT_HINT.exec(title))?.[0].trim() ?? null,
    occurredAt: timeOf(text, postedAt),
  };
}

/** 알림에 적힌 끝 네 자리나 카드사로 지출수단을 찾는다. 하나로 정해지지 않으면 고르지 않는다. */
export function matchPaymentHint<T extends { id: string; issuer?: string | null; last4?: string | null; archived: boolean }>(hint: string | null, methods: T[]): T | null {
  if (!hint) return null;
  const active = methods.filter((m) => !m.archived);
  const last4 = /\d{4}/.exec(hint)?.[0];
  if (last4) {
    const same = active.filter((m) => m.last4 === last4);
    return same.length === 1 ? same[0]! : null;
  }
  const brand = (name: string) => name.replace(/^(KB|NH|IBK)|카드$|은행$|뱅크$/g, "");
  const issuer = CARD_ISSUERS.find((name) => hint.includes(brand(name)));
  const same = issuer ? active.filter((m) => m.issuer === issuer) : [];
  return same.length === 1 ? same[0]! : null;
}

/** 서로 다른 앱이 같은 거래를 알려 준 것으로 볼 시간 간격 */
export const NOTIFY_DUPLICATE_WINDOW_MS = 3 * 60_000;

export interface DuplicateCandidate {
  id: string;
  packageName: string;
  /** epoch ms */
  postedAt: number;
  kind: TransactionKind;
  amount: number;
  isCancel: boolean;
  duplicateGroupId: string | null;
}

/**
 * 새 알림과 같은 거래로 보이는 다른 앱의 알림을 찾는다. 지우지 않고 같은 묶음 번호만 준다.
 * 금액, 거래 종류와 취소 여부가 같고 설정 시간 안에 도착해야 한다. 같은 앱의 연속 결제는 별개 거래로 둔다.
 */
export function findDuplicate<T extends DuplicateCandidate>(item: Omit<DuplicateCandidate, "duplicateGroupId">, others: T[], windowMs = NOTIFY_DUPLICATE_WINDOW_MS): T | null {
  const gap = (o: T) => Math.abs(o.postedAt - item.postedAt);
  return others
    .filter((o) => o.id !== item.id && o.packageName !== item.packageName && o.amount === item.amount && o.isCancel === item.isCancel && o.kind === item.kind && gap(o) <= windowMs)
    // 이미 이 앱의 다른 알림과 짝지어진 묶음에는 넣지 않는다. 연달아 두 번 결제한 경우 두 묶음으로 나뉜다.
    .filter((o) => !o.duplicateGroupId || !others.some((x) => x.id !== item.id && x.packageName === item.packageName && x.duplicateGroupId === o.duplicateGroupId))
    .sort((a, b) => gap(a) - gap(b))[0] ?? null;
}

/** 여러 알림을 받은 순서대로 묶는다. 묶음 번호는 먼저 온 알림의 id 다. 짝이 없으면 결과에 없다. */
export function groupDuplicateNotifications(items: Omit<DuplicateCandidate, "duplicateGroupId">[], windowMs = NOTIFY_DUPLICATE_WINDOW_MS): Map<string, string> {
  const done: DuplicateCandidate[] = [];
  for (const item of [...items].sort((a, b) => a.postedAt - b.postedAt || a.id.localeCompare(b.id))) {
    const twin = findDuplicate(item, done, windowMs);
    if (twin) twin.duplicateGroupId ??= twin.id;
    done.push({ ...item, duplicateGroupId: twin?.duplicateGroupId ?? null });
  }
  return new Map(done.flatMap((d) => (d.duplicateGroupId ? [[d.id, d.duplicateGroupId]] : [])));
}
