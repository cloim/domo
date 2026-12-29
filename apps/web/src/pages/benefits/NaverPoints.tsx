import { monthOf, type YearMonth } from "@domo/core";
import { useState } from "react";
import { Link } from "react-router";
import SelectControl from "../../components/SelectControl/index.ts";
import type { useBenefitReport } from "../../lib/benefits.ts";
import { formatShortDate, formatWon, formatYearMonth } from "../../lib/format.ts";

type Benefits = ReturnType<typeof useBenefitReport>;

export function NaverPoints({ month, benefits: { naver, links, txs } }: { month: YearMonth; benefits: Benefits }) {
  const { cards, current } = naver;
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [clearing, setClearing] = useState(false);
  const cardId = cards.length === 1 ? cards[0]!.id : selected || current?.cardId || "";
  const rows = (txs.data ?? []).filter((t) => monthOf(t.occurredAt) === month && (links?.matched.has(t.id) || links?.pending.has(t.id)))
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt));
  const points = Array.from(links?.matched.values() ?? []).reduce((sum, item) => sum + item.points, 0);

  async function read() {
    setMessage("");
    setClearing(false);
    setBusy(true);
    try {
      if (await naver.read(cardId)) {
        const result = await txs.refetch();
        if (result.isError) setMessage("적립 내역은 저장했어요. 지출을 새로 불러오지 못해 이전 기록으로 표시합니다.");
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "적립 내역을 읽지 못했어요. 다시 시도해 주세요.");
    } finally { setBusy(false); }
  }

  return (
    <section className="naver-points" aria-label="네이버 현대카드 적립">
      <header>
        <strong>네이버 현대카드 적립</strong>
        <button type="button" className="btn btn-ghost" onClick={() => void read()} disabled={busy || !cardId}>
          {busy ? "조회 중" : current ? "다시 조회" : "적립 조회"}
        </button>
      </header>
      {cards.length > 1 && (
        <SelectControl aria-label="연결할 네이버 현대카드" value={cardId} onChange={(e) => setSelected(e.target.value)}>
          <option value="" disabled>연결할 카드 선택</option>
          {cards.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </SelectControl>
      )}
      {current ? (
        <p className="hint num">{formatShortDate(new Date(current.readAt).toLocaleDateString("sv-SE"))} 조회, 매입 {current.statement.items.length}건 {formatWon(current.statement.expected)}원</p>
      ) : (
        <p className="hint">네이버에서 {formatYearMonth(month)} 내역을 열고 ‘지출과 연결’을 누르세요. 매입일, 가맹점, 적립액은 이 기기에만 저장해요.</p>
      )}
      <div role="status">{message}</div>
      {links && (current || rows.length > 0) && (
        <details>
          <summary className="num">승인 기준 {links.matched.size}건 연결, {formatWon(points)}원{links.pending.size > 0 && " / 보류 " + links.pending.size + "건"}</summary>
          <p className="hint">승인 후 3일 이내 매입된 내역 중 가맹점과 계산한 적립액이 하나씩 일치한 건입니다. 매입 전이거나 구분하기 어려운 네이버페이 결제는 혜택 합계와 비교에서 뺐어요.</p>
          <ul className="benefit-list">
            {rows.map((t) => {
              const match = links.matched.get(t.id);
              return (
                <li key={t.id}>
                  <Link to={"/records?m=" + month + "&entry=" + t.id}>
                    <span className="benefit-main">
                      <strong>{t.counterparty}</strong>
                      <small className="num">{formatShortDate(t.occurredAt.slice(0, 10))} 승인 {formatWon(t.amount)}원</small>
                    </span>
                    <strong className="benefit-amount num">
                      {match ? <>{formatWon(match.points)}원<small>{formatShortDate(match.date)} 매입</small></> : "보류"}
                    </strong>
                  </Link>
                </li>
              );
            })}
          </ul>
          {current && (clearing ? (
            <div className="benefit-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setClearing(false)}>취소</button>
              <button type="button" className="btn btn-ghost" onClick={() => { naver.clear(); setClearing(false); setMessage("이 달의 연결을 해제했어요. 지출은 그대로 유지됩니다."); }}>이 달 적립 내역 지우기</button>
            </div>
          ) : <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setClearing(true)}>연결 해제</button>)}
        </details>
      )}
    </section>
  );
}
