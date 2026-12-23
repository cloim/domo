// 가계부의 날짜는 가족이 사는 지역의 벽시계 시각(YYYY-MM-DD, YYYY-MM-DDTHH:mm)을 그대로 쓴다.

export type YearMonth = `${number}-${number}`;

export interface DateRange {
  /** 포함 시작일 YYYY-MM-DD */
  start: string;
  /** 포함 종료일 YYYY-MM-DD */
  end: string;
}

const pad = (n: number) => String(n).padStart(2, "0");

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function toDateString(year: number, month: number, day: number): string {
  return `${year}-${pad(month)}-${pad(day)}`;
}

export function parseDate(date: string): { year: number; month: number; day: number } {
  const [y, m, d] = date.slice(0, 10).split("-").map(Number);
  if (!y || !m || !d) throw new Error(`날짜 형식 오류: ${date}`);
  return { year: y, month: m, day: d };
}

/** 형식뿐 아니라 실제로 있는 날짜인지 확인한다(2026-02-31, 2026-13-01 등은 거절). */
export function isRealDate(date: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return false;
  const [year, month, day] = m.slice(1).map(Number) as [number, number, number];
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

export function isRealDateTime(value: string): boolean {
  return /^.{10}T([01]\d|2[0-3]):[0-5]\d$/.test(value) && isRealDate(value.slice(0, 10));
}

/** 주소와 입력값의 YYYY-MM. 달력에 없는 달이면 null */
export function parseYearMonth(value: string | null | undefined): YearMonth | null {
  return /^20\d{2}-(0[1-9]|1[0-2])$/.test(value ?? "") ? (value as YearMonth) : null;
}

/** 월 단위로 더하고, 대상 월에 같은 날이 없으면 말일로 맞춘다(1/31 + 1개월 = 2/28). */
export function addMonths(date: string, months: number): string {
  const { year, month, day } = parseDate(date);
  const index = year * 12 + (month - 1) + months;
  const y = Math.floor(index / 12);
  const m = (index % 12) + 1;
  const datePart = toDateString(y, m, Math.min(day, daysInMonth(y, m)));
  return date.length > 10 ? datePart + date.slice(10) : datePart;
}

export function monthOf(date: string): YearMonth {
  return date.slice(0, 7) as YearMonth;
}

export function shiftMonth(ym: YearMonth, months: number): YearMonth {
  return monthOf(addMonths(`${ym}-01`, months));
}

export function monthRange(ym: YearMonth): DateRange {
  const { year, month } = parseDate(`${ym}-01`);
  return { start: `${ym}-01`, end: toDateString(year, month, daysInMonth(year, month)) };
}

export function isWithin(date: string, range: DateRange): boolean {
  const d = date.slice(0, 10);
  return d >= range.start && d <= range.end;
}

/** 범위의 모든 날짜를 오름차순으로 돌려준다. */
export function eachDay(range: DateRange): string[] {
  const days: string[] = [];
  const cursor = new Date(`${range.start}T00:00:00Z`);
  const last = new Date(`${range.end}T00:00:00Z`);
  while (cursor <= last) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

export function currentYearMonth(now = new Date()): YearMonth {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}` as YearMonth;
}

export function nowLocalDateTime(now = new Date()): string {
  return `${toDateString(now.getFullYear(), now.getMonth() + 1, now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
}
