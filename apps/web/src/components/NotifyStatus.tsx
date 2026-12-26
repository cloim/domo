import { App as CapApp } from "@capacitor/app";
import type { NotifyExcludeReason } from "@domo/core";
import { useQueryClient } from "@tanstack/react-query";
import { BellRing } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { notifySupported } from "../lib/notify.ts";
import { excludeRegistration, groupPendingRegistrations, likelyExcludeReason, pendingKey, usePendingRegistrations, type PendingRegistration } from "../lib/notifyPending.ts";
import { formatWon } from "../lib/format.ts";
import { useDialog } from "./Dialogs.tsx";
import { ExcludeReasons } from "./ExcludeReasons.tsx";
import { Modal } from "./Modal/index.js";

/** 대기 알림을 어떻게 알아봤고 무엇을 조심해야 하는지 */
export function PendingBadges({ item }: { item: PendingRegistration }) {
  const duplicate = !!item.duplicateGroupId;
  if (item.detectionSource !== "heuristic" && !item.isCancel && !duplicate) return null;
  return (
    <span className="badge-row">
      {item.isCancel && <span className="badge badge-danger">{item.txType === "partial_cancel" ? "부분취소 알림" : "취소 알림"}</span>}
      {duplicate && <span className="badge badge-accent">{item.duplicateRegistered ? "이미 기록한 결제일 수 있음" : "중복 의심"}</span>}
      {item.detectionSource === "heuristic" && <span className="badge" title="템플릿 없이 알림 내용에서 자동으로 알아봤어요">자동 인식</span>}
    </span>
  );
}

/** 상단바 등록 대기함. 점 배지만으로 미처리 알림의 존재를 알린다. */
export function NotifyStatus() {
  const pending = usePendingRegistrations();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const dialog = useDialog();
  const [open, setOpen] = useState(false);
  /** 제외하는 까닭을 고르는 중인 대기 건 */
  const [excludingId, setExcludingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const items = pending.data ?? [];
  useEffect(() => {
    if (!notifySupported) return;
    const handle = CapApp.addListener("resume", () => void qc.invalidateQueries({ queryKey: pendingKey }));
    return () => void handle.then((h) => h.remove());
  }, [qc]);
  const label = items.length ? "등록 대기 알림 있음" : "등록 대기 알림";

  const close = () => {
    setOpen(false);
    setExcludingId(null);
  };
  const register = (item: PendingRegistration) => {
    close();
    navigate("/records", { state: { prefill: { ...item.prefill, pendingId: item.id }, pending: item } });
  };
  /** 전체 취소는 금액이 원래 기록과 같다. 부분취소는 금액이 달라 거래처로 찾는다. */
  const findOriginal = (item: PendingRegistration) => {
    const { amount, counterparty } = item.prefill;
    const query = item.txType === "partial_cancel" ? new URLSearchParams(counterparty ? { q: counterparty } : {}) : new URLSearchParams({ min: String(amount), max: String(amount) });
    close();
    navigate(`/search?${query}`);
  };
  const exclude = async (item: PendingRegistration, reason: NotifyExcludeReason) => {
    setBusy(true);
    try {
      await excludeRegistration(qc, item, reason);
      setExcludingId(null);
    } catch (err) {
      await dialog.alert("제외하지 못했습니다", (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const row = (item: PendingRegistration) => {
    const name = item.prefill.counterparty || "거래처 확인 필요";
    const type = item.isCancel ? "취소" : item.prefill.kind === "income" ? "수입" : "지출";
    const body = <>
      <PendingBadges item={item} />
      <strong>{name}<span className="num">{type} {formatWon(item.prefill.amount)}원</span></strong>
      <span className="hint">{item.prefill.occurredAt.replace("T", " ")}{item.deviceName ? ` | ${item.deviceName}` : ""}</span>
      {item.prefill.memo && <span>{item.prefill.memo}</span>}
      {item.isCancel && <span className="hint">지출로 기록하지 않아요. 원래 기록을 고치거나 지운 뒤 제외해 주세요.</span>}
    </>;
    return (
      <div key={item.id} className="pending-item">
        {item.isCancel ? <div className="pending-notification is-static">{body}</div> : <button type="button" className="pending-notification" onClick={() => register(item)}>{body}</button>}
        <div className="pending-actions">
          {item.isCancel && <button type="button" className="btn btn-ghost btn-sm" onClick={() => findOriginal(item)}>원래 기록 찾기</button>}
          <button type="button" className="btn btn-ghost btn-sm" aria-expanded={excludingId === item.id} aria-label={`${name} ${formatWon(item.prefill.amount)}원 제외`} onClick={() => setExcludingId(excludingId === item.id ? null : item.id)}>제외</button>
        </div>
        {excludingId === item.id && <ExcludeReasons likely={likelyExcludeReason(item)} disabled={busy} onPick={(reason) => void exclude(item, reason)} />}
      </div>
    );
  };

  return <>
    <button type="button" className="icon-btn notify-status" aria-label={label} title={label} onClick={() => setOpen(true)}>
      <BellRing size={20} aria-hidden="true" />
      {items.length > 0 && <span className="status-dot" style={{ background: "var(--income)" }} aria-hidden="true" />}
    </button>
    <Modal isOpen={open} onClose={close} title="등록 대기" size="sm">
      {pending.isPending ? <span className="skeleton" style={{ display: "block", height: 96 }} aria-label="대기 알림 불러오는 중" /> : pending.isError ?
        <div className="readonly-note" role="alert"><p>대기 알림을 불러오지 못했어요.</p><button type="button" className="btn btn-ghost" onClick={() => void pending.refetch()}>다시 시도</button></div> :
        items.length === 0 ? <div className="md-empty">모든 알림을 처리했어요.</div> :
        <ul className="pending-notifications">{groupPendingRegistrations(items).map((group) => group.length > 1 ? (
          <li key={group[0]!.id} className="pending-group">
            <p>같은 {group[0]!.isCancel ? "취소로" : "거래로"} 보이는 알림 {group.length}건이에요. 하나만 처리하고 나머지는 제외해 주세요.</p>
            {group.map(row)}
          </li>
        ) : <li key={group[0]!.id}>{row(group[0]!)}</li>)}</ul>}
    </Modal>
  </>;
}
