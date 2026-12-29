import {
  canEditTransaction,
  currentYearMonth,
  expandEntries,
  groupByDay,
  monthRange,
  parseYearMonth,
  summarizeEntries,
  isCheckCardPayment,
  type LedgerEntry,
  type MissedBenefit,
  type NaverMatch,
  type NotifyExcludeReason,
  type Transaction,
  type TransactionKind,
  type YearMonth,
} from "@domo/core";
import { BadgePercent, Banknote, CreditCard, NotebookPen, Plus, Search, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useNavigate, useOutletContext, useSearchParams } from "react-router";
import { TopBar } from "../../components/AppShell.tsx";
import { MonthSwitch } from "../../components/MonthSwitch.tsx";
import { comparisonReason, TARGET_LABEL, useBenefitReport } from "../../lib/benefits.ts";
import { formatTime, formatWon, isWeekend, weekdayOf } from "../../lib/format.ts";
import { useHousehold, useTransactions, useSuggestions, type HouseholdData, type Me } from "../../lib/queries.ts";
import { useMedia, WIDE_EDITOR } from "../../lib/useMedia.ts";
import { EntryForm, EntrySheet, type EntryPrefill, type Suggestion } from "./EntryForm.tsx";
import { CardSettlementDialog } from "./CardSettlementDialog.tsx";
import { RecordBudgets } from "../../components/RecordBudgets.tsx";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../../lib/api.ts";
import { excludeRegistration, finishPendingRegistration, pendingKey, usePendingRegistrations, type PendingRegistration } from "../../lib/notifyPending.ts";

const KINDS: { kind: TransactionKind; label: string }[] = [
  { kind: "expense", label: "지출" },
  { kind: "income", label: "수입" },
];

export function RecordsPage() {
  const me = useOutletContext<Me>();
  const [params, setParams] = useSearchParams();
  const month = parseYearMonth(params.get("m")) ?? currentYearMonth();
  const kind: TransactionKind = params.get("tab") === "income" ? "income" : "expense";
  const range = useMemo(() => monthRange(month), [month]);

  const household = useHousehold();
  const txs = useTransactions(range);
  const historySuggestions = useSuggestions();
  const wide = useMedia(WIDE_EDITOR);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [settlementOpen, setSettlementOpen] = useState(false);
  const [flashId, setFlashId] = useState<string | null>(null);
  const [prefill, setPrefill] = useState<EntryPrefill | null>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const pending = usePendingRegistrations();
  const [pendingItem, setPendingItem] = useState<PendingRegistration | null>(null);

  // 등록 알림을 눌러 들어오면 그 달과 탭으로 옮기고 채워진 입력 화면을 연다.
  useEffect(() => {
    const incoming = (location.state as { prefill?: EntryPrefill } | null)?.prefill;
    if (!incoming) return;
    const stateItem = (location.state as { pending?: PendingRegistration } | null)?.pending;
    const cachedItem = pending.data?.find((item) => item.id === incoming.pendingId);
    setPendingItem(stateItem ?? cachedItem ?? (incoming.pendingId ? {
      id: incoming.pendingId, deviceId: incoming.pendingId.split(":")[0]!, eventKey: incoming.pendingId.split(":")[1]!,
      packageName: "", postedAt: Date.now(), prefill: incoming,
    } : null));
    setPrefill(incoming);
    setSelectedId(null);
    if (!wide) setSheetOpen(true);
    const p = new URLSearchParams(params);
    p.set("m", incoming.occurredAt.slice(0, 7));
    p.set("tab", incoming.kind);
    navigate({ pathname: location.pathname, search: p.toString() }, { replace: true, state: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.state]);

  const entries = useMemo(() => expandEntries(txs.data ?? [], range), [txs.data, range]);
  const totals = useMemo(() => summarizeEntries(entries, household.data ?? { categories: [], paymentMethods: [] }), [entries, household.data]);
  const { report, links } = useBenefitReport(month);
  const missed = useMemo(() => new Map(report?.missed.map((m) => [m.transaction.id, m])), [report]);
  const day = params.get("day");
  const groups = useMemo(() => groupByDay(entries.filter((e) => e.transaction.kind === kind && (!day || e.occurredAt.slice(0, 10) === day))), [entries, kind, day]);
  const suggestions = useMemo<Suggestion[]>(() => {
    const seen = new Map<string, Suggestion>();
    for (const t of [...(txs.data ?? [])].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))) {
      if (!seen.has(t.counterparty)) seen.set(t.counterparty, { counterparty: t.counterparty, categoryId: t.categoryId, paymentMethodId: t.paymentMethodId });
    }
    return historySuggestions.data ?? [...seen.values()];
  }, [txs.data, historySuggestions.data]);

  const selected = (txs.data ?? []).find((t) => t.id === selectedId) ?? null;

  const update = (next: { m?: YearMonth; tab?: TransactionKind }) => {
    const p = new URLSearchParams(params);
    if (next.m) p.set("m", next.m);
    p.delete("entry"); p.delete("day");
    if (next.tab) p.set("tab", next.tab);
    setParams(p, { replace: true });
  };

  // 달이나 탭을 바꾸면 고르던 기록을 놓는다.
  useEffect(() => setSelectedId(null), [month, kind]);
  useEffect(() => {
    const id = params.get("entry");
    if (id && txs.data?.some((t) => t.id === id)) {
      setSelectedId(id);
      if (!wide) setSheetOpen(true);
      const next = new URLSearchParams(params); next.delete("entry"); setParams(next, { replace: true });
    }
    if (params.get("new") === "1") {
      setSelectedId(null);
      if (!wide) setSheetOpen(true);
      const next = new URLSearchParams(params); next.delete("new"); setParams(next, { replace: true });
    }
  }, [params, txs.data, wide, setParams]);

  function openEntry(id: string | null) {
    setPendingItem(null);
    setPrefill(null);
    setSelectedId(id);
    if (!wide) setSheetOpen(true);
  }

  async function onDone(saved: Transaction | null) {
    if (pendingItem && saved) {
      setFlashId(saved.id);
      await finishPendingRegistration(qc, pendingItem, "registered");
      await advancePending();
      return;
    }
    setPrefill(null);
    setSheetOpen(false);
    setSelectedId(null);
    if (saved) {
      setFlashId(saved.id);
      // 저장한 기록이 다른 달이나 탭이면 그 위치로 옮겨 결과를 바로 보여준다.
      const savedMonth = saved.occurredAt.slice(0, 7) as YearMonth;
      if (savedMonth !== month || saved.kind !== kind) update({ m: savedMonth, tab: saved.kind });
    }
  }

  async function advancePending() {
    if (!pendingItem) return;
    let remaining = qc.getQueryData<PendingRegistration[]>(pendingKey);
    // 시스템 알림에서 바로 진입해 목록 조회보다 먼저 저장한 경우도 이어서 처리한다.
    if (!remaining?.length) {
      remaining = await api<PendingRegistration[]>("/api/notify/registrations").catch(() => remaining);
      if (remaining) qc.setQueryData(pendingKey, remaining);
    }
    // 취소 알림은 새 기록이 아니라서 입력 화면으로 잇지 않는다. 등록 대기함에서 따로 확인한다.
    const next = remaining?.find((item) => item.id !== pendingItem.id && !item.isCancel);
    if (next) {
      navigate("/records", { replace: true, state: { prefill: { ...next.prefill, pendingId: next.id }, pending: next } });
    } else {
      setPendingItem(null);
      setPrefill(null);
      setSheetOpen(false);
      setSelectedId(null);
    }
  }

  async function excludePending(reason: NotifyExcludeReason) {
    if (!pendingItem) return;
    await excludeRegistration(qc, pendingItem, reason);
    await advancePending();
  }

  const data = household.data;
  const canEdit = (t: Transaction | null) => !t || !data || canEditTransaction({ memberId: data.me.memberId, role: data.me.role }, t);
  const form = data && (
    <EntryForm data={data} kind={kind} transaction={selected} prefill={selected ? null : prefill} canEdit={canEdit(selected)} suggestions={suggestions} onDone={onDone} pending={selected ? null : pendingItem} onExclude={excludePending} missed={missed.get(selected?.id ?? "")} />
  );
  const formTitle = selected ? (canEdit(selected) ? "기록 수정" : "기록 보기") : pendingItem ? "대기 알림 등록" : "새 기록";

  return (
    <>
      <TopBar title="입출기록" me={me} actions={<><button type="button" className="icon-btn" title="기록 검색" aria-label="기록 검색" onClick={() => navigate("/search")}><Search size={20} /></button><button type="button" className="icon-btn" title="카드 정산" aria-label="카드 정산" onClick={() => setSettlementOpen(true)}><CreditCard size={20} aria-hidden="true" /></button></>} />
      <div className="content">
        <div className="records">
          <section className="ledger" aria-label="입출 내역">
            <div className="ledger-inner">
              <div className="ledger-head">
                <MonthSwitch value={month} onChange={(m) => update({ m })} />
                <div className="kind-tabs" role="tablist" aria-label="지출과 수입">
                  {KINDS.map((k) => (
                    <button
                      key={k.kind}
                      type="button"
                      role="tab"
                      className={`kind-tab ${k.kind}`}
                      aria-selected={kind === k.kind}
                      onClick={() => update({ tab: k.kind })}
                    >
                      <span className="kind-tab-label">{k.label}</span>
                      {txs.isPending ? (
                        <span className="skeleton" style={{ width: 120, height: 28, marginTop: 2 }} />
                      ) : (
                        <span className="kind-tab-amount num">
                          {formatWon(totals[k.kind])}
                          <small>원</small>
                        </span>
                      )}
                    </button>
                  ))}
                </div>
                <div className="cash-summary" aria-label="출금 기준 월 요약">
                  {txs.isPending || !data ? <span className="skeleton" style={{ height: 28, width: "100%" }} /> : <>
                    <span>실지출 <strong className="num">{formatWon(totals.realExpense)}원</strong></span>
                    <span>월 잔액 <strong className="num">{formatWon(totals.balance)}원</strong></span>
                    {!!report?.missedTotal && <Link to={`/benefits?m=${month}`}>놓친 혜택 <strong className="num">{formatWon(report.missedTotal)}원</strong></Link>}
                  </>}
                </div>
                {data && txs.data && <RecordBudgets month={month} transactions={txs.data} household={data} />}
              </div>
              {day && <button type="button" className="btn btn-ghost" onClick={() => { const p = new URLSearchParams(params); p.delete("day"); setParams(p); }}>{day} 선택 해제 <X size={15} /></button>}
              {txs.isPending || !data ? (
                <LedgerSkeleton />
              ) : txs.isError && !txs.data ? (
                <div className="empty" role="alert">
                  <strong>내역을 불러오지 못했어요</strong>
                  <span>{(txs.error as Error).message}</span>
                  <button type="button" className="btn btn-ghost" onClick={() => void txs.refetch()}>
                    다시 시도
                  </button>
                </div>
              ) : groups.length === 0 ? (
                <div className="empty">
                  <NotebookPen size={28} aria-hidden="true" />
                  <strong>이 달의 {kind === "expense" ? "지출" : "수입"} 기록이 없어요</strong>
                  {!wide && (
                    <button type="button" className="btn btn-accent" onClick={() => openEntry(null)}>
                      <Plus size={18} aria-hidden="true" /> 기록 추가
                    </button>
                  )}
                </div>
              ) : (
                groups.map((g) => {
                  const dayTotal = g.entries.length > 1 && kind === "expense" ? summarizeEntries(g.entries, data) : null;
                  return (
                  <div key={g.date} className="day">
                    <div className={`day-date${isWeekend(g.date) ? " weekend" : ""}`}>
                      <span className="day-num num">{Number(g.date.slice(8))}</span>
                      <span className="day-week">{weekdayOf(g.date)}</span>
                    </div>
                    <div className="day-body">
                      {g.entries.map((e) => (
                        <EntryRow key={e.key} entry={e} data={data} points={links?.matched.get(e.transaction.id)} pending={links?.pending.has(e.transaction.id)} missed={missed.get(e.transaction.id)} current={e.transaction.id === selectedId} flash={e.transaction.id === flashId} onOpen={() => openEntry(e.transaction.id)} />
                      ))}
                      {g.entries.length > 1 && (
                        <div className="day-total num">
                          {!dayTotal ? `${formatWon(g.total)}원` : <>
                            사용 {formatWon(dayTotal.expense)}원
                            {" | "}출금 {formatWon(dayTotal.realExpense)}원
                          </>}
                        </div>
                      )}
                    </div>
                  </div>
                  );
                })
              )}
            </div>
          </section>

          <aside className="editor-panel" aria-label={formTitle}>
            <div className="editor-head">
              <h2>{formTitle}</h2>
              {selected && (
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setSelectedId(null)}>
                  <Plus size={15} aria-hidden="true" /> 새 기록
                </button>
              )}
            </div>
            {wide && form}
          </aside>
        </div>
      </div>

      <button type="button" className="fab" aria-label="기록 추가" onClick={() => openEntry(null)}>
        <Plus size={28} aria-hidden="true" />
      </button>
      {data && <EntrySheet open={!wide && sheetOpen} title={formTitle} onClose={() => setSheetOpen(false)} data={data} kind={kind} transaction={selected} prefill={selected ? null : prefill} canEdit={canEdit(selected)} suggestions={suggestions} onDone={onDone} pending={selected ? null : pendingItem} onExclude={excludePending} missed={missed.get(selected?.id ?? "")} />}
      {settlementOpen && <CardSettlementDialog key={month} month={month} onClose={() => setSettlementOpen(false)} />}
    </>
  );
}

function EntryRow({ entry, data, points, pending, missed, current, flash, onOpen }: { entry: LedgerEntry; points?: NaverMatch; pending?: boolean; data: HouseholdData; missed: MissedBenefit | undefined; current: boolean; flash: boolean; onOpen: () => void }) {
  const t = entry.transaction;
  const category = data.categories.find((c) => c.id === t.categoryId);
  const member = data.members.find((m) => m.id === t.memberId);
  const method = data.paymentMethods.find((m) => m.id === t.paymentMethodId);
  const cashLike = t.kind === "income" || method?.type === "cash";
  return (
    <button type="button" className={`entry${flash ? " entry-flash" : ""}`} aria-current={current} onClick={onOpen}>
      <span className={`entry-method-icon${cashLike && t.kind === "expense" ? " is-cash" : ""}`} title={`${member?.displayName ? `${member.displayName}, ` : ""}${t.kind === "income" ? "수입" : cashLike ? "현금" : "카드"}`} aria-label={t.kind === "income" ? "수입" : cashLike ? "현금" : "카드"}>
        {cashLike ? <Banknote size={18} aria-hidden="true" /> : <CreditCard size={18} aria-hidden="true" />}
      </span>
      <span className="entry-main">
        <span className="entry-title">
          {t.counterparty}
          {t.recurringId && <span className="badge" style={{ marginLeft: 6, verticalAlign: 2 }}>고정</span>}
          {isCheckCardPayment(t, data) && <span className="badge" title="체크카드는 사용 시 출금되어 카드대금을 지출 합계에서 제외합니다." style={{ marginLeft: 6, verticalAlign: 2 }}>중복 정산 제외</span>}
        </span>
        <span className="entry-meta">
          {t.memo ? <span className="entry-memo">{t.memo}</span> : <span>{category?.name ?? "미분류"}</span>}
          <span className="sep" aria-hidden="true" />
          <span>{method ? method.name : formatTime(entry.occurredAt)}</span>
        </span>
        {(!entry.installment || entry.installment.index === 1) && (
          points ? <small className="entry-points num">네이버 적립 {formatWon(points.points)}원 연결</small>
            : pending ? <small className="entry-points is-pending">네이버 적립 확인 중</small> : null
        )}
        {missed && (
          <span className={`entry-missed num${missed.forTarget ? " is-target" : ""}`}>
            <BadgePercent size={14} aria-hidden="true" />
            <span>
              {missed.forTarget ? <><s>{missed.better.name} 썼다면 +{formatWon(missed.gain)}원</s> <small>{TARGET_LABEL}</small></> : <>{missed.better.name} 썼다면 +{formatWon(missed.gain)}원</>}
              <small className="entry-reason">{comparisonReason(method?.name ?? "", missed.restriction, missed.rule)}</small>
            </span>
          </span>
        )}
      </span>
      <span className={`entry-amount num ${t.kind}`}>
        {t.kind === "income" ? "+" : ""}
        {formatWon(entry.amount)}
        {entry.installment && (
          <small>
            할부 {entry.installment.index}/{entry.installment.total}
          </small>
        )}
      </span>
    </button>
  );
}

function LedgerSkeleton() {
  return (
    <div aria-busy="true" aria-label="불러오는 중">
      {[0, 1, 2].map((i) => (
        <div key={i} className="day">
          <div className="day-date">
            <span className="skeleton" style={{ display: "block", width: 30, height: 26, margin: "0 auto" }} />
          </div>
          <div className="day-body" style={{ display: "flex", flexDirection: "column", gap: 14, paddingTop: 4 }}>
            {[0, 1].map((j) => (
              <span key={j} className="skeleton" style={{ height: 36 }} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
