package com.cloimism.domo.naver;

import org.junit.Test;
import static org.junit.Assert.*;

public class CardPointsTest {
    private static final String HEADER = "멤버십 카드 적립\n2026.12 (12.01.~12.31.) 네이버 현대카드\u00a0 적립\n예정 1,266 원 카드적립 예정 내역 카드사 매입기준 ";
    private static final String ROW = "2026.12.28. 똑같은 매장 + 33 원\n";
    @Test public void countsDuplicatePaymentsAndRefunds() {
        CardPoints report = CardPoints.parse(HEADER + ROW + ROW + "2026.12.21. 네이버파이낸셜주식회사\n+1,300원\n2026.12.20. 상점 −100원");
        assertTrue(report.complete);
        assertEquals(4, report.items.size());
        assertEquals(1266, report.sum);
        assertEquals("네이버파이낸셜주식회사", report.items.get(2).store);
    }
    @Test public void refusesIncompleteOrAmbiguousTotals() {
        assertFalse(CardPoints.parse(HEADER + ROW).complete);
        assertFalse(CardPoints.parse(HEADER + "2026.12.28. 누락 2026.12.27. 매장 +1,266원").complete);
        assertFalse(CardPoints.parse(HEADER + "2026.11.28. 다른달 +1,266원").complete);
        assertNull(CardPoints.parse("멤버십 기본 적립 2026.12. 구매적립 합계 1,266원 " + ROW));
        assertNull(CardPoints.parse("로그인"));
    }
}
