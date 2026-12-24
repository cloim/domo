import { describe, expect, it } from "vitest";
import { cardGorillaId, cardGorillaNotice } from "./card-gorilla.ts";

describe("카드고릴라", () => {
  it("웹과 모바일 주소, 공유 문구에서 카드 번호를 찾고 다른 주소는 넘긴다", () => {
    const urls = ["https://www.card-gorilla.com/card/detail/458", "https://m.card-gorilla.com/card/detail/458?from=share", "네이버페이 taptap\ncard-gorilla.com/card/detail/458 추천", "https://www.card-gorilla.com/contents/detail/3737", "https://example.com/card/detail/458"];
    expect(urls.map(cardGorillaId)).toEqual(["458", "458", "458", null, null]);
  });

  it("표의 줄과 칸을 남기고 기호를 풀어 안내문으로 만든다", () => {
    const info = `<p><strong>음식점&middot;카페 10%</strong></p><table><tbody><tr><td rowspan="2"><p>전월&nbsp;실적</p></td><td><p>30만원</p><p>이상</p></td></tr><tr><td>60만원 &#39;이상&#39;</td></tr></tbody></table>`;
    const notice = cardGorillaNotice({ name: "굿데이카드", corp: { name: "KB국민카드" }, key_benefit: [{ title: "푸드", comment: "10% 할인", info }, { title: "유의사항", info: null }] });
    expect(notice).toEqual({ name: "굿데이카드 (KB국민카드)", text: "[푸드: 10% 할인]\n음식점·카페 10%\n (2줄 공통) 전월 실적 | 30만원 이상 |\n 60만원 '이상' |\n\n[유의사항]\n".replace(/\n /g, "\n") });
    expect([cardGorillaNotice({ error: "Resource not found" }), cardGorillaNotice({ name: "빈 카드", key_benefit: [] })]).toEqual([null, null]);
  });
});
