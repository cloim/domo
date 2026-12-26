import { useEffect, useMemo, useState } from "react";
import { useOutletContext, useSearchParams } from "react-router";
import { canEditTransaction, type Transaction } from "@domo/core";
import { TopBar } from "../../components/AppShell.tsx";
import SelectControl from "../../components/SelectControl/SelectControl.tsx";
import { formatWon } from "../../lib/format.ts";
import { useHousehold, useSuggestions, type Me } from "../../lib/queries.ts";
import { useSearch, type SearchFilters } from "../../lib/search.ts";
import { EntrySheet } from "./EntryForm.tsx";

export function SearchPage() {
  const me = useOutletContext<Me>();
  const household = useHousehold();
  const suggestions = useSuggestions();
  // 취소 알림의 원래 기록 찾기처럼 다른 화면이 조건을 넘길 수 있다.
  const [params] = useSearchParams();
  const amountParam = (key: string) => (params.get(key) ?? "").replace(/\D/g, "").slice(0, 11);
  const [text, setText] = useState(() => (params.get("q") ?? "").slice(0, 100));
  const [member, setMember] = useState("");
  const [min, setMin] = useState(() => amountParam("min"));
  const [max, setMax] = useState(() => amountParam("max"));
  const [selected, setSelected] = useState<Transaction | null>(null);
  // 입력이 잠시 멈추면 찾는다.
  const [filters, setFilters] = useState<SearchFilters>({ text, member, min, max });
  useEffect(() => {
    const timer = setTimeout(() => setFilters({ text, member, min, max }), 250);
    return () => clearTimeout(timer);
  }, [text, member, min, max]);
  const search = useSearch(filters);
  const results = useMemo(() => search.data?.pages.flatMap((p) => p.items) ?? [], [search.data]);
  const last = search.data?.pages.at(-1);
  const names = new Map(household.data?.members.map((m) => [m.id, m.displayName]));
  return <><TopBar title="기록 검색" parent={{ to: "/records", label: "입출기록" }} me={me} />
    <div className="content"><div className="page search-page">
      <div className="search-filters">
        <label className="field"><span className="search-filter-title">거래처와 메모</span><input autoFocus type="search" className="input" value={text} onChange={(e) => { setText(e.target.value); }} maxLength={100} placeholder="전체 기간에서 검색" /></label>
        <label className="field"><span className="search-filter-title">구성원</span><SelectControl aria-label="구성원" value={member} onChange={(e) => { setMember(e.target.value); }}><option value="">전체</option>{household.data?.members.map((m) => <option key={m.id} value={m.id}>{m.displayName}</option>)}</SelectControl></label>
        <label className="field"><span className="search-filter-title">최소 금액</span><input className="input" inputMode="numeric" type="number" min="0" value={min} onChange={(e) => { setMin(e.target.value.replace(/\D/g, "").slice(0, 11)); }} /></label>
        <label className="field"><span className="search-filter-title">최대 금액</span><input className="input" inputMode="numeric" type="number" min={min || 0} value={max} onChange={(e) => { setMax(e.target.value.replace(/\D/g, "").slice(0, 11)); }} /></label>
      </div>
      <p className="muted" role="status">{last ? `원거래 ${last.total}건, 금액은 할부 전체 금액 기준입니다.` : "찾는 중이에요."}</p>
      {last?.local && <p className="muted" role="status">서버에 연결되지 않아 이 기기에 보관된 달의 기록에서만 찾았어요.</p>}
      {Number(min) > Number(max) && max && <p role="alert">최대 금액을 최소 금액 이상으로 입력해 주세요.</p>}
      {search.isPending ? <div className="skeleton" style={{ height: 200 }} /> : search.isError ? <div className="empty" role="alert"><strong>{search.error.message}</strong><button className="btn" onClick={() => void search.refetch()}>다시 시도</button></div> : !results.length ? <div className="empty"><strong>검색 조건에 맞는 기록이 없어요</strong><button className="btn btn-ghost" onClick={() => { setText(""); setMember(""); setMin(""); setMax(""); }}>조건 초기화</button></div> : <div className="search-results">
        {results.map((t) => <button key={t.id} type="button" className="search-result" onClick={() => setSelected(t)}>
          <time>{t.occurredAt.slice(0, 10)}</time><span><strong>{t.counterparty}</strong>{t.memo && <small>{t.memo}</small>}<small>{names.get(t.memberId)}{t.installmentMonths > 1 ? ` | ${t.installmentMonths}개월 할부` : ""}</small></span><strong className={`num ${t.kind}`}>{t.kind === "income" ? "+" : ""}{formatWon(t.amount)}원</strong>
        </button>)}
        {search.hasNextPage && <button className="btn btn-ghost" disabled={search.isFetchingNextPage} onClick={() => void search.fetchNextPage()}>{search.isFetchingNextPage ? "불러오는 중…" : "50건 더 보기"}</button>}
      </div>}
    </div></div>
    {household.data && <EntrySheet open={!!selected} onClose={() => setSelected(null)} title={selected ? (canEditTransaction({ memberId: household.data.me.memberId, role: household.data.me.role }, selected) ? "기록 수정" : "기록 보기") : "기록 상세"} data={household.data} kind={selected?.kind ?? "expense"} transaction={selected} canEdit={!!selected && canEditTransaction({ memberId: household.data.me.memberId, role: household.data.me.role }, selected)} suggestions={suggestions.data ?? []} onDone={() => setSelected(null)} />}
    </>;
}
