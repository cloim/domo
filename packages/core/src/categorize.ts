import { scoreCategoryModel, softmax, type CategoryBlend, type CategoryModel } from "./category-linear.ts";
import { nowLocalDateTime } from "./dates.ts";
import type { Category } from "./ledger.ts";
import type { TransactionKind } from "./schemas.ts";

/**
 * 새 기록의 분류를 금액, 거래처, 내용으로 추천한다.
 * 1) 가계의 지난 기록에서 비슷한 거래처, 내용과 금액을 찾아 분류별로 점수를 모은다.
 * 2) 지난 기록으로 확신하기 어려우면 상호와 품목 키워드로 기본 분류 이름을 찾는다.
 * 3) 가계에 학습한 모델이 있으면 앞의 두 근거와 모델 점수를 섞어 상위 후보와 확신도를 낸다.
 */
export interface CategorizeInput {
  kind: TransactionKind;
  counterparty?: string | null;
  memo?: string | null;
  amount?: number | null;
  /** 학습한 모델만 쓴다. 이력과 키워드 추천에는 영향을 주지 않는다. */
  paymentMethodId?: string | null;
  occurredAt?: string | null;
}

export interface CategorizeHistory {
  kind: TransactionKind;
  counterparty: string;
  memo: string | null;
  amount: number;
  categoryId: string;
  paymentMethodId: string | null;
  occurredAt: string;
}

export interface CategorySuggestion {
  categoryId: string;
  /** 같은 거래처를 확실히 찾았을 때만 그때 쓴 지출수단을 함께 준다. */
  paymentMethodId: string | null;
  source: "history" | "keyword";
}

export type SuggestionSource = "history" | "keyword" | "model";

export interface CategoryCandidate {
  categoryId: string;
  /** 맞을 가능성(0~1). 화면에 보여주고 자동 선택을 정한다. */
  confidence: number;
  /** 결합 전 근거의 크기. 순위를 살펴볼 때만 쓴다. */
  score: number;
  source: SuggestionSource;
}

export interface CategorySuggestions extends Omit<CategorySuggestion, "source"> {
  source: SuggestionSource;
  /** 가능성이 큰 순서로 최대 3개. 첫 번째가 categoryId 와 같다. */
  top3: CategoryCandidate[];
  confidence: number;
  /** 추천을 만든 방식. 피드백을 버전별로 나눠 비교할 때 쓴다. */
  modelVersion: string;
  /** 묻지 않고 먼저 골라 두어도 되는 확신도인지 */
  autoSelectRecommended: boolean;
}

/** 이 확신도부터 1순위를 미리 골라 둔다. */
export const AUTO_SELECT_CONFIDENCE = 0.9;
/** 학습한 모델이 없을 때의 추천 버전 */
export const BASELINE_VERSION = "history-keyword-1";

type CategoryLike = Pick<Category, "id" | "parentId" | "name" | "kind" | "archived">;

const CORP_MARKS = /\(주\)|\(유\)|\(사\)|\(재\)|주식회사|유한회사/g;
const BRANCH = /(본점|지점|직영점|매장|센터|점)$/;

/** 비교용 문자열: 호환 문자와 대소문자를 맞추고 법인 표기, 기호를 지운다. */
export function normalizeText(value: string | null | undefined) {
  return (value ?? "").normalize("NFKC").toLowerCase().replace(CORP_MARKS, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

interface Text {
  compact: string;
  /** 지점 이름을 뗀 상호 */
  core: string;
  tokens: string[];
}

function textOf(value: string | null | undefined, stop?: Set<string>): Text {
  const normal = normalizeText(value);
  const words = normal ? normal.split(" ").filter((w) => !stop?.has(w)) : [];
  const kept = words.length > 1 ? [words[0]!, ...words.slice(1).filter((w) => !BRANCH.test(w))] : words;
  return { compact: words.join(""), core: kept.join(""), tokens: words.filter((w) => w.length >= 2) };
}

const minContained = (s: string) => (/[^\x00-\x7f]/.test(s) ? 2 : 3);

function bigrams(s: string) {
  const out = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}

function dice(a: string, b: string) {
  if (a.length < 2 || b.length < 2) return 0;
  const ga = bigrams(a);
  const gb = bigrams(b);
  let shared = 0;
  for (const [g, n] of ga) shared += Math.min(n, gb.get(g) ?? 0);
  return (2 * shared) / (a.length - 1 + b.length - 1);
}

/** 두 문구가 같은 곳이나 같은 품목을 가리키는 정도(0~1) */
function similarity(a: Text, b: Text) {
  if (!a.compact || !b.compact) return 0;
  if (a.compact === b.compact) return 1;
  if (a.core && a.core === b.core) return 0.95;
  let best = 0;
  const [short, long] = a.compact.length <= b.compact.length ? [a.compact, b.compact] : [b.compact, a.compact];
  if (short.length >= minContained(short) && long.includes(short)) best = Math.max(best, Math.min(0.9, 0.5 + (0.4 * short.length) / long.length));
  const shared = a.tokens.filter((t) => b.tokens.includes(t)).length;
  if (shared > 0) best = Math.max(best, 0.6 + (0.3 * shared) / Math.min(a.tokens.length, b.tokens.length));
  let prefix = 0;
  while (prefix < short.length && a.compact[prefix] === b.compact[prefix]) prefix++;
  // 앞부분만 같거나 글자 조각이 겹치는 정도로는 확신하지 않는다. 키워드가 있으면 키워드를 앞세운다.
  if (prefix >= minContained(short) + 1) best = Math.max(best, Math.min(0.7, 0.45 + (0.4 * prefix) / short.length));
  const d = dice(a.compact, b.compact);
  if (d >= 0.5) best = Math.max(best, Math.min(0.7, d * 0.8));
  return best;
}

/** 지난 기록이 이 정도는 닮아야 추천 근거로 삼는다. */
const MIN_TEXT = 0.55;
/** 지난 기록 중 이 정도로 닮은 기록이 없으면 키워드 추천을 먼저 본다. */
const CONFIDENT_TEXT = 0.75;
const HALF_LIFE_DAYS = 120;
const DAY = 86_400_000;

function amountBonus(amount: number | null | undefined, past: number) {
  if (!amount || amount <= 0 || past <= 0) return 0;
  if (amount === past) return 2;
  const near = 1 - Math.abs(Math.log(amount / past)) / Math.LN2;
  return near > 0 ? 0.5 * near : 0;
}

/**
 * 가져온 내역의 "태그: ..." 처럼 내용 칸에 거의 늘 붙는 말은 무엇을 샀는지 알려 주지 않는다.
 * 지난 기록 내용에 흔하게 나오는 단어는 비교에서 뺀다.
 */
function commonMemoWords(rows: CategorizeHistory[]) {
  const seen = new Map<string, number>();
  const memos = new Map<string, number>();
  for (const h of rows) if (h.memo) memos.set(h.memo, (memos.get(h.memo) ?? 0) + 1);
  for (const [memo, n] of memos) for (const w of new Set(normalizeText(memo).split(" "))) if (w) seen.set(w, (seen.get(w) ?? 0) + n);
  const limit = Math.max(20, rows.length * 0.03);
  return new Set([...seen].filter(([, n]) => n > limit).map(([w]) => w));
}

function fromHistory(input: CategorizeInput, history: CategorizeHistory[], usable: Set<string>, now: number) {
  const rows = history.filter((h) => h.kind === input.kind && usable.has(h.categoryId));
  const stop = commonMemoWords(rows);
  const cp = textOf(input.counterparty);
  const memo = textOf(input.memo, stop);
  if (!cp.compact && !memo.compact) return null;
  const scores = new Map<string, { score: number; text: number; method: string | null; methodWeight: number }>();
  // 가계부는 같은 거래처와 내용이 반복되므로 문구별로 한 번만 비교하고 다시 쓴다.
  const compared = (stopWords?: Set<string>) => {
    const cache = new Map<string, { toCp: number; toMemo: number; empty: boolean }>();
    return (value: string | null) => {
      const key = value ?? "";
      let found = cache.get(key);
      if (!found) {
        const t = textOf(value, stopWords);
        cache.set(key, (found = { toCp: similarity(cp, t), toMemo: similarity(memo, t), empty: !t.compact }));
      }
      return found;
    };
  };
  const compareCp = compared();
  const compareMemo = compared(stop);
  for (const h of rows) {
    const hCp = compareCp(h.counterparty);
    const hMemo = compareMemo(h.memo);
    const cpSim = hCp.toCp;
    const memoSim = hMemo.toMemo;
    // 내용 칸에 상호를 적거나 거래처 칸에 품목을 적는 습관도 따라간다.
    const cross = Math.max(hCp.toMemo, hMemo.toCp);
    const text = Math.max(cpSim, memoSim * 0.9, cross * 0.7);
    if (text < MIN_TEXT) continue;
    let weight = 1;
    if (cpSim >= MIN_TEXT && memo.compact && !hMemo.empty) weight = memoSim > 0 ? weight + memoSim : weight * 0.8;
    weight += amountBonus(input.amount, h.amount);
    const age = Math.max(0, (now - Date.parse(h.occurredAt)) / DAY);
    const recency = Number.isFinite(age) ? Math.max(0.15, 0.5 ** (age / HALF_LIFE_DAYS)) : 0.15;
    const w = text * text * weight * recency;
    const entry = scores.get(h.categoryId) ?? { score: 0, text: 0, method: null, methodWeight: 0 };
    entry.score += w;
    entry.text = Math.max(entry.text, text);
    if (cpSim >= 0.9 && w > entry.methodWeight) {
      entry.method = h.paymentMethodId;
      entry.methodWeight = w;
    }
    scores.set(h.categoryId, entry);
  }
  if (!scores.size) return null;
  const ranked = [...scores].map(([categoryId, e]) => ({ categoryId, score: e.score, text: e.text, paymentMethodId: e.method })).sort((a, b) => b.score - a.score);
  return { ...ranked[0]!, scores: ranked };
}

interface KeywordRule {
  kind: TransactionKind;
  parent: string;
  child: string;
  /** 공백과 기호를 뺀 소문자 문구에 들어 있으면 맞는다. */
  words: string[];
  /** 짧은 영문 약어처럼 단어 경계가 필요한 경우 */
  pattern?: RegExp;
}

const rule = (kind: TransactionKind, parent: string, child: string, words: string, pattern?: RegExp): KeywordRule => ({
  kind,
  parent,
  child,
  words: words.split(",").map((w) => w.trim()).filter(Boolean),
  pattern,
});

/** 위에 있는 규칙이 먼저다. 더 구체적인 상호(예: 쿠팡이츠, 이마트24)를 일반 상호보다 앞에 둔다. */
export const CATEGORY_KEYWORDS: readonly KeywordRule[] = [
  rule("expense", "식비", "배달", "배달의민족,배민,요기요,쿠팡이츠,땡겨요,배달"),
  rule("expense", "식비", "카페/간식", "이마트24,gs25,세븐일레븐,7eleven,미니스톱,씨유,편의점,스타벅스,starbucks,커피,coffee,카페,cafe,이디야,투썸,메가mgc,메가커피,빽다방,컴포즈,할리스,폴바셋,파스쿠찌,공차,배스킨,던킨,파리바게뜨,뚜레쥬르,베이커리,제과,디저트,아이스크림", /\bcu\b/),
  rule("expense", "식비", "장보기", "이마트,홈플러스,롯데마트,코스트코,트레이더스,하나로마트,노브랜드,gs더프레시,롯데슈퍼,슈퍼마켓,마켓컬리,컬리,오아시스마켓,청과,정육,수산,반찬,식자재,장보기", /(?<!스|abc)마트/),
  rule("expense", "식비", "술/유흥", "호프,포차,주점,이자카야,노래방,노래연습장,와인,맥주"),
  rule("expense", "식비", "외식", "식당,김밥,국밥,치킨,피자,버거,맥도날드,롯데리아,맘스터치,서브웨이,써브웨이,분식,냉면,짜장,중국집,초밥,스시,돈까스,돈가스,라멘,쌀국수,뷔페,아웃백,빕스,삼겹살,갈비,한식,양식,일식,중식,떡볶이,점심,저녁,회식,외식"),
  rule("expense", "주거/통신", "관리비", "관리비,관리사무소"),
  rule("expense", "주거/통신", "공과금", "한국전력,한전,전기요금,도시가스,가스요금,수도요금,상하수도,공과금"),
  rule("expense", "주거/통신", "인터넷/TV", "인터넷,iptv,sk브로드밴드,btv,케이블tv,스카이라이프"),
  rule("expense", "주거/통신", "통신비", "sk텔레콤,skt,lg유플러스,유플러스,lgu,케이티,알뜰폰,헬로모바일,휴대폰요금,통신요금,통신비", /\bkt\b/),
  rule("expense", "주거/통신", "월세", "월세"),
  rule("expense", "생활용품", "렌탈비", "렌탈,코웨이,청호나이스,sk매직,쿠쿠렌탈"),
  rule("expense", "생활용품", "가구/가전", "이케아,ikea,하이마트,전자랜드,한샘,가구,가전"),
  rule("expense", "생활용품", "문구/사무", "문구,오피스디포,알파문구"),
  rule("expense", "생활용품", "주방/욕실", "주방,욕실,세제,휴지,샴푸"),
  rule("expense", "생활용품", "생활잡화", "다이소,생활용품,잡화"),
  rule("expense", "의복/미용", "화장품", "올리브영,화장품,아리따움,세포라,시코르"),
  rule("expense", "의복/미용", "헤어/뷰티", "미용실,헤어,네일,왁싱,뷰티"),
  rule("expense", "의복/미용", "세탁/수선", "세탁,크린토피아,수선"),
  rule("expense", "의복/미용", "패션잡화", "abc마트,신발,가방,액세서리,안경"),
  rule("expense", "의복/미용", "의류", "유니클로,zara,무신사,에이블리,지그재그,탑텐,스파오,의류"),
  rule("expense", "건강/의료", "약국/의약품", "약국,약품,영양제"),
  rule("expense", "건강/의료", "운동/헬스", "헬스,피트니스,fitness,필라테스,요가,수영장,클라이밍", /\b(pt|gym)\b/),
  rule("expense", "건강/의료", "병원/진료", "병원,의원,치과,한의원,내과,외과,소아과,피부과,안과,이비인후과,산부인과,검진,클리닉"),
  rule("expense", "교통/차량", "주유", "주유,오일뱅크,sk에너지,gs칼텍스,에쓰오일,soil,충전소,lpg,전기차충전"),
  rule("expense", "교통/차량", "주차/통행료", "주차,하이패스,통행료,도로공사"),
  rule("expense", "교통/차량", "대중교통", "지하철,티머니,tmoney,캐시비,코레일,ktx,srt,교통카드,후불교통", /(?<!니)버스/),
  rule("expense", "교통/차량", "택시/렌트", "택시,카카오t,카카오모빌리티,우버,uber,타다,쏘카,그린카,렌터카,렌트카"),
  rule("expense", "교통/차량", "자동차보험", "자동차보험,다이렉트자동차"),
  rule("expense", "교통/차량", "정비/수리", "자동차정비,차량정비,정비소,카센터,타이어,오토큐,블루핸즈,스피드메이트"),
  rule("expense", "교통/차량", "차량용품", "세차,차량용품"),
  rule("expense", "문화/여가", "구독/스트리밍", "넷플릭스,netflix,유튜브프리미엄,youtube,디즈니플러스,disney,왓챠,티빙,tving,웨이브,wavve,쿠팡플레이,멜론,지니뮤직,스포티파이,spotify,애플뮤직,icloud,구글원,googleone,chatgpt,openai,claude,anthropic,와우멤버십,네이버플러스,구독"),
  rule("expense", "문화/여가", "여행/숙박", "호텔,모텔,리조트,펜션,숙박,숙소,야놀자,여기어때,에어비앤비,airbnb,아고다,agoda,항공,대한항공,아시아나,제주항공,진에어,티웨이,면세점,여행"),
  rule("expense", "문화/여가", "문화생활", "cgv,메가박스,롯데시네마,영화,공연,뮤지컬,전시,콘서트,티켓"),
  rule("expense", "문화/여가", "도서/음원", "교보문고,영풍문고,yes24,알라딘,서점,밀리의서재,리디북스,도서"),
  rule("expense", "문화/여가", "취미/레저", "골프,볼링,pc방,피씨방,보드게임,방탈출,캠핑,스키,낚시"),
  rule("expense", "교육/육아", "등록금", "등록금"),
  rule("expense", "교육/육아", "학원/교육비", "학원,교습,과외,어학원,인강,유치원,어린이집"),
  rule("expense", "교육/육아", "교재/학습용품", "교재,학습지"),
  rule("expense", "교육/육아", "장난감/놀이", "장난감,토이,키즈카페,레고"),
  rule("expense", "교육/육아", "육아용품", "기저귀,분유,육아,유아"),
  rule("expense", "경조사/회비", "경조사비", "축의금,조의금,부의금,부조,경조사"),
  rule("expense", "경조사/회비", "선물", "선물,꽃집,플라워"),
  rule("expense", "경조사/회비", "모임회비", "회비,모임"),
  rule("expense", "경조사/회비", "용돈", "용돈"),
  rule("expense", "금융", "카드대금", "카드대금,카드결제대금"),
  rule("expense", "금융", "보험", "보험,생명보험,삼성생명,한화생명,교보생명,화재보험,삼성화재,메리츠화재,한화손해,손해보험,현대해상,실비"),
  rule("expense", "금융", "대출이자", "대출이자,이자"),
  rule("expense", "금융", "대출원금", "원금상환,대출상환"),
  rule("expense", "금융", "세금", "세금,국세,지방세,재산세,자동차세,소득세,주민세,위택스,홈택스"),
  rule("expense", "금융", "저축/적금", "적금,저축,청약"),
  rule("expense", "금융", "투자/펀드", "증권,펀드,투자"),
  rule("expense", "금융", "수수료/연회비", "수수료,연회비"),
  rule("income", "근로소득", "상여", "상여,보너스,성과급,인센티브"),
  rule("income", "근로소득", "급여", "급여,월급,임금,salary"),
  rule("income", "금융소득", "배당", "배당"),
  rule("income", "금융소득", "이자", "이자"),
  rule("income", "기타소득", "만기/해약금", "만기,해약,해지환급"),
  rule("income", "기타소득", "환급/보험금", "환급,보험금,연말정산"),
  rule("income", "기타소득", "중고판매", "당근,중고,번개장터"),
  rule("income", "기타소득", "용돈/축하금", "용돈,축하금,축의금"),
  rule("income", "기타소득", "정산금", "정산,더치,엔빵,n빵"),
  rule("income", "사업소득", "매출", "매출"),
];

function matchesRule(r: KeywordRule, text: string) {
  const normal = normalizeText(text);
  if (!normal) return false;
  const compact = normal.replace(/ /g, "");
  return r.words.some((w) => compact.includes(w)) || (!!r.pattern && r.pattern.test(normal));
}

function fromKeywords(input: CategorizeInput, leaves: CategoryLike[], categories: CategoryLike[]) {
  const parentName = new Map(categories.map((c) => [c.id, c.name]));
  const find = (r: KeywordRule) =>
    leaves.find((c) => c.name === r.child && parentName.get(c.parentId!) === r.parent) ??
    leaves.find((c) => c.name === r.child && r.child !== "기타");
  // 내용은 무엇을 샀는지를, 거래처는 어디서 샀는지를 말한다. 품목을 먼저 본다.
  for (const text of [input.memo, input.counterparty]) {
    if (!text?.trim()) continue;
    for (const r of CATEGORY_KEYWORDS) {
      if (r.kind !== input.kind || !matchesRule(r, text)) continue;
      const hit = find(r);
      if (hit) return hit.id;
    }
  }
  return null;
}

type HistoryMatch = NonNullable<ReturnType<typeof fromHistory>>;

const round = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 10_000) / 10_000;

/** 기록 한두 건만으로 확신하지 않게 더하는 가상의 반대 근거 */
const HISTORY_PRIOR = 0.35;
const KEYWORD_CONFIDENCE = 0.6;
/** 닮은 정도에 따라 이력의 몫을 줄인다. */
const textTrust = (text: number) => (text >= 0.94 ? 1 : text >= CONFIDENT_TEXT ? 0.9 : 0.65);

/** 학습한 모델이 없을 때: 기존 추천을 1순위로 두고 나머지 이력과 키워드 후보를 잇는다. */
function baselineCandidates(past: HistoryMatch | null, keyword: string | null): CategoryCandidate[] {
  const total = (past?.scores.reduce((sum, s) => sum + s.score, 0) ?? 0) + HISTORY_PRIOR;
  const list: CategoryCandidate[] = (past?.scores ?? []).map((s) => {
    const own = textTrust(s.text) * (s.score / total);
    // 서로 다른 두 근거가 같은 분류를 가리키면 틀릴 가능성이 줄어든다.
    const confidence = s.categoryId === keyword ? 1 - (1 - own) * 0.5 : own;
    return { categoryId: s.categoryId, score: s.score, confidence, source: "history" };
  });
  const historyFirst = !!past && past.text >= CONFIDENT_TEXT;
  if (keyword) {
    const same = list.findIndex((c) => c.categoryId === keyword);
    if (!historyFirst) {
      const agreed = same >= 0 ? list.splice(same, 1)[0]! : null;
      list.unshift({ categoryId: keyword, score: agreed?.score ?? 0, confidence: Math.max(KEYWORD_CONFIDENCE, agreed?.confidence ?? 0), source: "keyword" });
    } else if (same < 0) list.push({ categoryId: keyword, score: 0, confidence: 0.2, source: "keyword" });
  }
  const [first, ...rest] = list;
  if (!first) return [];
  // 1순위는 기존 추천과 같게 두고, 나머지는 남은 가능성을 나눠 갖는다.
  first.confidence = Math.min(0.98, first.confidence);
  const sum = rest.reduce((a, c) => a + c.confidence, 0);
  const scale = sum > 0 ? Math.min(1, (1 - first.confidence) / sum) : 1;
  for (const c of rest) c.confidence = Math.min(first.confidence, c.confidence * scale);
  return [first, ...rest.sort((a, b) => b.confidence - a.confidence)];
}

/** 가계에 맞춘 값이 모델에 없을 때 쓰는 결합 비중. 닮은 기록이 확실할수록 이력을 더 믿는다. */
export const DEFAULT_CATEGORY_BLEND: CategoryBlend = {
  linearTemperature: 3,
  weights: [{ history: 0, keyword: 0.2 }, { history: 0.2, keyword: 0.1 }, { history: 0.3, keyword: 0.05 }, { history: 0.4, keyword: 0 }],
  temperature: 1,
};
const HISTORY_BUCKETS = [MIN_TEXT, CONFIDENT_TEXT, 0.94];

/** 결합에 쓰는 세 근거. 학습 스크립트가 비중을 맞출 때도 이 값을 그대로 쓴다. */
export interface CategoryEvidence {
  categoryIds: string[];
  history: number[];
  keyword: number[];
  /** 선형 모델의 점수(확률로 바꾸기 전) */
  linear: number[];
  bucket: number;
}

/** 후보는 모델이 아는 분류와 이력, 키워드에 나온 분류 가운데 지금 쓰는 것만이다. */
function gatherEvidence(input: CategorizeInput, past: HistoryMatch | null, keyword: string | null, model: CategoryModel, usable: Set<string>, now: Date): CategoryEvidence | null {
  const raw = scoreCategoryModel(model, { ...input, occurredAt: input.occurredAt ?? nowLocalDateTime(now) });
  const linear = new Map<string, number>();
  model.classes.forEach((id, i) => usable.has(id) && linear.set(id, raw[i]!));
  if (!linear.size) return null;
  const history = new Map(past?.scores.map((s) => [s.categoryId, s.score]));
  const total = [...history.values()].reduce((a, b) => a + b, 0) || 1;
  const categoryIds = [...new Set([...linear.keys(), ...history.keys(), ...(keyword ? [keyword] : [])])];
  // 모델이 배우지 못한 분류는 선형 근거가 없는 것으로 둔다.
  const floor = Math.min(...linear.values()) - 5;
  return {
    categoryIds,
    history: categoryIds.map((id) => (history.get(id) ?? 0) / total),
    keyword: categoryIds.map((id) => (id === keyword ? 1 : 0)),
    linear: categoryIds.map((id) => linear.get(id) ?? floor),
    bucket: HISTORY_BUCKETS.filter((t) => (past?.text ?? 0) >= t).length,
  };
}

/** 세 근거를 섞은 분류별 확률 */
export function blendCategoryEvidence(e: CategoryEvidence, blend: CategoryBlend): number[] {
  const w = blend.weights[e.bucket]!;
  const linear = softmax(e.linear, blend.linearTemperature);
  const mixed = linear.map((p, i) => w.history * e.history[i]! + w.keyword * e.keyword[i]! + (1 - w.history - w.keyword) * p);
  const sum = mixed.reduce((a, b) => a + b, 0) || 1;
  return softmax(mixed.map((p) => Math.log(p / sum + 1e-4)), blend.temperature);
}

function lookUp(input: CategorizeInput, history: CategorizeHistory[], categories: CategoryLike[], now: Date) {
  const leaves = categories.filter((c) => c.kind === input.kind && c.parentId && !c.archived);
  const usable = new Set(leaves.map((c) => c.id));
  return { usable, past: fromHistory(input, history, usable, now.getTime()), keyword: fromKeywords(input, leaves, categories) };
}

/** 결합 비중을 맞추는 학습 스크립트용. 추천할 근거가 없으면 null */
export function categoryEvidence(input: CategorizeInput, history: CategorizeHistory[], categories: CategoryLike[], model: CategoryModel, now: Date): CategoryEvidence | null {
  const { usable, past, keyword } = lookUp(input, history, categories, now);
  return gatherEvidence(input, past, keyword, model, usable, now);
}

/**
 * 분류 후보를 최대 3개까지 확신도와 함께 돌려준다.
 * 가계의 모델이 있으면 이력, 키워드와 섞고(hybrid_blend), 없으면 이력과 키워드만으로 기존과 같은 1순위를 낸다.
 */
export function suggestCategories(input: CategorizeInput, history: CategorizeHistory[], categories: CategoryLike[], options: { model?: CategoryModel | null; now?: Date } = {}): CategorySuggestions | null {
  const { model, now = new Date() } = options;
  if (!normalizeText(input.counterparty) && !normalizeText(input.memo)) return null;
  const { usable, past, keyword } = lookUp(input, history, categories, now);
  const evidence = model ? gatherEvidence(input, past, keyword, model, usable, now) : null;
  let candidates: CategoryCandidate[];
  if (model && evidence) {
    const blend = model.blend ?? DEFAULT_CATEGORY_BLEND;
    const w = blend.weights[evidence.bucket]!;
    const linear = softmax(evidence.linear, blend.linearTemperature);
    candidates = blendCategoryEvidence(evidence, blend).map((confidence, i) => {
      const parts: [SuggestionSource, number][] = [["model", (1 - w.history - w.keyword) * linear[i]!], ["history", w.history * evidence.history[i]!], ["keyword", w.keyword * evidence.keyword[i]!]];
      return { categoryId: evidence.categoryIds[i]!, confidence, score: evidence.linear[i]!, source: parts.reduce((a, b) => (b[1] > a[1] ? b : a))[0] };
    }).sort((a, b) => b.confidence - a.confidence);
  } else candidates = baselineCandidates(past, keyword);

  const top3 = candidates.slice(0, 3).map((c) => ({ ...c, confidence: round(c.confidence), score: Math.round(c.score * 10_000) / 10_000 }));
  const first = top3[0];
  if (!first) return null;
  // 지출수단은 분류를 어떻게 골랐든 같은 거래처의 지난 기록에서만 가져온다. 모델이 없으면 기존 동작을 지킨다.
  const paymentMethodId = first.source === "keyword" && !evidence ? null : (past?.scores.find((s) => s.categoryId === first.categoryId)?.paymentMethodId ?? null);
  return {
    categoryId: first.categoryId, paymentMethodId, source: first.source, confidence: first.confidence, top3,
    modelVersion: model && evidence ? model.version : BASELINE_VERSION,
    autoSelectRecommended: first.confidence >= AUTO_SELECT_CONFIDENCE,
  };
}

/** 학습한 모델 없이 1순위만 고른다. */
export function suggestCategory(input: CategorizeInput, history: CategorizeHistory[], categories: CategoryLike[], now: Date = new Date()): CategorySuggestion | null {
  const s = suggestCategories(input, history, categories, { now });
  return s && { categoryId: s.categoryId, paymentMethodId: s.paymentMethodId, source: s.source as CategorySuggestion["source"] };
}
