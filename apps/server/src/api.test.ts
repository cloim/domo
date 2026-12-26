import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.ts";
import type { Config } from "./config.ts";
import { createDb, runMigrations } from "./db/client.ts";
import { generateRecurring } from "./routes/recurring.ts";
import { nowLocalDateTime } from "@domo/core";
import modelFixture from "../../../packages/core/fixtures/category-model.json" with { type: "json" };

const { db, close } = createDb(process.env.TEST_DATABASE_URL ?? "postgres://domo:domo@localhost:5434/domo_test");
let app: FastifyInstance;

async function login(email: string, name: string) {
  const res = await app.inject({ method: "POST", url: "/api/auth/dev", payload: { email, name } });
  const { token } = res.json();
  return (method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload?: object) =>
    app.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
}

const cardInput = (over: object = {}) => ({
  type: "card",
  name: "",
  active: true,
  issuer: "신한카드",
  cardKind: "credit",
  last4: "1234",
  cycleStartOffset: -1,
  cycleStartDay: 1,
  cycleEndOffset: -1,
  cycleEndDay: 31,
  paymentDay: 14,
  holderMemberId: null,
  holderName: null,
  ...over,
});

beforeAll(async () => {
  process.env.NODE_ENV = "test";
  await db.execute(sql`DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS drizzle CASCADE; CREATE SCHEMA public;`);
  await runMigrations(db);
  app = await buildApp({ db, config: testConfig });
});

const testConfig: Config = { port: 0, databaseUrl: "", jwtSecret: "test-secret", googleClientId: null, devLogin: true, publicUrl: "https://domo.test", webDist: null, aiSecretKey: null, host: "127.0.0.1", aiAllowPrivateHosts: true };

afterAll(async () => {
  await app.close();
  await close();
});

describe("가계부 API", () => {
  it("대표자 생성, 초대, 합류, 기록, 권한 흐름", async () => {
    const owner = await login("dad@test.com", "아빠");
    const member = await login("mom@test.com", "엄마");

    expect((await owner("GET", "/api/household")).statusCode).toBe(403);
    expect((await owner("POST", "/api/households", { name: "우리집" })).statusCode).toBe(200);

    const base = (await owner("GET", "/api/household")).json();
    expect(base.paymentMethods).toHaveLength(1);
    const food = base.categories.find((c: { name: string }) => c.name === "식비");
    const grocery = base.categories.find((c: { parentId: string; name: string }) => c.parentId === food.id && c.name === "장보기");

    // 구성원은 초대를 만들 수 없고, 대표자가 만든 코드로 합류한다.
    const invite = (await owner("POST", "/api/invites")).json();
    expect(invite.url).toBe(`https://domo.test/join#code=${invite.code}`);
    expect((await member("POST", "/api/invites/preview", { code: invite.code })).json()).toEqual({ householdName: "우리집" });
    expect((await member("GET", `/api/invites/${invite.code}/preview`)).json()).toEqual({ householdName: "우리집" });
    expect((await member("POST", "/api/join", { code: invite.code.toLowerCase() })).statusCode).toBe(200);
    expect((await member("POST", "/api/invites")).statusCode).toBe(403);

    const card = (await owner("POST", "/api/payment-methods", cardInput())).json();
    const created = await owner("POST", "/api/transactions", {
      kind: "expense",
      paymentMethodId: card.id,
      counterparty: "이마트",
      memo: "주간 장보기",
      amount: 90000,
      installmentMonths: 3,
      categoryId: grocery.id,
      occurredAt: "2026-09-20T10:00",
    });
    expect(created.statusCode).toBe(200);
    const txId = created.json().id;

    // 할부 원거래는 이후 달 조회에도 포함된다.
    const nov = (await member("GET", "/api/transactions?start=2026-11-01&end=2026-11-30")).json();
    expect(nov.map((t: { id: string }) => t.id)).toEqual([txId]);
    expect(nov[0].occurredAt).toBe("2026-09-20T10:00");
    expect((await member("GET", "/api/transactions?start=2026-12-01&end=2026-12-31")).json()).toHaveLength(0);

    // 대분류는 기록에 쓸 수 없고, 현금 할부는 거절된다.
    const cash = base.paymentMethods[0];
    expect((await member("POST", "/api/transactions", { ...created.json(), categoryId: food.id })).statusCode).toBe(400);
    expect(
      (await member("POST", "/api/transactions", { kind: "expense", paymentMethodId: cash.id, counterparty: "시장", memo: null, amount: 5000, installmentMonths: 2, categoryId: grocery.id, occurredAt: "2026-10-01T09:00" })).statusCode,
    ).toBe(400);

    // 같은 거래처의 최근 기록으로 분류와 지출수단을 추천한다.
    const suggest = async (query: Record<string, string>) => (await member("GET", `/api/transactions/suggest?${new URLSearchParams({ kind: "expense", ...query })}`)).json();
    expect(await suggest({ counterparty: "이마트" })).toMatchObject({ categoryId: grocery.id, paymentMethodId: card.id, source: "history" });
    expect(await suggest({ counterparty: "이마트 성수점", amount: "90000" })).toMatchObject({ categoryId: grocery.id, paymentMethodId: card.id, source: "history" });
    // 거래처가 처음이어도 지난 내용이나 키워드로 찾는다.
    expect(await suggest({ counterparty: "처음 가본 곳", memo: "주간 장보기" })).toMatchObject({ categoryId: grocery.id, source: "history" });
    const delivery = base.categories.find((c: { parentId: string; name: string }) => c.parentId === food.id && c.name === "배달");
    expect(await suggest({ counterparty: "배달의민족" })).toMatchObject({ categoryId: delivery.id, paymentMethodId: null, source: "keyword" });
    expect(await suggest({ counterparty: "없는곳" })).toEqual({ categoryId: null, paymentMethodId: null, source: null, top3: [], confidence: 0, modelVersion: null, autoSelectRecommended: false });
    expect((await member("GET", "/api/transactions/suggest?kind=expense")).statusCode).toBe(400);

    // 구성원은 대표자의 기록을 고칠 수 없다.
    expect((await member("DELETE", `/api/transactions/${txId}`)).statusCode).toBe(403);
    expect((await owner("DELETE", `/api/transactions/${txId}`)).statusCode).toBe(200);
  });

  it("새 초대를 받은 경우에만 이전 구성원의 가계 접근을 복구한다", async () => {
    const owner = await login("invite-owner@example.com", "대표자");
    const member = await login("invite-member@example.com", "구성원");
    const guest = await login("invite-guest@example.com", "새 구성원");
    expect((await owner("POST", "/api/households", { name: "초대 검증용 가계" })).statusCode).toBe(200);
    const shared = (await owner("POST", "/api/invites")).json();
    expect((await member("POST", "/api/join", { code: shared.code })).statusCode).toBe(200);
    const memberId = (await member("GET", "/api/me")).json().member.id;
    expect((await owner("DELETE", `/api/members/${memberId}`)).statusCode).toBe(200);

    expect((await member("GET", "/api/household")).statusCode).toBe(403);
    expect((await member("POST", "/api/join", { code: shared.code })).statusCode).toBe(403);
    expect((await guest("POST", "/api/join", { code: shared.code })).statusCode).toBe(200);
    const fresh = (await owner("POST", "/api/invites")).json();
    expect((await member("POST", "/api/join", { code: fresh.code })).statusCode).toBe(200);
  });

  it("쓰인 분류와 수단은 보관하고 안 쓰인 것은 지운다", async () => {
    const owner = await login("dad@test.com", "아빠");
    const base = (await owner("GET", "/api/household")).json();
    const parent = (await owner("POST", "/api/categories", { kind: "expense", parentId: null, name: "반려동물" })).json();
    const child = (await owner("POST", "/api/categories", { kind: "expense", parentId: parent.id, name: "사료" })).json();
    const cash = base.paymentMethods[0];
    await owner("POST", "/api/transactions", { kind: "expense", paymentMethodId: cash.id, counterparty: "펫샵", memo: null, amount: 30000, installmentMonths: 1, categoryId: child.id, occurredAt: "2026-10-05T12:00" });

    expect((await owner("PATCH", `/api/categories/${parent.id}`, { name: "반려동물, 식물" })).statusCode).toBe(200);
    const renamed = (await owner("GET", "/api/household")).json().categories.find((c: { id: string }) => c.id === parent.id);
    expect(renamed.name).toBe("반려동물, 식물");

    expect((await owner("DELETE", `/api/categories/${parent.id}`)).json()).toEqual({ archived: true });
    const after = (await owner("GET", "/api/household")).json();
    expect(after.categories.find((c: { id: string }) => c.id === child.id).archived).toBe(true);

    const unused = (await owner("POST", "/api/payment-methods", cardInput({ name: "임시카드" }))).json();
    expect((await owner("DELETE", `/api/payment-methods/${unused.id}`)).json()).toEqual({ archived: false });
  });
});

describe("카드 지출수단", () => {
  it("부가 정보를 저장하고 체크카드 할부를 막는다", async () => {
    const owner = await login("dad@test.com", "아빠");
    const base = (await owner("GET", "/api/household")).json();
    const grocery = base.categories.find((c: { parentId: string | null; name: string }) => c.parentId && c.name === "장보기");
    const created = (await owner("POST", "/api/payment-methods", cardInput({ cardKind: "check", last4: "9876", holderName: "아이" }))).json();
    const saved = (await owner("GET", "/api/household")).json().paymentMethods.find((m: { id: string }) => m.id === created.id);
    expect(saved).toMatchObject({ name: "신한카드 9876", cardKind: "check", paymentDay: 14, holderName: "아이", archived: false });

    const tx = { kind: "expense", paymentMethodId: created.id, counterparty: "편의점", memo: null, amount: 30000, installmentMonths: 3, categoryId: grocery.id, occurredAt: "2026-10-01T09:00" };
    expect((await owner("POST", "/api/transactions", tx)).statusCode).toBe(400);
    expect((await owner("POST", "/api/transactions", { ...tx, installmentMonths: 1 })).statusCode).toBe(200);

    // 명의자를 구성원으로 바꾸고 미사용으로 돌린다.
    const put = await owner("PUT", `/api/payment-methods/${created.id}`, cardInput({ name: "아이 카드", cardKind: "check", holderMemberId: base.me.memberId, active: false }));
    expect(put.statusCode).toBe(200);
    const after = (await owner("GET", "/api/household")).json().paymentMethods.find((m: { id: string }) => m.id === created.id);
    expect(after).toMatchObject({ name: "아이 카드", holderMemberId: base.me.memberId, holderName: null, archived: true });
    expect((await owner("PUT", `/api/payment-methods/${created.id}`, cardInput({ holderMemberId: "6f1c2b9e-1d2a-4b7a-9c3d-2a1b3c4d5e6f" }))).statusCode).toBe(400);
  });
});

describe("카드 월 목표", () => {
  it("승인월 전액, 제외 지출처, 목표 경계와 가계 권한을 적용한다", async () => {
    const owner = await login("target@test.com", "목표 사용자");
    const other = await login("target-other@test.com", "다른 가계");
    await owner("POST", "/api/households", { name: "목표 검증 가계" });
    await other("POST", "/api/households", { name: "다른 목표 가계" });
    const base = (await owner("GET", "/api/household")).json();
    const category = base.categories.find((c: { parentId: string | null; kind: string }) => c.parentId && c.kind === "expense");
    const method = (await owner("POST", "/api/payment-methods", cardInput({ monthlyTargetAmount: 100000, targetExcludedCounterparties: ["보험사"] }))).json();
    const saved = (await owner("GET", "/api/household")).json().paymentMethods.find((m: { id: string }) => m.id === method.id);
    expect(saved).toMatchObject({ monthlyTargetAmount: 100000, targetExcludedCounterparties: ["보험사"] });
    const tx = { kind: "expense", paymentMethodId: method.id, counterparty: "마트", memo: null, amount: 90000, installmentMonths: 3, categoryId: category.id, occurredAt: "2026-01-31T23:59" };
    expect((await owner("POST", "/api/transactions", tx)).statusCode).toBe(200);
    await owner("POST", "/api/transactions", { ...tx, counterparty: "보험사", amount: 200000, installmentMonths: 1 });
    const check = (amount: number, occurredAt = "2026-01-31T23:59", counterparty = "편의점") => owner("POST", `/api/payment-methods/${method.id}/target-status`, { amount, occurredAt, counterparty });
    expect((await check(9999)).json()).toMatchObject({ spent: 99999, message: null });
    expect((await check(10000)).json()).toMatchObject({ target: 100000, spent: 100000, message: expect.stringContaining("목표 금액을 초과") });
    expect((await check(10001)).json().spent).toBe(100001);
    expect((await check(10000, "2026-02-01T00:00")).json()).toMatchObject({ spent: 10000, message: null });
    expect((await check(200000, undefined, "보험사")).json()).toEqual({ message: null });
    expect((await check(10000, undefined, "보험사 지점")).json().message).toContain("목표 금액을 초과");
    expect((await other("POST", `/api/payment-methods/${method.id}/target-status`, { amount: 10000, occurredAt: tx.occurredAt, counterparty: "마트" })).statusCode).toBe(404);
    for (const monthlyTargetAmount of [0, -1, 1.5, 10000000001]) {
      expect((await owner("PUT", `/api/payment-methods/${method.id}`, cardInput({ monthlyTargetAmount }))).statusCode).toBe(400);
    }
    // 구버전 클라이언트가 새 설정을 생략해도 기존 값을 보존한다.
    await owner("PUT", `/api/payment-methods/${method.id}`, cardInput());
    expect((await check(10000)).json().message).toContain("목표 금액을 초과");
    await owner("PUT", `/api/payment-methods/${method.id}`, cardInput({ monthlyTargetAmount: null, targetExcludedCounterparties: [] }));
    expect((await check(200000)).json()).toEqual({ message: null });
  });

  it("월 목표도 카드 실적 기준으로 집계한다", async () => {
    const owner = await login("target-performance@test.com", "실적 사용자");
    await owner("POST", "/api/households", { name: "실적 검증" });
    const { categories: cats } = (await owner("GET", "/api/household")).json() as { categories: { id: string; name: string; parentId: string | null; kind: string }[] };
    const [excluded, normal, target] = cats.filter((c) => c.parentId && c.kind === "expense" && c.name !== "카드대금").map((c) => c.id);
    const rule = {
      id: randomUUID(), name: "할인", kind: "discount", unit: "percent", all: false, categoryIds: [target!], keywords: [], excludeKeywords: [], days: "all",
      minAmount: null, maxPerUse: null, dailyCount: null, monthlyCount: null, tiers: [{ minSpend: 50000, value: 10, monthlyCap: null }], note: null,
    };
    const benefits = { rules: [rule], totalCaps: [], excludedCategoryIds: [excluded!], excludedKeywords: ["상품권"], excludeBenefited: true };
    const { id } = (await owner("POST", "/api/payment-methods", cardInput({ monthlyTargetAmount: 100000, benefits }))).json();
    const add = async (counterparty: string, categoryId: string, amount: number, occurredAt: string) =>
      expect((await owner("POST", "/api/transactions", { kind: "expense", paymentMethodId: id, counterparty, memo: null, amount, installmentMonths: 1, categoryId, occurredAt })).statusCode).toBe(200);
    const check = async (counterparty: string, occurredAt: string) => (await owner("POST", `/api/payment-methods/${id}/target-status`, { amount: 10000, occurredAt, counterparty })).json();
    await add("가나다공사", excluded!, 90000, "2026-01-05T10:00");
    await add("라마바상회", normal!, 20000, "2026-01-06T10:00");
    await add("사아자식당", target!, 40000, "2026-01-07T10:00");
    // 전월 실적이 없어 할인을 받지 못한 결제는 실적이고, 제외 분류는 실적이 아니다.
    expect(await check("라마바상회", "2026-01-20T10:00")).toMatchObject({ spent: 70000, message: null });
    // 지난 기록으로 분류를 알아낸 제외 결제와 제외 거래처는 안내하지 않는다.
    expect(await check("가나다공사", "2026-01-20T10:00")).toEqual({ message: null });
    expect(await check("상품권", "2026-01-20T10:00")).toEqual({ message: null });
    // 1월 실적으로 2월에는 할인을 받으므로 실적에서 빠진다.
    await add("사아자식당", target!, 40000, "2026-02-03T10:00");
    expect(await check("라마바상회", "2026-02-20T10:00")).toMatchObject({ spent: 10000, message: null });
    expect(await check("사아자식당", "2026-02-20T10:00")).toEqual({ message: null });
  });

  it("카드 혜택을 저장하고, 혜택을 모르는 이전 앱이 저장해도 지우지 않는다", async () => {
    const owner = await login("benefit@test.com", "혜택 사용자");
    await owner("POST", "/api/households", { name: "혜택 검증" });
    const base = (await owner("GET", "/api/household")).json();
    expect(base.paymentMethods[0].benefits).toBeNull();
    const food = base.categories.find((c: { name: string }) => c.name === "식비");
    const rule = {
      id: randomUUID(), name: "식비 할인", kind: "discount", unit: "percent", all: false, categoryIds: [food.id], keywords: [], excludeKeywords: [], days: "all",
      minAmount: null, maxPerUse: null, dailyCount: null, monthlyCount: null, tiers: [{ minSpend: 300000, value: 1.5, monthlyCap: 10000 }], note: null,
    };
    const benefits = { rules: [rule], totalCaps: [], excludedCategoryIds: [], excludedKeywords: ["상품권"], excludeBenefited: false };
    const { id } = (await owner("POST", "/api/payment-methods", cardInput({ benefits }))).json();
    const saved = async () => (await owner("GET", "/api/household")).json().paymentMethods.find((m: { id: string }) => m.id === id).benefits;
    expect(await saved()).toEqual(benefits);
    expect((await owner("PUT", `/api/payment-methods/${id}`, cardInput({ name: "이전 앱" }))).statusCode).toBe(200);
    expect(await saved()).toEqual(benefits);
    const invalid = await owner("PUT", `/api/payment-methods/${id}`, cardInput({ benefits: { ...benefits, rules: [{ ...rule, categoryIds: [] }] } }));
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().message).toContain("대상 분류나 가맹점");
    expect((await owner("PUT", `/api/payment-methods/${id}`, cardInput({ benefits: null }))).statusCode).toBe(200);
    expect(await saved()).toBeNull();
  });
});

describe("고정지출", () => {
  it("결제일에 기록을 만들고 중복과 지운 달 재생성을 막는다", async () => {
    const mom = await login("mom@test.com", "엄마");
    const base = (await mom("GET", "/api/household")).json();
    const sub = base.categories.find((c: { parentId: string | null; name: string }) => c.parentId && c.name === "통신비");
    const cash = base.paymentMethods.find((m: { type: string }) => m.type === "cash");
    const owner = base.members.find((m: { role: string }) => m.role === "owner");
    const input = { counterparty: "KT", memo: "인터넷", amount: 33000, paymentDay: 31, memberId: owner.id, paymentMethodId: cash.id, categoryId: sub.id, endMonth: null, active: true };

    const { id } = (await mom("POST", "/api/recurring", input)).json();
    const [item] = (await mom("GET", "/api/recurring")).json();
    expect(item).toMatchObject({ id, paymentDay: 31, active: true });
    const start = item.startMonth as string;

    // 시작월 다음 두 달의 결제일 이후로 시계를 옮겨 놓친 달을 채운다.
    const [y, m] = start.split("-").map(Number) as [number, number];
    const later = new Date(Date.UTC(y, m + 1, 28)).toISOString().slice(0, 10);
    expect(await generateRecurring(db, later)).toBeGreaterThanOrEqual(2);
    expect(await generateRecurring(db, later)).toBe(0);

    const list = (await mom("GET", `/api/transactions?start=${start}-01&end=${later}`)).json().filter((t: { recurringId: string | null }) => t.recurringId === id);
    expect(list.length).toBeGreaterThanOrEqual(2);
    expect(list[0]).toMatchObject({ counterparty: "KT", amount: 33000, memberId: owner.id, installmentMonths: 1 });
    expect(list.every((t: { occurredAt: string }) => t.occurredAt.endsWith("T00:00"))).toBe(true);

    // 기록의 작성자는 지출자(대표자)라 구성원은 지울 수 없다. 대표자가 지워도 그 달을 다시 만들지 않는다.
    expect((await mom("DELETE", `/api/transactions/${list[0].id}`)).statusCode).toBe(403);
    const ownerApi = await login("dad@test.com", "아빠");
    expect((await ownerApi("DELETE", `/api/transactions/${list[0].id}`)).statusCode).toBe(200);
    expect(await generateRecurring(db, later)).toBe(0);

    // 쓰인 지출수단은 지우지 않고 보관하고, 고정지출을 지우면 기록은 남는다.
    expect((await mom("DELETE", `/api/recurring/${id}`)).statusCode).toBe(200);
    const remain = (await mom("GET", `/api/transactions?start=${start}-01&end=${later}`)).json().filter((t: { counterparty: string }) => t.counterparty === "KT");
    expect(remain.length).toBe(list.length - 1);
    expect(remain.every((t: { recurringId: string | null }) => t.recurringId === null)).toBe(true);
  });

  it("종료월과 사용 여부를 지킨다", async () => {
    const owner = await login("dad@test.com", "아빠");
    const base = (await owner("GET", "/api/household")).json();
    const sub = base.categories.find((c: { parentId: string | null; name: string }) => c.parentId && c.name === "보험");
    const cash = base.paymentMethods.find((m: { type: string }) => m.type === "cash");
    const input = { counterparty: "보험사", memo: null, amount: 50000, paymentDay: 1, memberId: base.me.memberId, paymentMethodId: cash.id, categoryId: sub.id, endMonth: null, active: false };
    const { id } = (await owner("POST", "/api/recurring", input)).json();
    expect(await generateRecurring(db, "2099-12-31")).toBe(0);
    const [item] = (await owner("GET", "/api/recurring")).json().filter((r: { id: string }) => r.id === id);
    await owner("PUT", `/api/recurring/${id}`, { ...input, active: true, endMonth: item.startMonth });
    expect(await generateRecurring(db, "2099-12-31")).toBe(1);

    // 금액을 바꾸면 이력에 남고, 바꾸지 않은 수정은 남기지 않는다.
    await owner("PUT", `/api/recurring/${id}`, { ...input, active: true, endMonth: item.startMonth, amount: 52000 });
    await owner("PUT", `/api/recurring/${id}`, { ...input, active: true, endMonth: item.startMonth, amount: 52000, memo: "실손" });
    const history = (await owner("GET", `/api/recurring/${id}/history`)).json();
    expect(history.changes.map((c: { oldAmount: number | null; newAmount: number }) => [c.oldAmount, c.newAmount])).toEqual([
      [null, 50000],
      [50000, 52000],
    ]);
    expect(history.records).toHaveLength(1);
    expect(history.records[0].amount).toBe(50000);
    expect((await owner("POST", "/api/recurring", { ...input, categoryId: base.categories.find((c: { parentId: string | null }) => !c.parentId).id })).statusCode).toBe(400);
  });
});

describe("AI 설정과 알림 분석", () => {
  it("키는 암호화해 저장하고 돌려주지 않으며, 두 형식 모두 서버가 대신 호출한다", async () => {
    // 가짜 AI 서비스: OpenAI 호환과 Gemini 스트리밍 응답을 흉내 낸다.
    const seen: { path: string; auth?: string; goog?: string; body?: Record<string, unknown> }[] = [];
    const pattern = String.raw`(?<amount>[\d,]+)원\(\S+\)(?<month>\d{2})/(?<day>\d{2}) (?<hour>\d{2}):(?<minute>\d{2}) (?<counterparty>\S+)`;
    const answer = JSON.stringify({ name: "신한카드 승인", kind: "expense", pattern });
    const mock = Fastify();
    mock.get("/v1/models", async (req) => (seen.push({ path: req.url, auth: req.headers.authorization }), { data: [{ id: "model-b" }, { id: "model-a" }] }));
    // 모델이 JSON 앞에 설명을 붙여도 JSON 만 골라낸다.
    mock.post("/v1/chat/completions", async (req) => (seen.push({ path: req.url, auth: req.headers.authorization, body: req.body as Record<string, unknown> }), { choices: [{ message: { content: `결과입니다\n${answer}` } }] }));
    mock.post("/g/models/:model", async (req) => {
      seen.push({ path: req.url, goog: req.headers["x-goog-api-key"] as string });
      return [{ candidates: [{ content: { parts: [{ text: "생각", thought: true }, { text: answer.slice(0, 20) }] } }] }, { candidates: [{ content: { parts: [{ text: answer.slice(20) }] } }] }];
    });
    await mock.listen({ port: 0, host: "127.0.0.1" });
    const base = `http://127.0.0.1:${(mock.server.address() as { port: number }).port}`;

    const user = await login("ai@test.com", "에이아이");
    const openai = { provider: "custom", baseUrl: `${base}/v1`, model: "model-a" };
    expect((await user("PUT", "/api/ai/settings", { ...openai, key: "sk-secret" })).statusCode).toBe(200);
    expect((await user("GET", "/api/ai/settings")).json()).toEqual({ ...openai, hasKey: true, profiles: [{ ...openai, hasKey: true }] });
    const [stored] = await db.execute(sql`SELECT key_enc FROM user_ai_settings`);
    expect(String((stored as { key_enc: string }).key_enc)).not.toContain("sk-secret");

    expect((await user("POST", "/api/ai/models", {})).json()).toEqual(["model-a", "model-b"]);
    const sample = { appLabel: "신한카드", title: "신한카드", text: "신한카드(1234)승인 김*모 12,500원(일시불)10/20 13:45 스타벅스 누적1,234,000원", postedAt: "2026-10-20T13:46" };
    const r1 = (await user("POST", "/api/ai/analyze-notification", { sample })).json();
    expect(r1).toMatchObject({ problem: null, match: { amount: 12500, counterparty: "스타벅스", occurredAt: "2026-10-20T13:45" } });
    expect(seen.at(-1)).toMatchObject({ path: "/v1/chat/completions", auth: "Bearer sk-secret" });

    // 저장하지 않은 Gemini 설정과 키로 바로 시험한다.
    const gemini = { provider: "gemini", baseUrl: `${base}/g/models/{model}:streamGenerateContent`, model: "gemini-3.6-flash" };
    const r2 = (await user("POST", "/api/ai/analyze-notification", { sample, config: gemini, key: "g-key" })).json();
    expect(r2).toMatchObject({ problem: null, match: { amount: 12500 } });
    expect(seen.at(-1)).toMatchObject({ path: "/g/models/gemini-3.6-flash:streamGenerateContent", goog: "g-key" });

    // 다른 사업자로 바꿔도 이전 사업자의 주소, 모델, 키가 남아 키 없이 되돌릴 수 있다.
    const exaone = { provider: "exaone", baseUrl: `${base}/v1`, model: "k-exaone_v2.5" };
    expect((await user("PUT", "/api/ai/settings", { ...exaone, key: "ex-key" })).statusCode).toBe(200);
    const switched = (await user("GET", "/api/ai/settings")).json();
    expect(switched).toMatchObject({ ...exaone, hasKey: true });
    expect(switched.profiles).toHaveLength(2);
    expect(switched.profiles).toContainEqual({ ...openai, hasKey: true });
    // EXAONE 은 모델 목록 API가 없어 정해 둔 목록을 돌려주고, 추론 토큰 몫까지 한도를 넉넉히 둔다.
    expect((await user("POST", "/api/ai/models", {})).json()).toEqual(["k-exaone_v2.5"]);
    expect((await user("POST", "/api/ai/analyze-notification", { sample })).json()).toMatchObject({ problem: null });
    expect(seen.at(-1)).toMatchObject({ auth: "Bearer ex-key", body: { model: "k-exaone_v2.5", max_tokens: 8192, reasoning_effort: "low" } });
    // 저장하지 않은 설정으로 시험할 때도 그 사업자에 저장된 키를 쓴다.
    await user("POST", "/api/ai/analyze-notification", { sample, config: openai });
    expect(seen.at(-1)).toMatchObject({ auth: "Bearer sk-secret", body: { max_tokens: 2000 } });
    expect(seen.at(-1)?.body).not.toHaveProperty("reasoning_effort");

    expect((await user("PUT", "/api/ai/settings", openai)).statusCode).toBe(200);
    expect((await user("GET", "/api/ai/settings")).json()).toMatchObject({ ...openai, hasKey: true });
    // 사용 중이 아닌 사업자의 키만 지워도 지금 쓰는 설정은 그대로다.
    expect((await user("DELETE", "/api/ai/settings/exaone/key")).statusCode).toBe(200);
    const afterDelete = (await user("GET", "/api/ai/settings")).json();
    expect(afterDelete).toMatchObject({ ...openai, hasKey: true });
    expect(afterDelete.profiles).toContainEqual({ ...exaone, hasKey: false });

    // 키를 지우고, 서비스 오류는 문구를 담아 돌려준다.
    await user("PUT", "/api/ai/settings", { ...openai, key: null });
    expect((await user("GET", "/api/ai/settings")).json().hasKey).toBe(false);
    expect((await user("POST", "/api/ai/models", {})).statusCode).toBe(400);
    await mock.close();
  });
});

describe("카드 혜택 안내문 분석", () => {
  it("가계 분류 이름을 알려 주고 받은 혜택을 저장할 수 있는 형식으로 바꾼다", async () => {
    let answer: unknown;
    let body: { max_tokens: number; messages: { content: string }[] } | undefined;
    const mock = Fastify();
    mock.post("/v1/chat/completions", async (req) => ((body = req.body as typeof body), { choices: [{ message: { content: JSON.stringify(answer) } }] }));
    await mock.listen({ port: 0, host: "127.0.0.1" });
    const config = { provider: "custom", baseUrl: `http://127.0.0.1:${(mock.server.address() as { port: number }).port}/v1`, model: "m" };
    const user = await login("benefit-ai@test.com", "혜택 분석");
    const ask = (text = "외식 업종 10% 할인, 전월 실적 30만원 이상 월 1만원 한도") => user("POST", "/api/ai/card-benefits", { config, key: "k", cardName: "테스트 카드", text });
    expect((await ask()).statusCode).toBe(403);
    await user("POST", "/api/households", { name: "혜택 분석 가계" });

    answer = { rules: [{ name: "외식 할인", kind: "discount", unit: "percent", all: false, categories: ["식비 > 외식"], tiers: [{ minSpend: 300000, value: 10, monthlyCap: 10000 }] }] };
    const res = await ask();
    expect(res.statusCode).toBe(200);
    const eatingOut = (await user("GET", "/api/household")).json().categories.find((c: { name: string }) => c.name === "외식");
    expect(res.json()).toMatchObject({ skipped: [], benefits: { rules: [{ name: "외식 할인", categoryIds: [eatingOut.id], tiers: [{ minSpend: 300000, value: 10, monthlyCap: 10000 }] }] } });
    expect(body).toMatchObject({ max_tokens: 8192 });
    expect(body!.messages[1]!.content).toContain("식비 > 외식");
    // 받은 초안은 그대로 저장할 수 있어야 한다.
    expect((await user("POST", "/api/payment-methods", cardInput({ benefits: res.json().benefits }))).statusCode).toBe(200);

    answer = { rules: [] };
    expect((await ask()).statusCode).toBe(422);
    answer = { hello: "world" };
    expect((await ask()).statusCode).toBe(502);
    expect((await ask("짧음")).statusCode).toBe(400);

    // 카드고릴라 주소는 카드 번호만 뽑아 정해진 주소에서 안내문을 받고, 다른 주소는 열지 않는다.
    answer = { rules: [{ name: "외식 할인", unit: "percent", categories: ["식비 > 외식"], tiers: [{ value: 10 }] }] };
    const info = "<p>음식점 10% 할인</p><p>월 1만원 한도</p>";
    const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
      String(url).endsWith("/458") ? Response.json({ name: "굿데이", corp: { name: "KB국민카드" }, key_benefit: [{ title: "푸드", info }] }) : new Response("{}", { status: String(url).endsWith("/404") ? 404 : 500 }));
    const page = (id: string) => `https://m.card-gorilla.com/card/detail/${id}`;
    expect((await ask(page("458"))).json()).toMatchObject({ source: "굿데이 (KB국민카드)", packages: [], benefits: { rules: [{ name: "외식 할인" }] } });
    expect(fetched.mock.calls.map(([url]) => url)).toEqual(["https://api.card-gorilla.com:8080/v1/cards/458"]);
    expect(body!.messages[1]!.content).toContain("음식점 10% 할인\n월 1만원 한도");
    expect(body!.messages[1]!.content).not.toContain("테스트 카드");
    expect([(await ask(page("404"))).statusCode, (await ask(page("500"))).statusCode]).toEqual([404, 502]);
    fetched.mockClear();
    expect((await ask("https://example.com/card/detail/458")).statusCode).toBe(400);
    expect(fetched).not.toHaveBeenCalled();
    fetched.mockRestore();
    await mock.close();
  });
});

describe("알림 연동 기기 동기화", () => {
  it("대기 건을 보존하고 본인만 처리하며 동시 등록과 재전송에도 거래를 하나만 만든다", async () => {
    const me = await login("pending@test.com", "대기 테스트");
    const other = await login("pending-other@test.com", "다른 계정");
    await me("POST", "/api/households", { name: "대기함 테스트" });
    const household = (await me("GET", "/api/household")).json();
    const category = household.categories.find((c: { parentId: string | null; kind: string }) => c.parentId && c.kind === "expense");
    const deviceId = crypto.randomUUID();
    await me("PUT", `/api/notify/devices/${deviceId}`, { name: "테스트 휴대폰" });
    const prefill = { kind: "expense", amount: 12000, counterparty: "대기 거래처", memo: null,
      occurredAt: "2026-10-20T12:30", paymentMethodId: household.paymentMethods[0].id, categoryId: category.id };
    const items = ["a", "b", "c"].map((key) => ({ eventKey: key.repeat(64), packageName: "test.bank", postedAt: Date.now() - 40 * 86_400_000, prefill }));
    const upload = () => me("POST", `/api/notify/devices/${deviceId}/registrations`, { items });
    expect((await upload()).statusCode).toBe(200);
    expect((await other("POST", `/api/notify/devices/${deviceId}/registrations`, { items })).statusCode).toBe(404);
    const pending = (await me("GET", "/api/notify/registrations")).json();
    expect(pending).toHaveLength(3);
    expect((await other("GET", "/api/notify/registrations")).json()).toHaveLength(0);
    expect((await other("POST", "/api/notify/registrations/exclude", { id: pending[0].id })).statusCode).toBe(404);
    const input = { ...prefill, installmentMonths: 1, pendingId: pending[0].id };
    const invalid = await me("POST", "/api/transactions", { ...input, categoryId: crypto.randomUUID() });
    expect(invalid.statusCode).toBe(400);
    expect((await me("GET", "/api/notify/registrations")).json()).toHaveLength(3);
    const saved = await Promise.all([me("POST", "/api/transactions", input), me("POST", "/api/transactions", input)]);
    expect(saved.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(saved[0]!.json().id).toBe(saved[1]!.json().id);
    expect((await me("POST", "/api/notify/registrations/exclude", { id: pending[0].id })).statusCode).toBe(409);
    expect((await me("POST", "/api/notify/registrations/exclude", { id: pending[1].id })).statusCode).toBe(200);
    expect((await me("POST", "/api/transactions", { ...input, pendingId: pending[1].id })).statusCode).toBe(409);
    await upload();
    const remaining = (await me("GET", "/api/notify/registrations")).json();
    expect(remaining.map((r: { id: string }) => r.id)).toEqual([pending[2].id]);
    const raw = await db.execute(sql`SELECT prefill_enc FROM notify_registrations WHERE device_id = ${deviceId}`);
    expect(JSON.stringify(raw)).not.toContain("대기 거래처");
  });
  it("기기 등록, 설정 사본 버전, 알림 업로드(중복 없음, 암호화), 다른 계정 차단", async () => {
    const me = await login("dad@test.com", "아빠");
    const other = await login("other@test.com", "남");
    const deviceId = "0b7c6a52-6d0a-4f3e-9a51-2a3b4c5d6e7f";

    expect((await me("PUT", `/api/notify/devices/${deviceId}`, { name: "Pixel 9" })).json()).toEqual({ configVersion: 0 });
    expect((await other("PUT", `/api/notify/devices/${deviceId}`, { name: "가로채기" })).statusCode).toBe(409);
    expect((await other("GET", `/api/notify/devices/${deviceId}/config`)).statusCode).toBe(404);

    const config = {
      targets: [{ packageName: "com.shinhan.card", label: "신한카드", enabled: true, removeOriginal: false }],
      templates: [
        { id: "t1", name: "신한카드 승인", packageName: "com.shinhan.card", kind: "expense", pattern: "(?<amount>[\\d,]+)원", paymentMethodId: null, categoryId: null, enabled: true, sampleTitle: "", sampleText: "" },
      ],
    };
    expect((await me("PUT", `/api/notify/devices/${deviceId}/config`, config)).json()).toEqual({ version: 1 });
    expect((await me("GET", `/api/notify/devices/${deviceId}/config`)).json()).toEqual({ ...config, version: 1 });

    const now = Date.now();
    const items = [
      { localId: 1, packageName: "com.shinhan.card", title: "신한카드", text: "승인 12,500원 스타벅스", postedAt: now - 60_000, matchedTemplateId: "t1" },
      { localId: 2, packageName: "com.shinhan.card", title: "신한카드", text: "명세서 안내", postedAt: now, matchedTemplateId: null },
      { localId: 3, packageName: "com.shinhan.card", title: "오래된", text: "31일 전", postedAt: now - 31 * 86_400_000, matchedTemplateId: null },
    ];
    // 같은 알림을 다시 올려도(재전송) 한 번만 저장하고, 응답의 버전으로 PC 변경을 알아챈다.
    expect((await me("POST", `/api/notify/devices/${deviceId}/notifications`, { items })).json()).toEqual({ accepted: 3, configVersion: 1 });
    await me("POST", `/api/notify/devices/${deviceId}/notifications`, { items: items.slice(0, 2) });
    const list = (await me("GET", `/api/notify/devices/${deviceId}/notifications?packageName=com.shinhan.card`)).json();
    expect(list.map((n: { id: number; text: string }) => [n.id, n.text])).toEqual([
      [2, "명세서 안내"],
      [1, "승인 12,500원 스타벅스"],
    ]);
    const raw = await db.execute(sql`SELECT text_enc FROM notify_notifications`);
    expect(JSON.stringify(raw)).not.toContain("스타벅스");

    await me("PUT", `/api/notify/devices/${deviceId}/apps`, { apps: [{ packageName: "com.shinhan.card", label: "신한카드", launchable: true }] });
    expect((await me("GET", `/api/notify/devices/${deviceId}/apps`)).json()).toHaveLength(1);
    expect((await me("GET", "/api/notify/devices")).json()[0]).toMatchObject({ id: deviceId, name: "Pixel 9", targetCount: 1, templateCount: 1, configVersion: 1 });
  });
});

describe("알림 원본 필드와 이벤트 갱신", () => {
  it("원본을 암호화하고 재게시와 역순 재전송은 합치며 별도 메시지는 유지한다", async () => {
    const me = await login("notify-fields@test.com", "알림 테스트");
    const deviceId = "3b7c6a52-6d0a-4f3e-9a51-2a3b4c5d6e7f";
    await me("PUT", `/api/notify/devices/${deviceId}`, { name: "알림 기기" });
    const event = { localId: 1, packageName: "com.kakao.talk", title: "카드알림", text: "승인 1,000원", rawText: "승인", bigText: "승인 1,000원", postedAt: Date.now(), eventAt: Date.now(), notificationKey: "알림키", eventKey: "a".repeat(64), revision: 1, matchedTemplateId: null };
    const upload = (items: object[]) => me("POST", `/api/notify/devices/${deviceId}/notifications`, { items });
    expect((await upload([event, { ...event, localId: 2 }])).statusCode).toBe(200);
    let list = (await me("GET", `/api/notify/devices/${deviceId}/notifications`)).json();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ rawText: "승인", bigText: "승인 1,000원", notificationKey: "알림키" });
    await upload([{ ...event, revision: 2, text: "승인 2,000원", bigText: "승인 2,000원" }]);
    await upload([event]);
    list = (await me("GET", `/api/notify/devices/${deviceId}/notifications`)).json();
    expect(list[0].text).toBe("승인 2,000원");
    await upload([{ ...event, localId: 3, eventKey: "b".repeat(64), postedAt: event.postedAt + 1 }]);
    expect((await me("GET", `/api/notify/devices/${deviceId}/notifications`)).json()).toHaveLength(2);
    expect((await upload([{ ...event, eventKey: "invalid" }])).statusCode).toBe(400);
    const encrypted = await db.execute(sql`SELECT title_enc, text_enc, fields_enc FROM notify_notifications WHERE device_id = ${deviceId}`);
    expect(JSON.stringify(encrypted)).not.toContain("알림키");
    expect(JSON.stringify(encrypted)).not.toContain("승인");
  });
});

describe("무설정 알림 인식과 등록 대기함", () => {
  const card = "test.card";
  const sms = "test.sms";
  let seq = 0;
  async function setup(email: string) {
    const me = await login(email, "자동 인식");
    await me("POST", "/api/households", { name: "자동 인식 가계" });
    const base = (await me("GET", "/api/household")).json();
    const category = base.categories.find((c: { parentId: string | null; kind: string }) => c.parentId && c.kind === "expense");
    const deviceId = randomUUID();
    await me("PUT", `/api/notify/devices/${deviceId}`, { name: "테스트 휴대폰" });
    await me("PUT", `/api/notify/devices/${deviceId}/config`, { targets: [card, sms].map((packageName) => ({ packageName, label: packageName, enabled: true, removeOriginal: false })), templates: [] });
    const note = (packageName: string, text: string, over: object = {}) => {
      seq++;
      return { localId: seq, packageName, title: "카드", text, postedAt: Date.now() - 60_000, matchedTemplateId: null, eventKey: seq.toString(16).padStart(64, "0"), revision: 1, ...over };
    };
    return {
      me, deviceId, note, category, cash: base.paymentMethods[0].id as string,
      upload: (...items: object[]) => me("POST", `/api/notify/devices/${deviceId}/notifications`, { items }),
      pending: async () => (await me("GET", "/api/notify/registrations")).json(),
      history: async () => (await me("GET", `/api/notify/devices/${deviceId}/notifications`)).json(),
      input: (over: object = {}) => ({ kind: "expense", paymentMethodId: base.paymentMethods[0].id, counterparty: "달빛식당", memo: null, amount: 12000, installmentMonths: 1, categoryId: category.id, occurredAt: "2026-10-20T12:30", ...over }),
    };
  }

  it("템플릿에 맞지 않은 결제만 한 번씩 올리고, 거래가 아닌 알림과 뺀 앱은 이력에만 남긴다", async () => {
    const { me, note, upload, pending, history } = await setup("heuristic@test.com");
    const method = (await me("POST", "/api/payment-methods", cardInput({ issuer: "신한카드", last4: "4321" }))).json();
    const paid = note(card, "신한카드(4321)승인 12,000원(3개월) 달빛식당 누적 340,000원");
    const items = [paid, note(card, "(광고) 5,000원 쿠폰"), note(card, "결제 7,000원 별빛분식", { matchedTemplateId: "t1" }), note("removed.app", "결제 9,000원 별빛분식"), note(card, "내 계좌로 100,000원 이체 완료"), note(card, "해외승인 USD 12.50 EXAMPLE")];
    expect((await upload(...items)).statusCode).toBe(200);
    await Promise.all([upload(...items), upload(...items)]);
    const list = await pending();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ detectionSource: "heuristic", txType: "expense", isCancel: false, duplicateGroupId: null, duplicateRegistered: false,
      prefill: { kind: "expense", amount: 12000, counterparty: "달빛식당", paymentMethodId: method.id, categoryId: null, templateId: null, installmentMonths: 3 } });
    expect(await history()).toHaveLength(6);

    // 내용이 고쳐져 다시 오면 처리 전인 대기 건도 고치고, 늦게 온 옛 내용은 무시한다.
    await upload({ ...paid, revision: 2, text: "승인 13,000원 달빛식당" });
    await upload(paid);
    expect((await pending()).map((r: { prefill: { amount: number } }) => r.prefill.amount)).toEqual([13000]);
    const raw = await db.execute(sql`SELECT prefill_enc FROM notify_registrations`);
    expect(JSON.stringify(raw)).not.toContain("달빛식당");
  });

  it("이벤트 키가 없는 이전 앱의 알림도 재전송까지 한 건으로 만든다", async () => {
    const { note, upload, pending } = await setup("heuristic-legacy@test.com");
    const legacy = note(card, "결제 8,000원 달빛식당", { eventKey: null });
    await upload(legacy);
    await upload(legacy);
    const list = await pending();
    expect(list).toHaveLength(1);
    expect(list[0].eventKey).toMatch(/^[a-f0-9]{64}$/);
  });

  it("나중에 사용자 템플릿이 맞으면 자동 인식한 대기 건을 템플릿 값으로 바꾼다", async () => {
    const { me, deviceId, note, upload, pending, category, cash } = await setup("heuristic-template@test.com");
    const n = note(card, "결제 8,000원 달빛식당");
    await upload(n);
    const prefill = { kind: "expense", amount: 8000, counterparty: "템플릿 거래처", memo: null, occurredAt: "2026-10-20T12:30", paymentMethodId: cash, categoryId: category.id, templateId: "tpl-1" };
    const register = (p: object) => me("POST", `/api/notify/devices/${deviceId}/registrations`, { items: [{ eventKey: n.eventKey, packageName: card, postedAt: n.postedAt, prefill: p }] });
    expect((await register(prefill)).json()).toEqual({ states: [{ eventKey: n.eventKey, status: "pending" }] });
    expect((await pending())[0]).toMatchObject({ detectionSource: "template", txType: "expense", prefill });
    // 템플릿으로 만든 건은 재전송이나 자동 인식이 덮지 않는다.
    await register({ ...prefill, counterparty: "다른 값" });
    await upload({ ...n, revision: 3, text: "결제 9,000원 다른가게" });
    expect((await pending())[0].prefill).toEqual(prefill);
  });

  it("취소와 부분취소는 취소로 표시하고 지출로 기록하지 못하게 막는다", async () => {
    const { me, note, upload, pending, input } = await setup("heuristic-cancel@test.com");
    await upload(note(card, "승인취소 12,000원 달빛식당"), note(card, "부분취소 5,000원\n원거래 20,000원\n달빛식당"));
    const list = await pending();
    expect(list.map((r: { txType: string; isCancel: boolean; prefill: { amount: number } }) => [r.txType, r.isCancel, r.prefill.amount]).sort()).toEqual([["cancel", true, 12000], ["partial_cancel", true, 5000]]);
    const refused = await me("POST", "/api/transactions", input({ pendingId: list[0].id }));
    expect(refused.statusCode).toBe(400);
    expect(refused.json().message).toContain("취소 알림");
    expect(await pending()).toHaveLength(2);
    expect((await me("POST", "/api/notify/registrations/exclude", { id: list[0].id, reason: "이상한 값" })).statusCode).toBe(400);
    expect((await me("POST", "/api/notify/registrations/exclude", { id: list[0].id, reason: "cancel" })).statusCode).toBe(200);
    // 까닭을 모르는 이전 앱도 그대로 제외할 수 있다.
    expect((await me("POST", "/api/notify/registrations/exclude", { id: list[1].id })).statusCode).toBe(200);
    const reasons = await db.execute(sql`SELECT exclude_reason FROM notify_registrations WHERE id IN (${list[0].id}, ${list[1].id}) ORDER BY exclude_reason`);
    expect(reasons.map((r) => r.exclude_reason)).toEqual(["cancel", null]);
  });

  it("다른 앱이 3분 안에 알린 같은 금액을 지우지 않고 한 묶음으로 표시한다", async () => {
    const { me, deviceId, note, upload, pending, input } = await setup("heuristic-duplicate@test.com");
    const now = Date.now();
    const first = note(card, "결제 12,000원 달빛식당", { postedAt: now - 170_000 });
    await upload(first);
    // 템플릿으로 만든 대기 건과 자동 인식한 대기 건도 함께 묶는다.
    await me("POST", `/api/notify/devices/${deviceId}/registrations`, { items: [{ eventKey: "f".repeat(64), packageName: sms, postedAt: now, prefill: { kind: "expense", amount: 12000, counterparty: "달빛", memo: null, occurredAt: "2026-10-20T12:30", paymentMethodId: null, categoryId: null } }] });
    await upload(note(sms, "승인취소 12,000원 달빛식당", { postedAt: now }), note(sms, "결제 12,000원 달빛식당", { postedAt: now - 900_000 }));
    const list = await pending();
    expect(list).toHaveLength(4);
    const grouped = list.filter((r: { duplicateGroupId: string | null }) => r.duplicateGroupId);
    expect(grouped).toHaveLength(2);
    expect(new Set(grouped.map((r: { duplicateGroupId: string }) => r.duplicateGroupId)).size).toBe(1);
    expect(grouped.every((r: { duplicateRegistered: boolean }) => !r.duplicateRegistered)).toBe(true);

    // 하나를 기록하면 남은 알림에 이미 기록했다고 알리고, 제외하면 묶음도 사라진다.
    expect((await me("POST", "/api/transactions", input({ pendingId: grouped[0].id }))).statusCode).toBe(200);
    const left = (await pending()).find((r: { id: string }) => r.id === grouped[1].id);
    expect(left).toMatchObject({ duplicateGroupId: grouped[1].duplicateGroupId, duplicateRegistered: true });
    await me("POST", "/api/notify/registrations/exclude", { id: left.id, reason: "duplicate" });
    expect((await pending()).every((r: { duplicateGroupId: string | null }) => r.duplicateGroupId === null)).toBe(true);
  });

  it("이력에서 다시 등록해도 원본 알림, 대기 건과 거래가 이어지고 두 번 기록되지 않는다", async () => {
    const { me, deviceId, note, upload, pending, history, input } = await setup("history-link@test.com");
    const excluded = note(card, "결제 12,000원 달빛식당");
    const unknown = note(card, "달빛식당 이용 안내", { eventKey: null });
    await upload(excluded, unknown);
    const [waiting] = await pending();
    await me("POST", "/api/notify/registrations/exclude", { id: waiting.id, reason: "irrelevant" });
    expect((await history()).find((n: { id: number }) => n.id === excluded.localId).registration).toMatchObject({ status: "excluded", transactionId: null });

    // 제외했던 알림을 이력에서 등록한다. 응답을 못 받아 다시 보내도 같은 기록이다.
    const body = { ...input({ notificationId: `${deviceId}:${excluded.localId}` }), clientId: randomUUID() as string };
    const saved = await Promise.all([me("POST", "/api/transactions", body), me("POST", "/api/transactions", body)]);
    expect(saved.map((r) => [r.statusCode, r.json().id])).toEqual([[200, body.clientId], [200, body.clientId]]);
    expect((await history()).find((n: { id: number }) => n.id === excluded.localId).registration).toEqual({ status: "registered", transactionId: body.clientId, occurredAt: "2026-10-20" });
    expect((await me("POST", "/api/transactions", { ...body, clientId: randomUUID() })).statusCode).toBe(409);
    // 기록을 지웠으면 다시 등록할 수 있다.
    await me("DELETE", `/api/transactions/${body.clientId}`);
    expect((await me("POST", "/api/transactions", { ...body, clientId: randomUUID() })).statusCode).toBe(200);

    // 대기 건이 없던 알림도 이어진다.
    const manual = await me("POST", "/api/transactions", input({ notificationId: `${deviceId}:${unknown.localId}`, amount: 3000 }));
    expect((await history()).find((n: { id: number }) => n.id === unknown.localId).registration).toMatchObject({ status: "registered", transactionId: manual.json().id });
    expect(await pending()).toHaveLength(0);

    // 남의 알림 번호는 잇지 않고, 남의 이력에도 흔적을 남기지 않는다.
    const other = await setup("history-other@test.com");
    expect((await other.me("POST", "/api/transactions", other.input({ notificationId: `${deviceId}:${unknown.localId}` }))).statusCode).toBe(200);
    expect((await history()).find((n: { id: number }) => n.id === unknown.localId).registration.transactionId).toBe(manual.json().id);
    expect((await me("POST", "/api/transactions", input({ notificationId: "틀린 값" }))).statusCode).toBe(400);
  });
});

describe("분류 추천 피드백", () => {
  const read = async (id: string) => (await db.execute(sql`SELECT category_id, suggested_category_id, suggested_confidence, suggestion_version FROM transactions WHERE id = ${id}`))[0]!;

  it("처음 추천을 남기고 분류를 고쳐도 최초 추천과 최종 분류를 비교할 수 있다", async () => {
    const me = await login("feedback@test.com", "피드백");
    const other = await login("feedback-other@test.com", "다른 가계");
    await me("POST", "/api/households", { name: "피드백 가계" });
    await other("POST", "/api/households", { name: "다른 가계" });
    const leaves = async (who: typeof me) => (await who("GET", "/api/household")).json().categories.filter((c: { parentId: string | null; kind: string }) => c.parentId && c.kind === "expense");
    const [a, b] = await leaves(me);
    const [foreign] = await leaves(other);
    const cash = (await me("GET", "/api/household")).json().paymentMethods[0].id;
    const input = { kind: "expense", paymentMethodId: cash, counterparty: "달빛식당", memo: null, amount: 9000, installmentMonths: 1, categoryId: a.id, occurredAt: "2026-10-05T10:00" };
    const feedback = { suggestedCategoryId: a.id, suggestedConfidence: 0.93, suggestionVersion: "history-keyword-1" };
    const saved = (await me("POST", "/api/transactions", { ...input, ...feedback })).json();
    expect((await me("PATCH", `/api/transactions/${saved.id}`, { ...input, categoryId: b.id, suggestedCategoryId: b.id, suggestedConfidence: 1 })).statusCode).toBe(200);
    expect(await read(saved.id)).toEqual({ category_id: b.id, suggested_category_id: a.id, suggested_confidence: 0.93, suggestion_version: "history-keyword-1" });

    // 추천을 보내지 않는 이전 앱도 그대로 저장된다. 남의 가계 분류는 남기지 않는다.
    const empty = { suggested_category_id: null, suggested_confidence: null, suggestion_version: null };
    expect(await read((await me("POST", "/api/transactions", input)).json().id)).toMatchObject(empty);
    expect(await read((await me("POST", "/api/transactions", { ...input, ...feedback, suggestedCategoryId: foreign.id })).json().id)).toMatchObject(empty);
    expect((await me("POST", "/api/transactions", { ...input, ...feedback, suggestedConfidence: 2 })).statusCode).toBe(400);
  });
});

describe("가계별 분류 모델", () => {
  it("대표자만 올리고 지우며, 올리는 즉시 추천에 쓰고 없으면 기존 추천으로 돌아간다", async () => {
    const owner = await login("model-owner@test.com", "대표");
    const member = await login("model-member@test.com", "구성원");
    const outsider = await login("model-outsider@test.com", "다른 가계");
    await owner("POST", "/api/households", { name: "모델 가계" });
    await outsider("POST", "/api/households", { name: "다른 가계" });
    await member("POST", "/api/join", { code: (await owner("POST", "/api/invites")).json().code });
    const cats = (await owner("GET", "/api/household")).json().categories;
    const names = new Map(modelFixture.categories.map((c) => [c.id, c.name]));
    // 합성 모델의 분류를 이 가계의 같은 이름 분류로 바꾼다.
    const artifactOf = (i: number, over: object = {}) => {
      const { artifact } = modelFixture.models[i]!;
      return { ...artifact, classes: artifact.classes.map((id) => cats.find((c: { name: string; parentId: string | null }) => c.parentId && c.name === names.get(id)).id), ...over };
    };
    const tokenOf = async (email: string, name: string) => (await app.inject({ method: "POST", url: "/api/auth/dev", payload: { email, name } })).json().token as string;
    const put = async (mode: string, payload: Buffer | string, email = "model-owner@test.com", type = "application/gzip") =>
      app.inject({ method: "PUT", url: `/api/category-models/${mode}`, payload, headers: { authorization: `Bearer ${await tokenOf(email, "x")}`, "content-type": type } });
    const gz = (value: object) => gzipSync(JSON.stringify(value));
    const suggest = async (query: Record<string, string>, who = member) => (await who("GET", `/api/transactions/suggest?${new URLSearchParams({ kind: "expense", ...query })}`)).json();

    const cafe = { counterparty: "초록고래커피", amount: "5500", occurredAt: "2026-01-05T12:00" };
    expect(await suggest(cafe)).toMatchObject({ modelVersion: "history-keyword-1", source: "keyword" });

    expect((await app.inject({ method: "PUT", url: "/api/category-models/no_memo", payload: gz(artifactOf(0)), headers: { "content-type": "application/gzip" } })).statusCode).toBe(401);
    expect((await put("no_memo", gz(artifactOf(0)), "model-member@test.com")).statusCode).toBe(403);
    expect((await put("no_memo", gz(artifactOf(0)), "model-outsider@test.com")).statusCode).toBe(400);
    expect((await put("no_memo", "{}", undefined, "application/json")).statusCode).toBe(415);
    for (const bad of [Buffer.from("gzip 아님"), gz(artifactOf(1)), gz(artifactOf(0, { coef: "AAAA" })), gz(modelFixture.models[0]!.artifact), gzipSync(Buffer.alloc(60 * 1024 * 1024))]) expect((await put("no_memo", bad)).statusCode).toBe(400);
    expect((await put("no_memo", Buffer.alloc(9 * 1024 * 1024))).statusCode).toBe(413);
    expect((await owner("GET", "/api/category-models")).json()).toEqual([]);

    const up = await put("no_memo", gz(artifactOf(0)));
    expect(up.json()).toMatchObject({ mode: "no_memo", version: "fixture-no_memo" });
    const withModel = await suggest(cafe);
    expect(withModel).toMatchObject({ modelVersion: "fixture-no_memo", categoryId: withModel.top3[0].categoryId, confidence: withModel.top3[0].confidence });
    expect(cats.find((c: { id: string }) => c.id === withModel.categoryId).name).toBe("카페/간식");
    expect(withModel.top3).toHaveLength(3);
    // 구성원은 요약만 본다. 어휘가 든 내용과 다른 가계의 모델은 보이지 않는다.
    const list = await member("GET", "/api/category-models");
    expect(list.json()).toHaveLength(1);
    expect(list.body).not.toContain("payload");
    expect((await outsider("GET", "/api/category-models")).json()).toEqual([]);
    expect(await suggest(cafe, outsider)).toMatchObject({ modelVersion: "history-keyword-1" });

    // 내용을 적으면 내용까지 보는 모델을 쓴다. 분류를 보관하면 모델 후보에서도 빠진다.
    await put("with_memo", gz(artifactOf(1)));
    expect((await suggest({ ...cafe, memo: "커피" })).modelVersion).toBe("fixture-with_memo");
    expect((await suggest(cafe)).modelVersion).toBe("fixture-no_memo");
    await db.execute(sql`UPDATE categories SET archived_at = NOW() WHERE id = ${withModel.categoryId}`);
    expect((await suggest(cafe)).top3.map((c: { categoryId: string }) => c.categoryId)).not.toContain(withModel.categoryId);

    // 학습 스크립트가 DB에 바로 넣은 새 버전도 반영하고, 망가진 내용이면 기존 추천으로 돌아간다.
    const next = gz(artifactOf(0, { version: "direct-2" }));
    await db.execute(sql`UPDATE category_models SET version = 'direct-2', payload = DECODE(${next.toString("hex")}, 'hex'), updated_at = NOW() WHERE mode = 'no_memo'`);
    expect((await suggest(cafe)).modelVersion).toBe("direct-2");
    await db.execute(sql`UPDATE category_models SET version = 'broken', payload = DECODE('00', 'hex'), updated_at = NOW() WHERE mode = 'no_memo'`);
    expect((await suggest(cafe)).modelVersion ?? "history-keyword-1").toBe("history-keyword-1");

    expect((await member("DELETE", "/api/category-models/no_memo")).statusCode).toBe(403);
    expect((await owner("DELETE", "/api/category-models/no_memo")).statusCode).toBe(200);
    expect((await owner("DELETE", "/api/category-models/with_memo")).statusCode).toBe(200);
    expect((await suggest({ counterparty: "GS25" })).modelVersion ?? "history-keyword-1").toBe("history-keyword-1");
    expect((await owner("DELETE", "/api/category-models/other")).statusCode).toBe(400);
  });
});

describe("카드 정산", () => {
  it("서버 재계산, 할부, 가계 격리, 동시 중복과 수동 납부를 처리한다", async () => {
    const owner = await login("settle@test.com", "정산");
    await owner("POST", "/api/households", { name: "정산 가계" });
    const h = (await owner("GET", "/api/household")).json();
    const category = h.categories.find((c: { parentId: string | null }) => c.parentId);
    const cardId = (await owner("POST", "/api/payment-methods", cardInput())).json().id;
    const checkId = (await owner("POST", "/api/payment-methods", cardInput({ cardKind: "check", last4: "5678" }))).json().id;
    const input = { kind: "expense", paymentMethodId: cardId, counterparty: "마트", memo: null, amount: 9000, installmentMonths: 3, categoryId: category.id, occurredAt: "2026-08-20T10:00" };
    expect((await owner("POST", "/api/transactions", input)).statusCode).toBe(200);
    await owner("POST", "/api/transactions", { ...input, amount: 2000, installmentMonths: 1, occurredAt: "2026-09-30T23:59" });
    await owner("POST", "/api/transactions", { ...input, paymentMethodId: checkId, installmentMonths: 1, amount: 1000 });
    const preview = await owner("GET", "/api/settlements/cards?month=2026-10");
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toHaveLength(1);
    expect(preview.json()[0]).toMatchObject({ amount: 5000, paymentDate: "2026-10-14", recorded: false });
    const other = await login("settle-other@test.com", "다른 가계");
    await other("POST", "/api/households", { name: "다른 가계" });
    expect((await other("POST", "/api/settlements/cards", { month: "2026-10", paymentMethodIds: [cardId] })).statusCode).toBe(400);
    const requests = await Promise.all([1, 2].map(() => owner("POST", "/api/settlements/cards", { month: "2026-10", paymentMethodIds: [cardId], amount: 1 })));
    expect(requests.map((r) => r.statusCode)).toEqual([200, 200]);
    expect(requests.map((r) => r.json().created).sort()).toEqual([0, 1]);
    const rows = (await owner("GET", "/api/transactions?start=2026-10-01&end=2026-10-31")).json();
    const bill = rows.find((t: { counterparty: string }) => t.counterparty === "신한카드 1234");
    expect(bill).toMatchObject({ amount: 5000, paymentMethodId: h.paymentMethods[0].id, occurredAt: "2026-10-14T00:00", settlementMethodId: cardId });
    expect((await owner("GET", "/api/settlements/cards?month=2026-10")).json()[0].recorded).toBe(true);
    expect((await owner("GET", "/api/settlements/cards?month=2027-02")).statusCode).toBe(200);
    const future = { ...input, installmentMonths: 1, occurredAt: "2099-09-01T10:00" };
    await owner("POST", "/api/transactions", future);
    expect((await owner("POST", "/api/settlements/cards", { month: "2099-10", paymentMethodIds: [cardId] })).statusCode).toBe(400);
    // 기존 수동 카드대금도 같은 금액과 결제일이면 정산 후보에서 기록됨으로 표시한다.
    await owner("DELETE", `/api/transactions/${bill.id}`);
    await owner("POST", "/api/transactions", { ...input, installmentMonths: 1, paymentMethodId: bill.paymentMethodId, categoryId: bill.categoryId, counterparty: bill.counterparty, amount: 5000, occurredAt: bill.occurredAt });
    expect((await owner("GET", "/api/settlements/cards?month=2026-10")).json()[0].recorded).toBe(true);
    expect((await owner("POST", "/api/settlements/cards", { month: "2026-10", paymentMethodIds: [cardId] })).json()).toEqual({ created: 0 });
  });
});

describe("개발용 로그인", () => {
  it("터널을 거친 요청은 막는다", async () => {
    const res = await app.inject({ method: "POST", url: "/api/auth/dev", payload: { email: "x@test.com", name: "x" }, headers: { host: "domo.example.com", "cf-connecting-ip": "1.2.3.4" } });
    expect(res.statusCode).toBe(404);
    const cfg = await app.inject({ method: "GET", url: "/api/auth/config", headers: { host: "domo.example.com" } });
    expect(cfg.json().devLogin).toBe(false);
  });

  it("개발 로그인 표시를 로컬 소켓에만 제공한다", async () => {
    const local = await app.inject({ method: "GET", url: "/api/auth/config", remoteAddress: "127.0.0.1" });
    const remote = await app.inject({ method: "GET", url: "/api/auth/config", remoteAddress: "192.0.2.10" });
    expect(local.json().devLogin).toBe(true);
    expect(remote.json().devLogin).toBe(false);
  });
});

describe("예산과 거래처 추천", () => {
  it("예산의 가계 격리와 대분류 제한, 전체 기간 추천을 검증한다", async () => {
    const owner = await login("budget-owner@test.com", "가족 대표");
    const member = await login("budget-member@test.com", "가족 구성원");
    const outsider = await login("budget-outsider@test.com", "다른 가계");
    await owner("POST", "/api/households", { name: "예산 테스트" });
    await outsider("POST", "/api/households", { name: "별도 가계" });
    const invite = (await owner("POST", "/api/invites")).json();
    await member("POST", "/api/join", { code: invite.code });
    const base = (await owner("GET", "/api/household")).json();
    const parent = base.categories.find((c: { name: string; parentId: string | null }) => c.name === "식비" && !c.parentId);
    const child = base.categories.find((c: { parentId: string }) => c.parentId === parent.id);
    const month = nowLocalDateTime().slice(0, 7);
    const input = { kind: "expense", paymentMethodId: base.paymentMethods[0].id, counterparty: "추천 마트", memo: "가족 장보기", amount: 80000, installmentMonths: 1, categoryId: child.id, occurredAt: `${month}-01T10:00` };
    await owner("POST", "/api/transactions", input);
    expect((await member("PUT", "/api/budgets", { month, categoryId: parent.id, amount: 100000 })).statusCode).toBe(200);
    expect((await outsider("PUT", "/api/budgets", { month, categoryId: parent.id, amount: 100000 })).statusCode).toBe(400);
    expect((await member("PUT", "/api/budgets", { month, categoryId: child.id, amount: 100000 })).statusCode).toBe(400);
    expect((await member("GET", `/api/budgets?month=${month}`)).json()).toMatchObject([{ categoryId: parent.id, amount: 100000 }]);
    expect((await outsider("GET", `/api/budgets?month=${month}`)).json()).toHaveLength(0);
    expect((await outsider("GET", "/api/transactions/all")).json()).toHaveLength(0);
    await owner("POST", "/api/transactions", { ...input, occurredAt: "2025-01-31T12:00", amount: 15000 });
    const suggestions = (await member("GET", "/api/transactions/suggestions")).json();
    expect(suggestions[0]).toMatchObject({ counterparty: "추천 마트", amount: 80000, frequency: 2, kind: "expense" });
    expect((await outsider("GET", "/api/transactions/suggestions")).json()).toHaveLength(0);
    await owner("PUT", "/api/budgets", { month, categoryId: parent.id, amount: 0 });
    expect((await owner("GET", `/api/budgets?month=${month}`)).json()).toHaveLength(0);
  });

  it("할부 마지막 날짜가 말일과 수정 이후에도 조회 범위를 지킨다", async () => {
    const owner = await login("index-owner@test.com", "할부 검증");
    await owner("POST", "/api/households", { name: "할부 검증" });
    const base = (await owner("GET", "/api/household")).json();
    const card = (await owner("POST", "/api/payment-methods", cardInput())).json();
    const child = base.categories.find((c: { kind: string; parentId: string | null }) => c.kind === "expense" && c.parentId);
    const input = { kind: "expense", paymentMethodId: card.id, counterparty: "말일 할부", memo: null, amount: 10001, installmentMonths: 2, categoryId: child.id, occurredAt: "2026-01-31T22:30" };
    const t = (await owner("POST", "/api/transactions", input)).json();
    expect((await owner("GET", "/api/transactions?start=2026-02-28&end=2026-02-28")).json().map((x: { id: string }) => x.id)).toContain(t.id);
    expect((await owner("GET", "/api/transactions?start=2026-03-01&end=2026-03-31")).json()).toHaveLength(0);
    await owner("PATCH", `/api/transactions/${t.id}`, { ...input, installmentMonths: 3 });
    expect((await owner("GET", "/api/transactions?start=2026-03-31&end=2026-03-31")).json().map((x: { id: string }) => x.id)).toContain(t.id);
  });
});

describe("세션과 요청 보호", () => {
  const card = { kind: "expense", counterparty: "멱등 마트", memo: "우유 100%_할인", amount: 12000, installmentMonths: 1, occurredAt: "2026-10-05T10:00" };
  async function household(email: string) {
    const owner = await login(email, "보호 검증");
    await owner("POST", "/api/households", { name: "보호 검증" });
    const base = (await owner("GET", "/api/household")).json();
    const child = base.categories.find((c: { kind: string; parentId: string | null }) => c.kind === "expense" && c.parentId);
    return { owner, base, input: { ...card, paymentMethodId: base.paymentMethods[0].id, categoryId: child.id } };
  }

  it("모든 기기에서 로그아웃하면 이전 로그인은 끊기고 새 로그인은 된다", async () => {
    const phone = await login("lost@test.com", "분실");
    const pc = await login("lost@test.com", "분실");
    const other = await login("not-lost@test.com", "다른 사람");
    expect((await app.inject({ method: "POST", url: "/api/auth/logout-all" })).statusCode).toBe(401);
    expect((await pc("POST", "/api/auth/logout-all")).statusCode).toBe(200);
    expect((await phone("GET", "/api/me")).statusCode).toBe(401);
    expect((await pc("GET", "/api/me")).statusCode).toBe(401);
    expect((await other("GET", "/api/me")).statusCode).toBe(200);
    expect((await (await login("lost@test.com", "분실"))("GET", "/api/me")).statusCode).toBe(200);
  });

  it("버전이 없는 기존 토큰은 받고, 서명 방식이 다르거나 없는 사용자의 토큰은 거절한다", async () => {
    const { owner } = await household("legacy@test.com");
    const userId = (await owner("GET", "/api/me")).json().user.id;
    const key = new TextEncoder().encode(testConfig.jwtSecret);
    const status = async (alg: string, sub: string) => {
      const value = await new SignJWT({}).setProtectedHeader({ alg }).setSubject(sub).setExpirationTime("1h").sign(key);
      return (await app.inject({ method: "GET", url: "/api/me", headers: { authorization: `Bearer ${value}` } })).statusCode;
    };
    expect(await status("HS256", userId)).toBe(200);
    expect(await status("HS512", userId)).toBe(401);
    expect(await status("HS256", randomUUID())).toBe(401);
  });

  it("허용한 출처에만 CORS를 열고 사전 요청 결과를 기억시킨다", async () => {
    const preflight = async (origin: string) => (await app.inject({ method: "OPTIONS", url: "/api/me", headers: { origin } })).headers;
    expect((await preflight("https://localhost"))["access-control-allow-origin"]).toBe("https://localhost");
    expect((await preflight("https://localhost"))["access-control-max-age"]).toBe("7200");
    expect((await preflight("https://domo.test"))["access-control-allow-origin"]).toBe("https://domo.test");
    expect((await preflight("https://evil.example"))["access-control-allow-origin"]).toBeUndefined();
    const production = await buildApp({ db, config: { ...testConfig, devLogin: false } });
    const local = await production.inject({ method: "OPTIONS", url: "/api/me", headers: { origin: "http://localhost:5173" } });
    expect(local.headers["access-control-allow-origin"]).toBeUndefined();
    await production.close();
  });

  it("형식이 틀린 번호와 달력에 없는 날짜를 서버 오류 없이 거절한다", async () => {
    const { owner, input } = await household("invalid@test.com");
    for (const [method, url] of [["DELETE", "/api/transactions/abc"], ["DELETE", "/api/members/abc"], ["DELETE", "/api/invites/abc"], ["PATCH", "/api/categories/abc"], ["GET", "/api/recurring/abc/history"]] as const) {
      expect((await owner(method, url, method === "PATCH" ? { name: "x" } : undefined)).statusCode).toBe(404);
    }
    expect((await owner("GET", "/api/transactions?start=2026-02-31&end=2026-13-01")).statusCode).toBe(400);
    expect((await owner("POST", "/api/transactions", { ...input, occurredAt: "2026-02-31T10:00" })).statusCode).toBe(400);
  });

  it("같은 기록 번호로 다시 보내면 하나만 남기고 남의 번호는 쓰지 못한다", async () => {
    const { owner, input } = await household("idempotent@test.com");
    const clientId = randomUUID();
    const [a, b] = await Promise.all([owner("POST", "/api/transactions", { ...input, clientId }), owner("POST", "/api/transactions", { ...input, clientId })]);
    expect([a.json().id, b.json().id]).toEqual([clientId, clientId]);
    expect((await owner("POST", "/api/transactions", { ...input, clientId, amount: 13000 })).json().amount).toBe(13000);
    expect((await owner("GET", "/api/transactions/search")).json()).toMatchObject({ total: 1, items: [{ id: clientId, amount: 13000 }] });
    const other = await household("idempotent-other@test.com");
    expect((await other.owner("POST", "/api/transactions", { ...other.input, clientId })).statusCode).toBe(409);
    expect((await owner("GET", "/api/transactions/search")).json().items[0].amount).toBe(13000);
  });

  it("전체 기간 검색은 가계 안에서 문구, 작성자, 금액으로 찾아 나눠 준다", async () => {
    const { owner, base, input } = await household("search@test.com");
    for (const [i, occurredAt] of ["2024-01-01T10:00", "2025-05-05T10:00", "2026-10-05T10:00"].entries()) await owner("POST", "/api/transactions", { ...input, amount: 1000 * (i + 1), occurredAt });
    await owner("POST", "/api/transactions", { ...input, counterparty: "CAFE Domo", memo: null, amount: 500 });
    const search = async (query: object) => (await owner("GET", `/api/transactions/search?${new URLSearchParams(query as Record<string, string>)}`)).json();
    expect(await search({ q: "cafe" })).toMatchObject({ total: 1, items: [{ counterparty: "CAFE Domo" }] });
    expect((await search({ q: "100%_" })).total).toBe(3);
    expect((await search({ q: "1000_" })).total).toBe(0);
    const page = await search({ q: "멱등", min: "2000", max: "", member: base.me.memberId, limit: "1", offset: "1" });
    expect(page).toMatchObject({ total: 2, items: [{ occurredAt: "2025-05-05T10:00" }] });
    expect((await search({ member: randomUUID() })).total).toBe(0);
    const other = await household("search-other@test.com");
    expect((await other.owner("GET", "/api/transactions/search")).json()).toEqual({ total: 0, items: [] });
    expect((await other.owner("GET", "/api/transactions/search?min=abc")).statusCode).toBe(400);
  });

  it("초대 코드 확인은 사용자마다 횟수를 제한한다", async () => {
    const guesser = await login("guesser@test.com", "추측");
    const other = await login("guesser-other@test.com", "다른 사람");
    const statuses = [];
    for (let i = 0; i < 31; i++) statuses.push((await guesser("POST", "/api/invites/preview", { code: "WRONG234" })).statusCode);
    expect(statuses.slice(0, 30).every((s) => s === 404)).toBe(true);
    expect(statuses[30]).toBe(429);
    expect((await other("POST", "/api/invites/preview", { code: "WRONG234" })).statusCode).toBe(404);
  });

  it("화면 파일에 보안 헤더와 알맞은 캐시를 붙이고 없는 자산은 404로 답한다", async () => {
    const root = mkdtempSync(join(tmpdir(), "domo-web-"));
    mkdirSync(join(root, "assets"));
    writeFileSync(join(root, "index.html"), "<html></html>");
    writeFileSync(join(root, "sw.js"), "");
    writeFileSync(join(root, "assets", "index-abc.js"), "");
    const web = await buildApp({ db, config: { ...testConfig, webDist: root } });
    try {
      const get = (url: string) => web.inject({ method: "GET", url });
      for (const url of ["/", "/records"]) {
        const page = await get(url);
        expect(page.statusCode).toBe(200);
        expect(page.headers["cache-control"]).toBe("no-cache");
        expect(page.headers["content-security-policy"]).toMatch(/script-src 'self' 'nonce-[^']+' https:\/\/accounts\.google\.com\/gsi\/client;.*frame-ancestors 'none'/);
        expect(page.headers["x-content-type-options"]).toBe("nosniff");
      }
      expect((await get("/join")).headers["referrer-policy"]).toBe("no-referrer");
      expect((await get("/sw.js")).headers["cache-control"]).toBe("no-cache");
      expect((await get("/assets/index-abc.js")).headers["cache-control"]).toContain("immutable");
      const missing = await get("/assets/index-old.js");
      expect(missing.statusCode).toBe(404);
      expect(missing.headers["cache-control"]).toBe("no-store");
      expect((await get("/api/health")).json()).toEqual({ ok: true });
    } finally {
      await web.close();
      rmSync(root, { recursive: true });
    }
  });
});
