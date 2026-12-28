import {
  computeStats,
  currentYearMonth,
  expandEntries,
  monthOf,
  monthRange,
  nowLocalDateTime,
  parseYearMonth,
  performanceByMethod,
  performanceRange,
  shiftMonth,
  type CategoryStat,
  type DateRange,
  type PeriodStats,
  type StatSlice,
  type TransactionKind,
  type YearMonth,
  type ExpenseBasis,
} from "@domo/core";
import type { ChartOptions, TooltipItem } from "chart.js";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useMemo, useState } from "react";
import { Bar, Doughnut } from "react-chartjs-2";
import { useOutletContext, useSearchParams } from "react-router";
import { TopBar } from "../../components/AppShell.tsx";
import { MonthSwitch } from "../../components/MonthSwitch.tsx";
import { InkCalendar } from "../../components/InkCalendar.tsx";
import { formatShortDate, formatWon, formatWonShort } from "../../lib/format.ts";
import { useHousehold, useTransactions, type Me } from "../../lib/queries.ts";
import { useCardBills } from "../../lib/useCardBills.ts";
import { baseOptions, MAX_SLICES, SERIES, token } from "./charts.ts";

type Mode = "month" | "range";

/** 기간이 길면 일별 막대가 너무 가늘어져 월별로 묶는다. */
const DAILY_LIMIT_DAYS = 62;

export function StatsPage() {
  const me = useOutletContext<Me>();
  const [kind, setKind] = useState<TransactionKind>("expense");
  const [basis, setBasis] = useState<ExpenseBasis>("usage");
  const [mode, setMode] = useState<Mode>("month");
  // 달력에서 그날 기록을 보고 돌아와도 보던 달이 남도록 주소에 둔다.
  const [params, setParams] = useSearchParams();
  const month = parseYearMonth(params.get("m")) ?? currentYearMonth();
  const setMonth = (m: YearMonth) => setParams({ m }, { replace: true });
  const [custom, setCustom] = useState<DateRange>(() => ({ start: monthRange(shiftMonth(currentYearMonth(), -2)).start, end: monthRange(currentYearMonth()).end }));
  const range = useMemo(() => (mode === "month" ? monthRange(month) : custom), [mode, month, custom]);

  const household = useHousehold();
  const txs = useTransactions(kind === "expense" ? { start: performanceRange(monthOf(range.start)).start, end: range.end } : range);
  const performance = useMemo(() => {
    if (kind === "expense" && txs.data && household.data) return performanceByMethod(txs.data, range, household.data);
  }, [kind, txs.data, range, household.data]);
  const stats = useMemo(() => {
    if (!txs.data || !household.data) return null;
    return computeStats(expandEntries(txs.data, range), kind, range, household.data, basis);
  }, [txs.data, household.data, kind, range, basis]);

  // 진행 중인 기간은 오늘까지 지난 날만 평균에 넣는다.
  const today = nowLocalDateTime().slice(0, 10);
  const days = stats?.daily.filter((d) => d.date <= today).length ?? 0;

  return (
    <>
      <TopBar title="통계" me={me} />
      <div className="content">
        <div className="page">
          <div className="stats-controls">
            <div className="stats-tab-controls">
              <div className="segmented" role="group" aria-label="종류">
                <button type="button" aria-pressed={kind === "expense"} onClick={() => setKind("expense")}>
                  지출
                </button>
                <button type="button" aria-pressed={kind === "income"} onClick={() => setKind("income")}>
                  수입
                </button>
              </div>
              <div className="segmented" role="group" aria-label="조회 단위">
                <button type="button" aria-pressed={mode === "month"} onClick={() => setMode("month")}>
                  월
                </button>
                <button type="button" aria-pressed={mode === "range"} onClick={() => setMode("range")}>
                  기간
                </button>
              </div>
              {kind === "expense" && <div className="segmented" role="group" aria-label="지출 집계 기준">
                <button type="button" aria-label="사용 기준" aria-pressed={basis === "usage"} onClick={() => setBasis("usage")}>사용<span className="stats-basis-suffix"> 기준</span></button>
                <button type="button" aria-label="출금 기준" aria-pressed={basis === "cash"} onClick={() => setBasis("cash")}>출금<span className="stats-basis-suffix"> 기준</span></button>
              </div>}
            </div>
            {mode === "month" ? (
              <MonthSwitch value={month} onChange={setMonth} />
            ) : (
              <div className="range-inputs">
                <input
                  type="date"
                  className="input"
                  aria-label="시작일"
                  value={custom.start}
                  max={custom.end}
                  onChange={(e) => e.target.value && setCustom((c) => ({ ...c, start: e.target.value }))}
                />
                <span aria-hidden="true">~</span>
                <input
                  type="date"
                  className="input"
                  aria-label="종료일"
                  value={custom.end}
                  min={custom.start}
                  onChange={(e) => e.target.value && setCustom((c) => ({ ...c, end: e.target.value }))}
                />
              </div>
            )}
          </div>

          {!stats ? (
            txs.isError || household.isError ? (
              <div className="empty" role="alert">
                <strong>통계를 불러오지 못했어요</strong>
                <button type="button" className="btn btn-ghost" onClick={() => void txs.refetch()}>
                  다시 시도
                </button>
              </div>
            ) : (
              <StatsSkeleton />
            )
          ) : (
            <>
              <div className="stats-headline">
                <span className="stats-total num">
                  {formatWon(stats.total)}
                  <small>원</small>
                </span>
                <span className="stats-facts">
                  <span>
                    <b className="num">{stats.count}</b>건
                  </span>
                  <span>
                    하루 평균 <b className="num">{formatWon(Math.round(stats.total / Math.max(days, 1)))}</b>원
                  </span>
                </span>
              </div>
              {stats.count === 0 ? (
                <div className="empty">
                  <strong>이 기간의 {kind === "expense" ? "지출" : "수입"} 기록이 없어요</strong>
                  <span>기간을 바꾸거나 입출기록에서 기록을 추가해 주세요.</span>
                </div>
              ) : (
                <div className="stats-grid">
                  <CategoryPanel stats={stats} />
                  <TimelinePanel stats={stats} />
                  {mode === "month" && kind === "expense" && <InkCalendar month={month} daily={stats.daily} />}
                  <BarPanel title="구성원별" slices={stats.byMember} useOwnColor />
                  {kind === "expense" && <BarPanel title="지출수단별" slices={stats.byPaymentMethod} performance={performance} />}
                  {kind === "expense" && <CardBillsPanel />}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}

function foldSlices(slices: CategoryStat[], total: number): (CategoryStat & { color: string })[] {
  const head = slices.slice(0, MAX_SLICES - 1);
  const tail = slices.slice(MAX_SLICES - 1);
  const colored = head.map((s, i) => ({ ...s, color: token(SERIES[i]!) }));
  if (tail.length === 1) return [...colored, { ...tail[0]!, color: token(SERIES[MAX_SLICES - 1]!) }];
  if (tail.length > 1) {
    const amount = tail.reduce((s, t) => s + t.amount, 0);
    return [...colored, { id: "__other", label: `기타 ${tail.length}개`, amount, share: amount / total, color: token("--series-other"), children: tail }];
  }
  return colored;
}

function CategoryPanel({ stats }: { stats: PeriodStats }) {
  const [open, setOpen] = useState<string | null>(null);
  const slices = foldSlices(stats.byCategory, stats.total);
  const options: ChartOptions<"doughnut"> = {
    ...baseOptions(),
    cutout: "68%",
    plugins: {
      ...baseOptions().plugins,
      tooltip: { ...baseOptions().plugins.tooltip, callbacks: { label: (c: TooltipItem<"doughnut">) => ` ${c.label} ${formatWon(c.parsed)}원` } },
    },
  };
  return (
    <section className="panel" aria-labelledby="stat-cat">
      <h2 id="stat-cat">분류별</h2>
      <div className="category-viz">
        <div className="chart-box">
          <Doughnut
            data={{
              labels: slices.map((s) => s.label),
              datasets: [{ data: slices.map((s) => s.amount), backgroundColor: slices.map((s) => s.color), borderColor: token("--surface"), borderWidth: 2, hoverOffset: 4 }],
            }}
            options={options}
            aria-label="분류별 비중 도넛 차트"
          />
        </div>
        <ul className="rank-list">
          {slices.map((s) => (
            <li key={s.id}>
              <button type="button" className="rank-row" aria-expanded={open === s.id} onClick={() => setOpen(open === s.id ? null : s.id)}>
                <span className="dot" style={{ background: s.color }} aria-hidden="true" />
                <span className="rank-name">{s.label}</span>
                <span className="rank-share num">{Math.round(s.share * 100)}%</span>
                <span className="rank-amount num">{formatWon(s.amount)}</span>
                {open === s.id ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
              </button>
              {open === s.id && (
                <ul className="rank-children">
                  {s.children.map((c) => (
                    <li key={c.id} className="rank-row">
                      <span className="rank-name">{c.label}</span>
                      <span className="rank-share num">{Math.round(c.share * 100)}%</span>
                      <span className="rank-amount num">{formatWon(c.amount)}</span>
                      <span style={{ width: 16 }} />
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function TimelinePanel({ stats }: { stats: PeriodStats }) {
  const monthly = stats.daily.length > DAILY_LIMIT_DAYS;
  const points = useMemo(() => {
    if (!monthly) return stats.daily.map((d) => ({ label: formatShortDate(d.date), amount: d.amount }));
    const byMonth = new Map<string, number>();
    for (const d of stats.daily) byMonth.set(d.date.slice(0, 7), (byMonth.get(d.date.slice(0, 7)) ?? 0) + d.amount);
    return [...byMonth].map(([m, amount]) => ({ label: `${Number(m.slice(5))}월`, amount }));
  }, [stats.daily, monthly]);
  const base = baseOptions();
  const options: ChartOptions<"bar"> = {
    ...base,
    plugins: { ...base.plugins, tooltip: { ...base.plugins.tooltip, displayColors: false, callbacks: { label: (c: TooltipItem<"bar">) => `${formatWon(c.parsed.y ?? 0)}원` } } },
    scales: {
      x: { grid: { display: false }, border: { color: token("--line") }, ticks: { maxRotation: 0, autoSkipPadding: 12 } },
      y: { grid: { color: token("--line") }, border: { display: false }, ticks: { maxTicksLimit: 5, callback: (v) => formatWonShort(Number(v)) } },
    },
  };
  return (
    <section className="panel" aria-labelledby="stat-time">
      <h2 id="stat-time">{monthly ? "월별" : "일별"}</h2>
      <div className="chart-box">
        <Bar
          data={{ labels: points.map((p) => p.label), datasets: [{ data: points.map((p) => p.amount), backgroundColor: token("--accent"), borderRadius: 4, maxBarThickness: 22 }] }}
          options={options}
          aria-label={`${monthly ? "월별" : "일별"} 금액 막대 차트`}
        />
      </div>
    </section>
  );
}

function BarPanel({ title, slices, useOwnColor, performance }: { title: string; slices: StatSlice[]; useOwnColor?: boolean; performance?: Map<string, number> }) {
  const base = baseOptions();
  const options: ChartOptions<"bar"> = {
    ...base,
    indexAxis: "y",
    plugins: {
      ...base.plugins,
      tooltip: { ...base.plugins.tooltip, displayColors: false, callbacks: { label: (c: TooltipItem<"bar">) => `${formatWon(c.parsed.x ?? 0)}원 (${Math.round((slices[c.dataIndex]?.share ?? 0) * 100)}%)` } },
    },
    scales: {
      x: { grid: { color: token("--line") }, border: { display: false }, ticks: { maxTicksLimit: 4, callback: (v) => formatWonShort(Number(v)) } },
      y: { grid: { display: false }, border: { color: token("--line") }, ticks: { color: token("--ink-2") } },
    },
  };
  const height = Math.max(120, slices.length * 44 + 30);
  return (
    <section className="panel" aria-labelledby={`stat-${title}`}>
      <h2 id={`stat-${title}`}>{title}</h2>
      <div className="chart-box" style={{ height }}>
        <Bar
          data={{
            labels: slices.map((s) => s.label),
            datasets: [{ data: slices.map((s) => s.amount), backgroundColor: slices.map((s) => (useOwnColor && s.color) || token("--series-2")), borderRadius: 4, barThickness: 20 }],
          }}
          options={options}
          aria-label={`${title} 금액 막대 차트`}
        />
      </div>
      <table className={performance ? "stat-amounts" : "sr-only"}>
        <caption>{title}</caption>
        {performance && (
          <thead>
            <tr><th scope="col">지출수단</th><th scope="col">집계금액</th><th scope="col">실적 인정금액</th></tr>
          </thead>
        )}
        <tbody>
          {slices.map((s) => (
            <tr key={s.id}>
              <th scope="row">{s.label}</th>
              <td>{formatWon(s.amount)}원</td>
              {performance && <td>{performance.has(s.id) ? `${formatWon(performance.get(s.id)!)}원` : "해당 없음"}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** 조회 기간과 무관하게 오늘 기준 다음 결제 예정 금액을 보여준다. */
function CardBillsPanel() {
  const { data } = useHousehold();
  const { bills, isPending } = useCardBills();
  const rows = (data?.paymentMethods ?? [])
    .filter((m) => !m.archived && bills.has(m.id))
    .map((m) => ({ method: m, bill: bills.get(m.id)! }))
    .sort((a, b) => a.bill.paymentDate.localeCompare(b.bill.paymentDate));
  if (!isPending && rows.length === 0) return null;
  return (
    <section className="panel" aria-labelledby="stat-bills">
      <h2 id="stat-bills">카드 결제 예정</h2>
      {isPending ? (
        <span className="skeleton" style={{ display: "block", height: 104 }} />
      ) : (
        <ul className="bills-list">
          {rows.map(({ method, bill }) => (
            <li key={method.id}>
              <span className="md-item-main">
                <strong>{method.name}</strong>
                <span className="md-item-sub">
                  {formatShortDate(bill.usage.start)} ~ {formatShortDate(bill.usage.end)} 사용분{bill.inProgress ? ", 집계 중" : ""}
                </span>
              </span>
              <span style={{ textAlign: "right" }}>
                <strong className="num">{formatWon(bill.amount)}원</strong>
                <br />
                <span className="hint">{formatShortDate(bill.paymentDate)} 결제</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function StatsSkeleton() {
  return (
    <div aria-busy="true" aria-label="불러오는 중">
      <span className="skeleton" style={{ display: "block", width: 220, height: 40, margin: "22px 0 18px" }} />
      <div className="stats-grid">
        {[0, 1].map((i) => (
          <div key={i} className="panel">
            <span className="skeleton" style={{ display: "block", height: 220 }} />
          </div>
        ))}
      </div>
    </div>
  );
}
