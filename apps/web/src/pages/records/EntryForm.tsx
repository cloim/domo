import {
  allowsInstallment,
  generateId,
  MAX_INSTALLMENT_MONTHS,
  nowLocalDateTime,
  splitInstallment,
  transactionInputSchema,
  type MissedBenefit,
  type Transaction,
  type TransactionInput,
  type TransactionKind,
} from "@domo/core";
import { Loader2, Lock, Repeat, Trash2 } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { useDialog } from "../../components/Dialogs.tsx";
import SelectControl from "../../components/SelectControl/index.ts";
import { Sheet } from "../../components/Sheet.tsx";
import { formatWon } from "../../lib/format.ts";
import { useNumericInputMode } from "../../lib/useMedia.ts";
import { api } from "../../lib/api.ts";
import { anyBenefits } from "../../lib/benefits.ts";
import { useDeleteTransaction, useSaveTransaction, type HouseholdData } from "../../lib/queries.ts";
import { CardTip, MissedTip } from "./CardTip.tsx";

/** 추천은 자주 쓴 순서다. 더 찾으려면 이름을 입력하므로 앞쪽만 그린다. */
const MAX_SUGGESTIONS = 30;
const LAST_METHOD_KEY = "domo.lastPaymentMethod";
const KIND_LABEL = { expense: "지출", income: "수입" } as const;

export type EntryPrefill = Omit<Pick<Transaction, "kind" | "amount" | "counterparty" | "memo" | "occurredAt" | "paymentMethodId">, "counterparty"> & { counterparty: string | null; categoryId: string | null; pendingId?: string };

export interface Suggestion {
  counterparty: string;
  kind?: TransactionKind;
  amount?: number;
  categoryId: string;
  paymentMethodId: string | null;
}

export interface EntryFormProps {
  data: HouseholdData;
  kind: TransactionKind;
  transaction: Transaction | null;
  /** 알림 등록처럼 밖에서 채워 넘기는 새 기록 값 */
  prefill?: EntryPrefill | null;
  canEdit: boolean;
  suggestions: Suggestion[];
  onDone: (saved: Transaction | null) => void | Promise<void>;
  onExclude?: () => Promise<void>;
  /** 저장된 기록이 놓친 카드 혜택 */
  missed?: MissedBenefit;
  /** 저장하지 않은 입력이 있는지 알린다. */
  onDirtyChange?: (dirty: boolean) => void;
}

function readLastMethod() {
  try {
    return localStorage.getItem(LAST_METHOD_KEY);
  } catch {
    return null;
  }
}

export function EntryForm({ data, kind: initialKind, transaction, prefill = null, canEdit, suggestions, onDone, onExclude, missed, onDirtyChange }: EntryFormProps) {
  const dialog = useDialog();
  const save = useSaveTransaction();
  const remove = useDeleteTransaction();
  const listId = useId();
  const counterpartyRef = useRef<HTMLInputElement>(null);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [suggestionIndex, setSuggestionIndex] = useState(-1);
  const numericMode = useNumericInputMode();

  const activeMethods = data.paymentMethods.filter((m) => !m.archived || m.id === transaction?.paymentMethodId);
  const defaultMethod = () => activeMethods.find((m) => m.id === readLastMethod())?.id ?? activeMethods[0]?.id ?? null;
  const parentOf = (categoryId: string | null) => data.categories.find((c) => c.id === categoryId)?.parentId ?? null;

  /** 수정할 기록, 알림에서 넘어온 값, 새 기록 기본값 순으로 폼을 채운다. */
  const initial = () => {
    const src = transaction ?? prefill;
    const k = src?.kind ?? initialKind;
    return {
      kind: k,
      amount: src ? String(src.amount) : "",
      paymentMethodId: transaction ? transaction.paymentMethodId : k === "income" ? null : (prefill?.paymentMethodId ?? defaultMethod()),
      installmentMonths: transaction?.installmentMonths ?? 1,
      counterparty: src?.counterparty ?? "",
      memo: src?.memo ?? "",
      categoryId: src?.categoryId ?? null,
      occurredAt: src?.occurredAt ?? nowLocalDateTime(),
    };
  };
  const first = initial();
  const [kind, setKind] = useState<TransactionKind>(first.kind);
  const [amount, setAmount] = useState(first.amount);
  const [paymentMethodId, setPaymentMethodId] = useState<string | null>(first.paymentMethodId);
  const [installmentMonths, setInstallmentMonths] = useState(first.installmentMonths);
  const [counterparty, setCounterparty] = useState(first.counterparty);
  const [memo, setMemo] = useState(first.memo);
  const [parentId, setParentId] = useState<string | null>(parentOf(first.categoryId));
  const [categoryId, setCategoryId] = useState<string | null>(first.categoryId);
  /** 새 기록에서 사용자가 분류를 직접 고르기 전까지는 입력값에 맞춰 분류를 계속 추천한다. */
  const [autoCategory, setAutoCategory] = useState(!transaction && !first.categoryId);
  const methodTouched = useRef(false);
  const [occurredAt, setOccurredAt] = useState(first.occurredAt);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [excluding, setExcluding] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const isSaving = submitting || save.isPending;
  /** 새 기록의 번호. 저장이 확인될 때까지 유지해 다시 눌러도 하나만 저장한다. */
  const clientId = useRef(generateId());
  const baseline = useRef(first);

  function fill() {
    const v = initial();
    baseline.current = v;
    clientId.current = generateId();
    setKind(v.kind);
    setAmount(v.amount);
    setPaymentMethodId(v.paymentMethodId);
    setInstallmentMonths(v.installmentMonths);
    setCounterparty(v.counterparty);
    setMemo(v.memo);
    setParentId(parentOf(v.categoryId));
    setCategoryId(v.categoryId);
    setAutoCategory(!transaction && !v.categoryId);
    methodTouched.current = false;
    setOccurredAt(v.occurredAt);
    setErrors({});
  }

  // 다른 기록을 고르거나 새 기록, 알림 값으로 바뀌면 폼을 다시 채운다.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(fill, [transaction?.id, initialKind, prefill]);

  // 자동으로 채운 분류와 지출수단은 직접 입력한 내용으로 보지 않는다.
  const dirty = canEdit && (
    amount !== baseline.current.amount || counterparty !== baseline.current.counterparty || memo !== baseline.current.memo ||
    occurredAt !== baseline.current.occurredAt || installmentMonths !== baseline.current.installmentMonths ||
    (methodTouched.current && paymentMethodId !== baseline.current.paymentMethodId) || (!autoCategory && categoryId !== baseline.current.categoryId)
  );
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  // 금액, 거래처, 내용이 바뀌면 지난 기록과 키워드로 분류를 다시 추천한다. 알림에서 온 값은 지출수단도 채운다.
  const amountNumber = Number(amount) || 0;
  useEffect(() => {
    if (transaction || !autoCategory) return;
    const cp = counterparty.trim();
    const description = memo.trim();
    if (!cp && !description) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      const query = new URLSearchParams({ kind });
      if (cp) query.set("counterparty", cp.slice(0, 60));
      if (description) query.set("memo", description.slice(0, 200));
      if (amountNumber > 0) query.set("amount", String(amountNumber));
      api<{ categoryId: string | null; paymentMethodId: string | null }>(`/api/transactions/suggest?${query}`)
        .then((s) => {
          if (cancelled) return;
          if (s.categoryId && data.categories.some((c) => c.id === s.categoryId && !c.archived)) {
            setParentId(parentOf(s.categoryId));
            setCategoryId(s.categoryId);
          }
          if (kind === "expense" && prefill && !prefill.paymentMethodId && !methodTouched.current && s.paymentMethodId && activeMethods.some((m) => m.id === s.paymentMethodId && !m.archived)) {
            setPaymentMethodId(s.paymentMethodId);
          }
        })
        .catch(() => {}); // 추천은 없어도 직접 고르면 된다.
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [transaction?.id, autoCategory, kind, counterparty, memo, amountNumber]);

  const visible = (c: { archived: boolean; id: string }) => !c.archived || c.id === categoryId || c.id === parentId;
  const parents = data.categories.filter((c) => c.kind === kind && !c.parentId && visible(c));
  const children = data.categories.filter((c) => c.parentId === parentId && visible(c));
  const method = activeMethods.find((m) => m.id === paymentMethodId);
  // 신용카드만 할부를 받는다. 체크카드와 현금은 일시불로 고정한다.
  const isCard = kind === "expense" && allowsInstallment(method);
  const label = KIND_LABEL[kind];

  const split = useMemo(
    () => (isCard && installmentMonths > 1 && amountNumber > 0 ? splitInstallment(amountNumber, installmentMonths) : null),
    [isCard, installmentMonths, amountNumber],
  );
  const kindSuggestions = suggestions.filter((s) => s.kind ? s.kind === kind : (kind === "expense" ? s.paymentMethodId : !s.paymentMethodId));
  const matchingSuggestions = kindSuggestions.filter((s) => s.counterparty.toLocaleLowerCase().includes(counterparty.trim().toLocaleLowerCase())).slice(0, MAX_SUGGESTIONS);
  const showSuggestions = suggestionsOpen && matchingSuggestions.length > 0;

  useEffect(() => {
    if (showSuggestions && suggestionIndex >= 0) {
      document.getElementById(`${listId}-${suggestionIndex}`)?.scrollIntoView({ block: "nearest" });
    }
  }, [showSuggestions, suggestionIndex, listId]);

  function switchKind(next: TransactionKind) {
    setKind(next);
    setParentId(null);
    setCategoryId(null);
    setAutoCategory(!transaction);
    setPaymentMethodId(next === "expense" ? defaultMethod() : null);
    setInstallmentMonths(1);
  }

  function pickParent(id: string) {
    setAutoCategory(false);
    setParentId(id);
    const kids = data.categories.filter((c) => c.parentId === id && !c.archived);
    // 소분류가 하나뿐이면 바로 고른다.
    setCategoryId(kids.length === 1 ? kids[0]!.id : null);
  }

  function onCounterparty(value: string) {
    setCounterparty(value);
    const hit = kindSuggestions.find((s) => s.counterparty === value);
    if (hit && autoCategory && data.categories.some((c) => c.id === hit.categoryId && !c.archived)) {
      setParentId(parentOf(hit.categoryId));
      setCategoryId(hit.categoryId);
    }
  }

  function pickSuggestion(value: string) {
    onCounterparty(value);
    const hit = kindSuggestions.find((s) => s.counterparty === value);
    if (hit) {
      if (kind === "expense" && data.paymentMethods.some((m) => m.id === hit.paymentMethodId && !m.archived)) {
        methodTouched.current = true;
        setPaymentMethodId(hit.paymentMethodId);
      }
      if (!amount && hit.amount) setAmount(String(hit.amount));
    }
    counterpartyRef.current?.focus();
    setSuggestionsOpen(false);
    setSuggestionIndex(-1);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (isSaving) return;
    const input: TransactionInput = {
      kind,
      paymentMethodId: kind === "expense" ? paymentMethodId : null,
      counterparty,
      memo: memo.trim() || null,
      amount: amountNumber,
      installmentMonths: isCard ? installmentMonths : 1,
      categoryId: categoryId ?? "",
      occurredAt,
    };
    const parsed = transactionInputSchema.safeParse(input);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0]);
        next[key] ??= key === "categoryId" ? "소분류를 선택해 주세요." : key === "amount" ? "금액을 입력해 주세요." : issue.message;
      }
      setErrors(next);
      return;
    }
    setSubmitting(true);
    try {
      const saved = await save.mutateAsync({ id: transaction?.id, input: parsed.data, pendingId: prefill?.pendingId, clientId: clientId.current });
      if (parsed.data.paymentMethodId) {
        try { localStorage.setItem(LAST_METHOD_KEY, parsed.data.paymentMethodId); } catch { /* 저장소를 못 쓰면 다음 기본값만 달라진다. */ }
      }
      // 넓은 화면의 입력 칸은 계속 열려 있으므로 다음 기록을 받을 수 있게 비운다.
      if (!transaction && !prefill) fill();
      await onDone(saved);
    } catch (err) {
      await dialog.alert("저장하지 못했습니다", (err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  async function onDelete() {
    if (!transaction || isSaving) return;
    const ok = await dialog.confirm({
      title: "기록 삭제",
      message: transaction.installmentMonths > 1 ? `${transaction.installmentMonths}개월 할부 전체 회차가 함께 삭제됩니다.` : `${transaction.counterparty} 기록을 삭제할까요?`,
      confirmLabel: "삭제",
      danger: true,
    });
    if (!ok) return;
    try {
      await remove.mutateAsync(transaction.id);
      await onDone(null);
    } catch (err) {
      await dialog.alert("삭제하지 못했습니다", (err as Error).message);
    }
  }

  const author = transaction && data.members.find((m) => m.id === transaction.memberId);

  return (
    <form className="entry-form" onSubmit={submit} noValidate>
      <div className="entry-form-body">
        {/* fieldset은 flex 스크롤 컨테이너로 쓰면 높이 제한이 풀려 비활성화 용도로만 쓴다. */}
        <fieldset disabled={!canEdit || isSaving} className="entry-form-fields">
          {!canEdit && (
            <div className="readonly-note">
              <Lock size={15} aria-hidden="true" /> {author?.displayName ?? "다른 구성원"}님이 작성한 기록이라 볼 수만 있어요.
            </div>
          )}
          {transaction?.recurringId && canEdit && (
            <div className="readonly-note">
              <Repeat size={15} aria-hidden="true" /> 고정지출에서 자동으로 만든 기록이에요. 여기서 고치면 이 기록만 바뀝니다.
            </div>
          )}
          {!transaction && (
            <div className="segmented" role="group" aria-label="기록 종류" style={{ alignSelf: "flex-start" }}>
              {(["expense", "income"] as const).map((k) => (
                <button key={k} type="button" aria-pressed={kind === k} onClick={() => switchKind(k)}>
                  {KIND_LABEL[k]}
                </button>
              ))}
            </div>
          )}

          <div className="field">
            <label className="field-label" htmlFor="amount">
              금액
            </label>
            <div className="amount-field">
              <input
                id="amount"
                className="amount-input num"
                inputMode={numericMode}
                autoComplete="off"
                placeholder="0"
                aria-invalid={!!errors.amount}
                value={amountNumber ? formatWon(amountNumber) : ""}
                onChange={(e) => setAmount(e.target.value.replace(/[^\d]/g, "").slice(0, 11))}
              />
              <span className="amount-unit">원</span>
            </div>
            {split && (
              <span className="amount-split num">
                월 {formatWon(split[1]!)}원 × {installmentMonths}회{split[0] !== split[1] ? ` (첫 회 ${formatWon(split[0]!)}원)` : ""}
              </span>
            )}
            {errors.amount && <span className="field-error">{errors.amount}</span>}
          </div>

          {kind === "expense" && (
            <div className="form-row">
              <div className="field">
                <label className="field-label" htmlFor="paymentMethod">
                  지출수단
                </label>
                <SelectControl
                  id="paymentMethod"
                  className={paymentMethodId ? "" : "is-placeholder"}
                  value={paymentMethodId ?? ""}
                  aria-invalid={!!errors.paymentMethodId}
                  onChange={(e) => {
                    methodTouched.current = true;
                    setPaymentMethodId(e.target.value);
                    if (!allowsInstallment(activeMethods.find((m) => m.id === e.target.value))) setInstallmentMonths(1);
                  }}
                >
                  <option value="" disabled>
                    선택
                  </option>
                  {activeMethods.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </SelectControl>
                {errors.paymentMethodId && <span className="field-error">{errors.paymentMethodId}</span>}
              </div>
              {/* 할부가 안 되는 수단이어도 자리를 지켜 수단을 바꿀 때 폼이 흔들리지 않게 한다. */}
              <div className="field">
                <label className="field-label" htmlFor="installment">
                  할부
                </label>
                <SelectControl id="installment" value={isCard ? installmentMonths : 1} disabled={!isCard} onChange={(e) => setInstallmentMonths(Number(e.target.value))}>
                  <option value={1}>일시불</option>
                  {Array.from({ length: MAX_INSTALLMENT_MONTHS - 1 }, (_, i) => i + 2).map((n) => (
                    <option key={n} value={n}>
                      {n}개월
                    </option>
                  ))}
                </SelectControl>
              </div>
            </div>
          )}

          <div className="field">
            <label className="field-label" htmlFor="counterparty">
              {label}처
            </label>
            <div className="counterparty-control" onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setSuggestionsOpen(false);
            }}>
              <input
                id="counterparty"
                ref={counterpartyRef}
                className="input"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={showSuggestions}
                aria-controls={showSuggestions ? listId : undefined}
                aria-activedescendant={showSuggestions && suggestionIndex >= 0 ? `${listId}-${suggestionIndex}` : undefined}
                autoComplete="off"
                maxLength={60}
                placeholder={kind === "expense" ? "예: 동네마트" : "예: 회사"}
                aria-invalid={!!errors.counterparty}
                value={counterparty}
                onFocus={() => { setSuggestionsOpen(true); setSuggestionIndex(-1); }}
                onChange={(e) => { onCounterparty(e.target.value); setSuggestionsOpen(true); setSuggestionIndex(-1); }}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && suggestionsOpen) {
                    e.preventDefault();
                    e.stopPropagation();
                    setSuggestionsOpen(false);
                  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    setSuggestionsOpen(true);
                    setSuggestionIndex((i) => Math.max(0, Math.min(matchingSuggestions.length - 1, i + (e.key === "ArrowDown" ? 1 : -1))));
                  } else if (e.key === "Enter" && showSuggestions && matchingSuggestions[suggestionIndex]) {
                    e.preventDefault();
                    pickSuggestion(matchingSuggestions[suggestionIndex]!.counterparty);
                  }
                }}
              />
              {showSuggestions && (
                <ul id={listId} role="listbox" aria-label={`${label}처 추천`} className="counterparty-suggestions">
                  {matchingSuggestions.map((s, i) => (
                    <li key={s.counterparty} id={`${listId}-${i}`} role="option" aria-selected={i === suggestionIndex}>
                      <button type="button" tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => pickSuggestion(s.counterparty)}>
                        {s.counterparty}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {errors.counterparty && <span className="field-error">{errors.counterparty}</span>}
          </div>

          <div className="field">
            <label className="field-label" htmlFor="memo">
              <span>
                {label}내용 <span className="field-optional">(선택)</span>
              </span>
            </label>
            <input id="memo" className="input" maxLength={200} value={memo} onChange={(e) => setMemo(e.target.value)} />
          </div>

          <div className="field">
            <span className="field-label">
              <span>
                분류 {autoCategory && categoryId && !transaction && <span className="field-optional">(자동 지정)</span>}
              </span>
            </span>
            <div className="form-row">
              <SelectControl aria-label="대분류" className={parentId ? "" : "is-placeholder"} value={parentId ?? ""} aria-invalid={!!errors.categoryId && !parentId} onChange={(e) => pickParent(e.target.value)}>
                <option value="" disabled>
                  대분류
                </option>
                {parents.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </SelectControl>
              <SelectControl aria-label="소분류" className={categoryId ? "" : "is-placeholder"} value={categoryId ?? ""} aria-invalid={!!errors.categoryId && !!parentId} disabled={!parentId} onChange={(e) => { setAutoCategory(false); setCategoryId(e.target.value); }}>
                <option value="" disabled>
                  소분류
                </option>
                {children.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </SelectControl>
            </div>
            {errors.categoryId && <span className="field-error">{errors.categoryId}</span>}
          </div>

          <div className="field">
            <label className="field-label" htmlFor="occurredAt">
              일시
            </label>
            <input id="occurredAt" className="input" type="datetime-local" value={occurredAt} onChange={(e) => setOccurredAt(e.target.value.slice(0, 16))} />
            {errors.occurredAt && <span className="field-error">{errors.occurredAt}</span>}
          </div>
        </fieldset>
      </div>

      {transaction && missed && <MissedTip missed={missed} />}
      {!transaction && kind === "expense" && amountNumber > 0 && (categoryId || counterparty.trim()) && anyBenefits(data) && (
        <CardTip
          payment={{ amount: amountNumber, counterparty, memo, categoryId: categoryId ?? "", occurredAt }}
          method={method}
          paid={!!prefill}
          onPick={(id) => {
            methodTouched.current = true;
            setPaymentMethodId(id);
            if (!allowsInstallment(activeMethods.find((m) => m.id === id))) setInstallmentMonths(1);
          }}
        />
      )}

      {canEdit && (
        <div className="entry-form-foot">
          {onExclude && !transaction && (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={excluding || isSaving}
              onClick={async () => {
                setExcluding(true);
                try {
                  await onExclude();
                } catch (err) {
                  await dialog.alert("제외하지 못했습니다", (err as Error).message);
                } finally {
                  setExcluding(false);
                }
              }}
            >
              {excluding ? "제외 중" : "제외하기"}
            </button>
          )}
          {transaction && (
            <button
              type="button"
              className="btn btn-danger-soft"
              onClick={onDelete}
              disabled={remove.isPending || isSaving}
            >
              <Trash2 size={17} aria-hidden="true" /> 삭제
            </button>
          )}
          <button
            type="submit"
            className="btn btn-primary"
            disabled={isSaving || excluding}
            aria-busy={isSaving}
          >
            {isSaving && <Loader2 size={16} className="spin" aria-hidden="true" />}
            {isSaving ? "저장 중…" : transaction ? "수정 저장" : `${label} 기록`}
          </button>
        </div>
      )}
    </form>
  );
}

/** 입출기록과 검색에서 같은 거래 상세/편집 폼을 시트로 연다. */
export function EntrySheet({ open, title, onClose, ...formProps }: Omit<EntryFormProps, "onDirtyChange"> & { open: boolean; title: string; onClose: () => void }) {
  const dialog = useDialog();
  const dirty = useRef(false);
  const onDirtyChange = useCallback((value: boolean) => { dirty.current = value; }, []);
  const asking = useRef(false);

  /** 바깥을 잘못 누르거나 뒤로 가도 입력하던 내용이 바로 사라지지 않게 한다. */
  const close = useCallback(async () => {
    if (asking.current) return;
    if (dirty.current) {
      asking.current = true;
      const discard = await dialog.confirm({ title: "작성 중인 내용이 있어요", message: "닫으면 저장하지 않은 내용이 사라집니다.", confirmLabel: "저장하지 않고 닫기", cancelLabel: "계속 작성", danger: true });
      asking.current = false;
      if (!discard) return;
    }
    dirty.current = false;
    onClose();
  }, [dialog, onClose]);

  return <Sheet open={open} title={title} onClose={() => void close()}><EntryForm {...formProps} onDirtyChange={onDirtyChange} /></Sheet>;
}
