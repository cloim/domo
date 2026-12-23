import { useEffect, useRef } from "react";

/** 열려 있는 시트와 모달. 안드로이드 뒤로 가기는 화면을 옮기기 전에 맨 위부터 닫는다. */
const stack: (() => void)[] = [];

export function useBackClose(open: boolean, onClose: () => void) {
  const latest = useRef(onClose);
  useEffect(() => { latest.current = onClose; });
  useEffect(() => {
    if (!open) return;
    const close = () => latest.current();
    stack.push(close);
    return () => { stack.splice(stack.indexOf(close), 1); };
  }, [open]);
}

/** 닫을 것이 있었으면 true */
export function closeTopOverlay(): boolean {
  const top = stack.at(-1);
  top?.();
  return !!top;
}
