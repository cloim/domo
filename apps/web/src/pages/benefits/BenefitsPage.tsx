import { categoryByName, categoryPath, currentYearMonth, hasBenefits, nowLocalDateTime, parseYearMonth, type BenefitReport, type CardBenefitStatus, type CardRecommendation, type YearMonth } from "@domo/core";
import { ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useOutletContext, useSearchParams } from "react-router";
import { TopBar } from "../../components/AppShell.tsx";
import { MonthSwitch } from "../../components/MonthSwitch.tsx";
import SelectControl from "../../components/SelectControl/index.ts";
import { api } from "../../lib/api.ts";
import { anyBenefits, benefitWord, BLOCK_LABEL, comparisonReason, TARGET_LABEL, useBenefitReport, useCardRecommendations } from "../../lib/benefits.ts";
import { formatShortDate, formatWon } from "../../lib/format.ts";
import { useHousehold, type HouseholdData, type Me } from "../../lib/queries.ts";
import { useNumericInputMode } from "../../lib/useMedia.ts";
import { NaverPoints } from "./NaverPoints.tsx";
import "./benefits.css";

const MISSED_PREVIEW = 8;

export function BenefitsPage() {
  const me = useOutletContext<Me>();
  const household = useHousehold();
  const [params, setParams] = useSearchParams();
  const month = parseYearMonth(params.get("m")) ?? currentYearMonth();
  const benefits = useBenefitReport(month);
  const { report, txs } = benefits;
  const data = household.data;
  const failed = [household, txs].find((q) => q.isError && !q.data);

  return (
    <>
      <TopBar title="카드 혜택" me={me} />
      <div className="content">
        <div className="page benefits-page">
          {failed ? (
            <div className="empty" role="alert">
              <strong>{failed.error?.message}</strong>
              <button type="button" className="btn btn-ghost" onClick={() => void failed.refetch()}>다시 시도</button>
            </div>
          ) : !data ? (
            <span className="skeleton" style={{ display: "block", height: 240 }} aria-label="불러오는 중" />
          ) : !anyBenefits(data) ? (
            <div className="empty">
              <strong>등록한 카드 혜택이 없어요</strong>
              <span>카드고릴라 주소를 넣으면 AI가 혜택을 정리해 드려요</span>
              <Link className="btn btn-primary" to={settingsLink(data.paymentMethods.find((m) => m.type === "card" && !m.archived)?.id)}>카드 혜택 등록</Link>
            </div>
          ) : (
            <>
              <Recommender data={data} />
              <section aria-label="월별 혜택">
                <MonthSwitch value={month} onChange={(m) => setParams({ m }, { replace: true })} />
                {benefits.naver.cards.length > 0 && <NaverPoints key={month} month={month} benefits={benefits} />}
                {report ? <Report key={month} report={report} month={month} data={data} /> : <span className="skeleton" style={{ display: "block", height: 240, marginTop: 16 }} aria-label="불러오는 중" />}
              </section>
            </>
          )}
        </div>
      </div>
    </>
  );
}

const settingsLink = (id?: string) => `/settings/payment-methods${id ? `?id=${id}&tab=benefits` : ""}`;

function Recommender({ data }: { data: HouseholdData }) {
  const numericMode = useNumericInputMode();
  const [amount, setAmount] = useState(0);
  const [counterparty, setCounterparty] = useState("");
  /** 사용처로 정한 분류. id 가 null 이면 찾지 못한 것이다. */
  const [auto, setAuto] = useState<{ id: string | null } | null>(null);
  const [picked, setPicked] = useState("");
  const [picking, setPicking] = useState(false);
  const [includeFamily, setIncludeFamily] = useState(false);
  // 입력하는 동안 순위가 흔들리지 않게 화면을 연 시각을 결제 시각으로 쓴다.
  const [occurredAt] = useState(() => nowLocalDateTime());

  const place = counterparty.trim();
  useEffect(() => {
    if (!place) return setAuto(null);
    const named = categoryByName(place, data.categories);
    if (named) return setAuto({ id: named });
    let cancelled = false;
    // 입력하는 동안에는 앞서 찾은 분류를 그대로 두어 화면이 깜빡이지 않게 한다.
    const timer = setTimeout(() => {
      api<{ categoryId: string | null }>(`/api/transactions/suggest?${new URLSearchParams({ kind: "expense", counterparty: place })}`)
        .then((s) => { if (!cancelled) setAuto({ id: s.categoryId }); })
        .catch(() => { if (!cancelled) setAuto({ id: null }); }); // 추천이 없으면 직접 고르게 한다.
    }, 250);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [place, data.categories]);

  const categoryId = picked || auto?.id || "";
  const category = data.categories.find((c) => c.id === categoryId);
  const ranking = useCardRecommendations({ amount, counterparty: place, memo: null, categoryId, occurredAt }, includeFamily);
  const familyCards = data.paymentMethods.some((m) => !m.archived && hasBenefits(m) && (m.holderName || (m.holderMemberId && m.holderMemberId !== data.me.memberId)));
  const parents = data.categories.filter((c) => c.kind === "expense" && !c.parentId && !c.archived);
  const ready = amount > 0 && !!place;

  return (
    <section className="panel benefit-recommender">
      <h2>어느 카드로 낼까요</h2>
      <div className="benefit-inputs">
        <div className="field">
          <label className="field-label" htmlFor="bf-counterparty">사용처</label>
          <input id="bf-counterparty" className="input" maxLength={60} autoComplete="off" placeholder="예: 스타벅스, 외식" value={counterparty} onChange={(e) => { setCounterparty(e.target.value); setPicked(""); setPicking(false); }} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="bf-amount">금액 (원)</label>
          <input id="bf-amount" className="input num" inputMode={numericMode} autoComplete="off" placeholder="0" value={amount ? formatWon(amount) : ""} onChange={(e) => setAmount(Number(e.target.value.replace(/\D/g, "").slice(0, 10)))} />
        </div>
      </div>
      {place && category && !picking ? (
        <p className="benefit-category">{categoryPath(category, data.categories)} 분류로 계산해요 <button type="button" onClick={() => setPicking(true)}>변경</button></p>
      ) : place && (picking || auto) ? (
        <div className="field benefit-category-pick">
          <label className="field-label" htmlFor="bf-category">{picking ? "분류" : "어떤 업종인가요? 고르면 더 정확해요"}</label>
          <SelectControl id="bf-category" autoFocus={picking} className={categoryId ? "" : "is-placeholder"} value={categoryId} onChange={(e) => { setPicked(e.target.value); setPicking(false); }}>
            <option value="" disabled>분류 선택</option>
            {parents.map((p) => (
              <optgroup key={p.id} label={p.name}>
                {data.categories.filter((c) => c.parentId === p.id && !c.archived).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </optgroup>
            ))}
          </SelectControl>
        </div>
      ) : null}
      {familyCards && (
        <label className="benefit-check">
          <input type="checkbox" checked={includeFamily} onChange={(e) => setIncludeFamily(e.target.checked)} /> 가족 명의 카드도 비교
        </label>
      )}
      <div aria-live="polite">
        {!ready ? <p className="benefit-empty">사용처와 금액을 입력하면 혜택이 큰 순서로 보여드려요</p>
          : !ranking ? <span className="skeleton" style={{ display: "block", height: 120 }} aria-label="계산 중" />
          : !ranking.length ? <p className="benefit-empty">이 결제에 적용할 혜택을 확인할 수 없어 추천을 생략했어요</p>
          : <ol className="benefit-rank">{ranking.map((r, i) => <RankItem key={r.method.id} item={r} best={i === 0 && r.amount > 0} />)}</ol>}
      </div>
    </section>
  );
}

function RankItem({ item: { method, amount, rule, blocked, restriction, next }, best }: { item: CardRecommendation; best: boolean }) {
  return (
    <li>
      <span className="benefit-main">
        <strong>{method.name} {best && <span className="badge badge-accent">추천</span>}</strong>
        <small>
          {rule ? `${rule.name}${blocked ? `, ${BLOCK_LABEL[blocked]}` : ""}` : "대상 혜택 없음"}
          {rule?.note && <><br />{rule.note}</>}
        </small>
        {restriction && !blocked && <small>{restriction.ruleName} {BLOCK_LABEL[restriction.reason]}</small>}
        {next && <small className="num">다음 달 혜택까지 실적 {formatWon(next.remaining)}원 남음</small>}
      </span>
      <strong className={`benefit-amount num${amount > 0 ? "" : " is-zero"}`}>{formatWon(amount)}원{rule && amount > 0 && <small>{benefitWord(rule)}</small>}</strong>
    </li>
  );
}

function Report({ report, month, data }: { report: BenefitReport; month: YearMonth; data: HouseholdData }) {
  const [showAll, setShowAll] = useState(false);
  const missed = showAll ? report.missed : report.missed.slice(0, MISSED_PREVIEW);
  const methodName = (id: string | null) => data.paymentMethods.find((m) => m.id === id)?.name ?? "지출수단 없음";
  const shortfalls = report.cards.filter((c) => c.shortfall);

  return (
    <>
      <dl className="benefit-summary">
        <div><dt>받은 혜택</dt><dd className="num">{formatWon(report.received)}<small>원</small></dd></div>
        <div className="is-missed"><dt>놓친 혜택</dt><dd className="num">{formatWon(report.missedTotal)}<small>원</small></dd></div>
      </dl>
      <p className="hint benefit-basis">등록한 혜택과 기록으로 계산한 예상 금액이라 카드사 청구 내역과 다를 수 있어요</p>
      {report.unregistered.length > 0 && (
        <div className="benefit-unregistered">
          <span>혜택을 등록하지 않아 비교에서 뺀 카드</span>
          {report.unregistered.map(({ method, count }) => <Link key={method.id} to={settingsLink(method.id)}>{method.name}{count > 0 && ` ${count}건`}</Link>)}
        </div>
      )}
      <div className="plan-grid">
        <section className="panel">
          <h2>다른 카드로 냈다면</h2>
          {!report.missed.length ? <p className="benefit-empty">놓친 혜택이 없어요</p> : (
            <ul className="benefit-list">
              {missed.map(({ transaction: t, better, rule, received, gain, forTarget, restriction }) => (
                <li key={t.id}>
                  <Link to={`/records?m=${month}&entry=${t.id}`}>
                    <span className="benefit-main">
                      <strong>{t.counterparty}</strong>
                      <small className="num">{formatShortDate(t.occurredAt.slice(0, 10))}, {methodName(t.paymentMethodId)} {formatWon(t.amount)}원{received > 0 && ` (${formatWon(received)}원 받음)`}</small>
                      <small>{better.name}: {rule.name}</small>
                      {restriction && <small>{comparisonReason(methodName(t.paymentMethodId), restriction, rule)}</small>}
                    </span>
                    <strong className={`benefit-amount num${forTarget ? " is-zero" : ""}`}>{forTarget ? <><s>+{formatWon(gain)}원</s><small>{TARGET_LABEL}</small></> : `+${formatWon(gain)}원`}</strong>
                    <ChevronRight size={16} aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {report.missed.length > MISSED_PREVIEW && <button type="button" className="btn btn-ghost btn-block benefit-more" onClick={() => setShowAll((v) => !v)}>{showAll ? "접기" : `${report.missed.length - MISSED_PREVIEW}건 더 보기`}</button>}
          {shortfalls.length > 0 && (
            <>
              <h2 className="benefit-subhead">전월 실적이 모자라 못 받은 혜택</h2>
              <ul className="benefit-list">
                {shortfalls.map(({ method, shortfall }) => (
                  <li key={method.id}>
                    <div>
                      <span className="benefit-main">
                        <strong>{method.name}</strong>
                        <small className="num">{formatWon(shortfall!.required)}원 구간까지 {formatWon(shortfall!.lacking)}원 부족</small>
                      </span>
                      <strong className="benefit-amount num">+{formatWon(shortfall!.lost)}원</strong>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
        <section className="panel">
          <h2>카드별 실적과 한도</h2>
          {report.cards.map((c) => <CardStatus key={c.method.id} card={c} month={month} />)}
        </section>
      </div>
    </>
  );
}

function CardStatus({ card: { method, previousSpend, spend, next, received, totalCap, rules }, month }: { card: CardBenefitStatus; month: YearMonth }) {
  return (
    <article className="benefit-card">
      <header>
        <Link to={settingsLink(method.id)}>{method.name}</Link>
        <strong className="num">{formatWon(received)}원{totalCap !== null && <small> / {formatWon(totalCap)}원</small>}</strong>
      </header>
      {next && <progress value={spend} max={next.required} aria-label={`${method.name} 이번 달 실적`} />}
      <p className="num">
        {Number(month.slice(5))}월 실적 {formatWon(spend)}원{next && `, ${formatWon(next.required)}원까지 ${formatWon(next.remaining)}원 남음`}
        <br />전월 실적 {formatWon(previousSpend)}원
      </p>
      {rules.length > 0 && (
        <ul>
          {rules.map(({ rule, received: amount, tier }) => (
            <li key={rule.id}>
              <span>{rule.name}</span>
              <span className="num">{!tier && !amount ? BLOCK_LABEL.performance : `${formatWon(amount)}${tier?.monthlyCap != null ? ` / ${formatWon(tier.monthlyCap)}` : ""}원`}</span>
            </li>
          ))}
        </ul>
      )}
    </article>
  );
}
