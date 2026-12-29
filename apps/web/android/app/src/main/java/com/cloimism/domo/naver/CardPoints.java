package com.cloimism.domo.naver;

import java.time.LocalDate;
import java.time.YearMonth;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** 네이버 카드 적립 탭의 표시 텍스트를 읽는다. 매입일은 승인일과 다를 수 있다. */
@android.annotation.TargetApi(26)
final class CardPoints {
    private static final Pattern HEADER = Pattern.compile("(20\\d{2})[.년] *(\\d{1,2})(?:월|\\b).*?네이버 *현대카드 *적립 *(?:예정|완료)? *([\\d,]+) *원");
    private static final Pattern START = Pattern.compile("카드 *적립 *(?:예정 |완료 )?내역|카드사 *매입 *기준");
    private static final Pattern DATE = Pattern.compile("(20\\d{2})\\. *(\\d{1,2})\\. *(\\d{1,2})\\.?");
    private static final Pattern POINTS = Pattern.compile("([+−-]) *([\\d,]+) *원");
    static final class Item {
        final LocalDate date;
        final String store;
        final int points;
        Item(LocalDate date, String store, int points) {
            this.date = date;
            this.store = store;
            this.points = points;
        }
    }

    final YearMonth month;
    final int expected;
    final List<Item> items = new ArrayList<>();
    long sum;
    boolean complete;

    private CardPoints(YearMonth month, int expected) {
        this.month = month;
        this.expected = expected;
    }

    static CardPoints parse(String raw) {
        String text = raw.replaceAll("[\\s\\p{Z}\\u200B]+", " ").trim();
        Matcher header = HEADER.matcher(text);
        if (!header.find()) return null;
        YearMonth month = YearMonth.of(Integer.parseInt(header.group(1)), Integer.parseInt(header.group(2)));
        CardPoints report = new CardPoints(month, number(header.group(3)));
        Matcher start = START.matcher(text);
        if (!start.find(header.end())) return null;
        Matcher dates = DATE.matcher(text);
        if (!dates.find(start.end())) return null;
        boolean valid = true;
        do {
            LocalDate date = LocalDate.of(Integer.parseInt(dates.group(1)), Integer.parseInt(dates.group(2)), Integer.parseInt(dates.group(3)));
            int pos = dates.end();
            boolean next = dates.find();
            String row = text.substring(pos, next ? dates.start() : text.length()).trim();
            Matcher value = POINTS.matcher(row);
            if (!YearMonth.from(date).equals(month) || !value.find() || value.start() == 0) {
                valid = false;
            } else {
                String store = row.substring(0, value.start()).trim();
                int points = number(value.group(2)) * ("+".equals(value.group(1)) ? 1 : -1);
                if (store.isEmpty() || store.length() > 100 || value.find()) valid = false;
                else {
                    report.items.add(new Item(date, store, points));
                    report.sum += points;
                }
            }
            if (!next) break;
        } while (true);
        report.complete = valid && !report.items.isEmpty() && report.expected == report.sum;
        return report;
    }

    private static int number(String text) {
        if (!text.matches("\\d+|\\d{1,3}(,\\d{3})+")) throw new NumberFormatException();
        return Integer.parseInt(text.replace(",", ""));
    }
}
