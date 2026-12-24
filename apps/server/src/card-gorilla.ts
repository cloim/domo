import { cardGorillaNotice } from "@domo/core";
import { HttpError } from "./http.ts";

/**
 * 카드고릴라에서 카드 한 장의 혜택 안내문을 받는다.
 * 사용자가 넣은 주소를 열지 않고 숫자인 카드 번호만 정해진 주소에 붙이므로 다른 서버로 요청이 가지 않는다.
 */
export async function fetchCardGorilla(id: string) {
  const res = await fetch(`https://api.card-gorilla.com:8080/v1/cards/${id}`, { redirect: "error", signal: AbortSignal.timeout(10_000) }).catch(() => null);
  if (res?.status === 404) throw new HttpError(404, "카드고릴라에서 카드를 찾지 못했습니다. 주소를 확인해 주세요.");
  const notice = res?.ok ? cardGorillaNotice(await res.json().catch(() => null)) : null;
  if (!notice) throw new HttpError(502, "카드고릴라에서 혜택을 읽지 못했습니다. 잠시 뒤 다시 시도하거나 혜택 안내문을 붙여 넣어 주세요.");
  return notice;
}
