import { NOTIFY_EXCLUDE_REASONS, type NotifyExcludeReason } from "@domo/core";

/** 대기 알림을 기록하지 않고 넘기는 까닭. 누르면 바로 제외한다. 짐작되는 까닭을 맨 앞에 둔다. */
export function ExcludeReasons({ likely, disabled, onPick }: { likely: NotifyExcludeReason | null; disabled: boolean; onPick: (reason: NotifyExcludeReason) => void }) {
  const reasons = (Object.keys(NOTIFY_EXCLUDE_REASONS) as NotifyExcludeReason[]).sort((a, b) => +(b === likely) - +(a === likely));
  return (
    <div className="exclude-reasons" role="group" aria-label="제외하는 까닭">
      <span className="hint">제외하는 까닭을 골라 주세요</span>
      <div className="chip-row">
        {reasons.map((r) => (
          <button key={r} type="button" className={`chip ${r === likely ? "is-likely" : ""}`} disabled={disabled} onClick={() => onPick(r)}>
            {NOTIFY_EXCLUDE_REASONS[r]}
          </button>
        ))}
      </div>
    </div>
  );
}
