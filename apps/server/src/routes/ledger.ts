import {
  allowsInstallment,
  canEditTransaction,
  categoryInputSchema,
  paymentMethodInputSchema,
  paymentMethodLabel,
  reorderSchema,
  transactionInputSchema,
  billingCycle,
  cardBillForMonth,
  cardPerformance,
  expandEntries,
  isCardPayment,
  isCreditCard,
  nowLocalDateTime,
  monthRange,
  performanceRange,
  isRealDate,
  isRealDateTime,
  isCancelType,
  suggestCategories,
  suggestionFeedbackSchema,
  type CardSettlement,
  type CategorizeInput,
  type YearMonth,
  type PaymentMethodInput,
  type SuggestionFeedback,
  type Transaction,
  type TransactionInput,
} from "@domo/core";
import { and, count, desc, eq, gte, isNull, lte, or, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { CategoryModelStore } from "../category-models.ts";
import type { Db } from "../db/client.ts";
import { categories, householdMembers, paymentMethods, recurringExpenses, transactions, notifyDevices, notifyRegistrations } from "../db/schema.ts";
import type { Config } from "../config.ts";
import { HttpError, parse, requireMember, userIdOf, type MemberRow } from "../http.ts";
import { notificationIdSchema, registrationForNotification } from "../notify-registrations.ts";

const day = z.string().refine(isRealDate, "날짜를 다시 확인해 주세요.");
const rangeSchema = z.object({ start: day, end: day });
const MAX_AMOUNT = 10_000_000_000;
const emptyToUndefined = (v: unknown) => (v === "" ? undefined : v);
const searchSchema = z.object({
  q: z.string().trim().max(100).default(""),
  member: z.preprocess(emptyToUndefined, z.string().uuid().optional()),
  min: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(MAX_AMOUNT).optional()),
  max: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(MAX_AMOUNT).optional()),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
});
const settlementMonth = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/).transform((s) => s as YearMonth);

const toDto = (t: typeof transactions.$inferSelect) => ({
  id: t.id,
  kind: t.kind,
  memberId: t.memberId,
  paymentMethodId: t.paymentMethodId,
  counterparty: t.counterparty,
  memo: t.memo,
  amount: t.amount,
  installmentMonths: t.installmentMonths,
  categoryId: t.categoryId,
  // DB 문자열 "2026-10-20 09:30:00" 을 화면 형식으로 맞춘다.
  occurredAt: t.occurredAt.slice(0, 16).replace(" ", "T"),
  recurringId: t.recurringId,
  settlementMethodId: t.settlementMethodId,
});

const localDateTime = z.string().refine(isRealDateTime, "일시를 다시 확인해 주세요.");

export async function ledgerRoutes(app: FastifyInstance, { db, models, config }: { db: Db; models: CategoryModelStore; config: Config }) {
  async function settlementCandidates(executor: Pick<Db, "select">, householdId: string, month: YearMonth) {
    const methods = await executor.select().from(paymentMethods).where(eq(paymentMethods.householdId, householdId));
    const cats = (await executor.select().from(categories).where(eq(categories.householdId, householdId))).map((c) => ({ ...c, archived: !!c.archivedAt }));
    const cards = methods.filter(isCreditCard);
    const cycles = cards.map((m) => billingCycle(m, month)).filter((c) => c !== null);
    if (!cycles.length) return [];
    const start = cycles.map((c) => c.usage.start).sort()[0]!;
    const end = cycles.map((c) => c.usage.end).sort().at(-1)!;
    const rows = await executor.select().from(transactions).where(and(
      eq(transactions.householdId, householdId),
      lte(transactions.occurredAt, `${end} 23:59:59`),
      gte(transactions.lastInstallmentAt, `${start} 00:00:00`),
    ));
    const entries = expandEntries(rows.map(toDto), { start, end });
    const period = monthRange(month);
    const paid = await executor.select().from(transactions).where(and(eq(transactions.householdId, householdId),
      or(eq(transactions.settlementMonth, month), and(gte(transactions.occurredAt, `${period.start} 00:00:00`), lte(transactions.occurredAt, `${period.end} 23:59:59`)))));
    const today = nowLocalDateTime().slice(0, 10);
    const result: CardSettlement[] = [];
    for (const card of cards) {
      const bill = cardBillForMonth(entries, { ...card, archived: !!card.archivedAt }, month, today);
      if (!bill || bill.amount <= 0) continue;
      // 이관되었거나 수동으로 입력한 같은 카드의 대금도 다시 만들지 않는다.
      const recorded = paid.some((t) => (t.settlementMethodId === card.id && t.settlementMonth === month) ||
        (t.kind === "expense" && isCardPayment(t.categoryId, cats) &&
          t.amount === bill.amount && t.occurredAt.slice(0, 10) === bill.paymentDate &&
          (t.counterparty === card.name || t.counterparty === card.issuer)));
      result.push({ ...bill, paymentMethodId: card.id, name: card.name, recorded });
    }
    return result;
  }

  app.get("/api/settlements/cards", async (req) => {
    const me = await requireMember(db, req);
    const { month } = parse(z.object({ month: settlementMonth }), req.query);
    return settlementCandidates(db, me.householdId, month);
  });

  app.post("/api/settlements/cards", async (req) => {
    const me = await requireMember(db, req);
    const { month, paymentMethodIds } = parse(z.object({ month: settlementMonth, paymentMethodIds: z.array(z.string().uuid()).min(1).max(100) }), req.body);
    return db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${me.householdId}))`);
      const candidates = await settlementCandidates(tx, me.householdId, month);
      const selected = [...new Set(paymentMethodIds)].map((id) => candidates.find((c) => c.paymentMethodId === id));
      if (selected.some((c) => !c)) throw new HttpError(400, "정산 대상을 다시 확인해 주세요.");
      const targets = selected.filter((c): c is CardSettlement => !!c && !c.recorded);
      if (targets.some((c) => c.inProgress)) throw new HttpError(400, "사용 기간이 끝난 뒤 정산해 주세요.");
      if (!targets.length) return { created: 0 };
      const methods = await tx.select().from(paymentMethods).where(eq(paymentMethods.householdId, me.householdId));
      const cash = methods.find((m) => m.type === "cash" && !m.archivedAt);
      if (!cash) throw new HttpError(400, "사용 중인 현금 지출수단을 추가해 주세요.");
      const cats = await tx.select().from(categories).where(eq(categories.householdId, me.householdId));
      let category = cats.find((c) => isCardPayment(c.id, cats.map((cat) => ({ ...cat, archived: !!cat.archivedAt }))));
      if (!category) {
        let parent = cats.find((c) => c.kind === "expense" && !c.parentId && (c.name === "금융/세금" || c.name === "금융"));
        if (!parent) [parent] = await tx.insert(categories).values({ householdId: me.householdId, kind: "expense", name: "금융/세금" }).returning();
        [category] = await tx.insert(categories).values({ householdId: me.householdId, kind: "expense", parentId: parent!.id, name: "카드대금" }).returning();
      }
      for (const target of targets) {
        const card = methods.find((m) => m.id === target.paymentMethodId)!;
        await tx.insert(transactions).values({ householdId: me.householdId, memberId: me.id, kind: "expense",
          paymentMethodId: cash.id, categoryId: category!.id, counterparty: card.name,
          memo: `${target.usage.start} ~ ${target.usage.end} 사용대금`, amount: target.amount,
          occurredAt: `${target.paymentDate}T00:00`, settlementMethodId: card.id, settlementMonth: month,
        });
      }
      return { created: targets.length };
    });
  });

  /** 입력값의 분류와 지출수단이 이 가계 소속이며 종류가 맞는지 확인한다. */
  async function assertRefs(me: MemberRow, input: TransactionInput) {
    const categoryPromise = db.select().from(categories).where(and(eq(categories.id, input.categoryId), eq(categories.householdId, me.householdId)));
    const methodPromise = input.paymentMethodId
      ? db.select().from(paymentMethods).where(and(eq(paymentMethods.id, input.paymentMethodId), eq(paymentMethods.householdId, me.householdId)))
      : Promise.resolve([]);
    const [[category], methods] = await Promise.all([categoryPromise, methodPromise]);
    if (!category || category.kind !== input.kind || !category.parentId) throw new HttpError(400, "소분류를 다시 선택해 주세요.");
    if (input.paymentMethodId) {
      const method = methods[0];
      if (!method) throw new HttpError(400, "지출수단을 다시 선택해 주세요.");
      if (!allowsInstallment(method) && input.installmentMonths !== 1) throw new HttpError(400, "할부는 신용카드에서만 가능합니다.");
    }
  }

  async function ownedTransaction(me: MemberRow, id: string) {
    const [row] = await db.select().from(transactions).where(and(eq(transactions.id, id), eq(transactions.householdId, me.householdId)));
    if (!row) throw new HttpError(404, "기록을 찾을 수 없습니다.");
    if (!canEditTransaction({ memberId: me.id, role: me.role }, row)) throw new HttpError(403, "본인이 작성한 기록만 수정할 수 있습니다.");
    return row;
  }

  /** 기간과 겹치는 원거래를 돌려준다. 할부는 이전 달 결제분도 포함되며, 회차 펼치기는 클라이언트(core)가 맡는다. */
  app.get("/api/transactions", async (req) => {
    const me = await requireMember(db, req);
    const { start, end } = parse(rangeSchema, req.query);
    const rows = await db
      .select()
      .from(transactions)
      .where(
        and(
          eq(transactions.householdId, me.householdId),
          lte(transactions.occurredAt, `${end} 23:59:59`),
          gte(transactions.lastInstallmentAt, `${start} 00:00:00`),
        ),
      );
    return rows.map(toDto);
  });

  /** 전체 기간 검색. 거래처와 메모, 작성자, 금액으로 찾아 최신순으로 나눠 준다. */
  app.get("/api/transactions/search", async (req) => {
    const me = await requireMember(db, req);
    const { q, member, min, max, limit, offset } = parse(searchSchema, req.query);
    const where = and(
      eq(transactions.householdId, me.householdId),
      q ? sql`POSITION(LOWER(${q}) IN LOWER(${transactions.counterparty} || ' ' || COALESCE(${transactions.memo}, ''))) > 0` : undefined,
      member ? eq(transactions.memberId, member) : undefined,
      min !== undefined ? gte(transactions.amount, min) : undefined,
      max !== undefined ? lte(transactions.amount, max) : undefined,
    );
    const [[total], rows] = await Promise.all([
      db.select({ n: count() }).from(transactions).where(where),
      db.select().from(transactions).where(where).orderBy(desc(transactions.occurredAt), desc(transactions.id)).limit(limit).offset(offset),
    ]);
    return { total: total!.n, items: rows.map(toDto) };
  });

  // 0.4.11 이하 앱의 검색과 생활비 계획이 쓴다. 지금 화면은 /search 와 기간 조회를 쓴다.
  app.get("/api/transactions/all", async (req) => {
    const me = await requireMember(db, req);
    return (await db.select().from(transactions).where(eq(transactions.householdId, me.householdId)).orderBy(desc(transactions.occurredAt))).map(toDto);
  });

  app.get("/api/transactions/suggestions", async (req) => {
    const me = await requireMember(db, req);
    const rows = await db
      .select({
        kind: transactions.kind,
        counterparty: transactions.counterparty,
        categoryId: transactions.categoryId,
        paymentMethodId: transactions.paymentMethodId,
        amount: transactions.amount,
        occurredAt: transactions.occurredAt,
      })
      .from(transactions)
      .where(eq(transactions.householdId, me.householdId))
      .orderBy(desc(transactions.occurredAt), desc(transactions.createdAt))
      .limit(1000);
    const found = new Map<string, { counterparty: string; kind: "expense" | "income"; categoryId: string; paymentMethodId: string | null; amount: number; frequency: number; recent: string }>();
    for (const t of rows) {
      const key = `${t.kind}:${t.counterparty}`;
      const previous = found.get(key);
      if (previous) previous.frequency++;
      else found.set(key, { counterparty: t.counterparty, kind: t.kind, categoryId: t.categoryId, paymentMethodId: t.paymentMethodId, amount: t.amount, frequency: 1, recent: t.occurredAt });
    }
    return [...found.values()].sort((a, b) => b.frequency - a.frequency || b.recent.localeCompare(a.recent));
  });

  /** 입력 중인 금액, 거래처, 내용으로 분류 후보를 추천한다. 가계의 모델이 있으면 지난 기록, 키워드와 섞고 없으면 둘만 본다. */
  async function suggestFor(householdId: string, input: CategorizeInput) {
    const [history, cats, model] = await Promise.all([
      db
        .select({
          kind: transactions.kind,
          counterparty: transactions.counterparty,
          memo: transactions.memo,
          amount: transactions.amount,
          categoryId: transactions.categoryId,
          paymentMethodId: transactions.paymentMethodId,
          occurredAt: transactions.occurredAt,
        })
        .from(transactions)
        .where(and(eq(transactions.householdId, householdId), eq(transactions.kind, input.kind)))
        .orderBy(desc(transactions.occurredAt))
        .limit(3000),
      db.select().from(categories).where(eq(categories.householdId, householdId)),
      models.get(householdId, !!input.memo),
    ]);
    return suggestCategories(input, history, cats.map((c) => ({ ...c, archived: !!c.archivedAt })), { model });
  }

  app.get("/api/transactions/suggest", async (req) => {
    const me = await requireMember(db, req);
    const input = parse(
      z.object({
        kind: z.enum(["expense", "income"]),
        counterparty: z.string().trim().max(60).optional(),
        memo: z.string().trim().max(200).optional(),
        amount: z.coerce.number().int().min(0).max(100_000_000_000).optional(),
        // 학습한 모델만 쓴다. 이전 버전 앱은 보내지 않는다.
        paymentMethodId: z.string().uuid().optional(),
        occurredAt: localDateTime.optional(),
      }).refine((v) => !!v.counterparty || !!v.memo, "거래처나 내용을 입력해 주세요."),
      req.query,
    );
    return (await suggestFor(me.householdId, input)) ?? { categoryId: null, paymentMethodId: null, source: null, top3: [], confidence: 0, modelVersion: null, autoSelectRecommended: false };
  });

  /** 추천 기록은 저장을 막지 않는다. 우리 가계의 분류가 아니면 남기지 않는다. */
  async function feedbackValues(householdId: string, f: SuggestionFeedback) {
    if (!f.suggestedCategoryId) return {};
    const [known] = await db.select({ id: categories.id }).from(categories).where(and(eq(categories.id, f.suggestedCategoryId), eq(categories.householdId, householdId)));
    return known ? { suggestedCategoryId: known.id, suggestedConfidence: f.suggestedConfidence ?? null, suggestionVersion: f.suggestionVersion ?? null } : {};
  }

  app.post("/api/transactions", async (req) => {
    const me = await requireMember(db, req);
    const { pendingId, notificationId, clientId, suggestedCategoryId, suggestedConfidence, suggestionVersion, ...input } = parse(transactionInputSchema.safeExtend({
      ...suggestionFeedbackSchema.shape,
      pendingId: z.string().min(1).max(101).optional(),
      // 알림 이력에서 등록할 때의 원본 알림. "기기 ID:기기 안의 알림 번호"
      notificationId: notificationIdSchema.optional(),
      // 화면이 만든 기록 번호. 응답을 못 받아 다시 보내도 같은 기록 하나만 남는다.
      clientId: z.string().uuid().optional(),
    }), req.body);
    await assertRefs(me, input);
    const values = { ...input, ...(await feedbackValues(me.householdId, { suggestedCategoryId, suggestedConfidence, suggestionVersion })) };
    if (pendingId || notificationId) return db.transaction(async (tx) => {
      const userId = userIdOf(req);
      // 대기 건 없이 이력에서 바로 등록하면 원본 알림의 대기 건을 찾거나 만들어 거래와 잇는다.
      const id = pendingId ?? await registrationForNotification(tx, config, userId, notificationId!, input);
      // 원본 이력이 이미 정리되었으면 이을 대상이 없으므로 기록만 남긴다.
      if (!id) return toDto(await insertTransaction(tx, me, values, clientId));
      // 같은 알림을 PC와 휴대폰에서 동시에 처리해도 거래는 하나만 만든다.
      const [pending] = await tx.select({ registration: notifyRegistrations }).from(notifyRegistrations)
        .innerJoin(notifyDevices, eq(notifyDevices.id, notifyRegistrations.deviceId))
        .where(and(eq(notifyRegistrations.id, id), eq(notifyDevices.userId, userId)))
        .for("update", { of: notifyRegistrations });
      if (!pending) throw new HttpError(404, "대기 건을 찾을 수 없습니다.");
      const r = pending.registration;
      if (r.status === "registered" && r.transactionId) {
        const [saved] = await tx.select().from(transactions).where(and(eq(transactions.id, r.transactionId), eq(transactions.householdId, me.householdId)));
        // 이력에서 다시 등록할 때는 같은 요청의 재전송만 받아 준다. 이미 만든 기록을 새 기록처럼 보이지 않게 한다.
        if (saved && (pendingId || saved.id === clientId)) return toDto(saved);
        if (saved) throw new HttpError(409, "이미 기록한 알림입니다. 입출기록에서 확인해 주세요.");
      }
      // 이력에서는 제외했거나 기록을 지운 알림도 다시 등록할 수 있다.
      if (pendingId && r.status !== "pending") throw new HttpError(409, "이미 처리된 알림입니다. 대기 목록을 새로 확인해 주세요.");
      if (isCancelType(r.txType) && input.kind === "expense") throw new HttpError(400, "취소 알림은 지출로 기록할 수 없습니다. 원래 기록을 고치거나 지워 주세요.");
      const saved = await insertTransaction(tx, me, values, pendingId ? undefined : clientId);
      await tx.update(notifyRegistrations).set({ status: "registered", transactionId: saved.id, excludeReason: null }).where(eq(notifyRegistrations.id, id));
      return toDto(saved);
    });
    return toDto(await insertTransaction(db, me, values, clientId));
  });

  async function insertTransaction(executor: Pick<Db, "insert">, me: MemberRow, input: TransactionInput & SuggestionFeedback, clientId?: string) {
    const values = { ...input, householdId: me.householdId, memberId: me.id };
    const [row] = clientId
      ? await executor.insert(transactions).values({ ...values, id: clientId }).onConflictDoUpdate({
        // 첫 요청이 저장된 뒤 내용을 고쳐 다시 보냈다면 마지막 내용을 남긴다. 다른 구성원의 기록은 건드리지 않는다.
        target: transactions.id,
        set: input,
        setWhere: and(eq(transactions.householdId, me.householdId), eq(transactions.memberId, me.id)),
      }).returning()
      : await executor.insert(transactions).values(values).returning();
    if (!row) throw new HttpError(409, "저장하지 못했습니다. 화면을 새로 열고 다시 시도해 주세요.");
    return row;
  }

  app.patch<{ Params: { id: string } }>("/api/transactions/:id", async (req) => {
    const me = await requireMember(db, req);
    await ownedTransaction(me, req.params.id);
    const input = parse(transactionInputSchema, req.body);
    await assertRefs(me, input);
    const [row] = await db.update(transactions).set(input).where(eq(transactions.id, req.params.id)).returning();
    return toDto(row!);
  });

  app.delete<{ Params: { id: string } }>("/api/transactions/:id", async (req) => {
    const me = await requireMember(db, req);
    await ownedTransaction(me, req.params.id);
    await db.delete(transactions).where(eq(transactions.id, req.params.id));
    return { ok: true };
  });

  // 지출수단과 분류는 모든 구성원이 관리한다. 기록에서 쓰인 항목은 지우지 않고 보관하여 과거 내역을 지킨다.

  /** 입력값을 저장할 컬럼으로 바꾼다. 현금은 카드 속성을 비운다. */
  async function methodValues(me: MemberRow, input: PaymentMethodInput) {
    if (input.holderMemberId) {
      const [holder] = await db.select().from(householdMembers).where(and(eq(householdMembers.id, input.holderMemberId), eq(householdMembers.householdId, me.householdId)));
      if (!holder) throw new HttpError(400, "명의자를 다시 선택해 주세요.");
    }
    const card = input.type === "card";
    return {
      type: input.type,
      name: paymentMethodLabel(input),
      archivedAt: input.active ? null : new Date(),
      issuer: card ? input.issuer : null,
      cardKind: card ? input.cardKind : null,
      last4: card ? input.last4 : null,
      cycleStartOffset: card ? input.cycleStartOffset : null,
      cycleStartDay: card ? input.cycleStartDay : null,
      cycleEndOffset: card ? input.cycleEndOffset : null,
      cycleEndDay: card ? input.cycleEndDay : null,
      paymentDay: card ? input.paymentDay : null,
      holderMemberId: card ? input.holderMemberId : null,
      holderName: card ? input.holderName || null : null,
      monthlyTargetAmount: card ? input.monthlyTargetAmount : null,
      targetExcludedCounterparties: card ? input.targetExcludedCounterparties : [],
      benefits: card ? input.benefits : null,
    };
  }

  // 카드 혜택 화면과 같은 기준으로 승인월의 실적을 집계한다. 할부 회차와 카드 청구 기간은 사용하지 않는다.
  app.post<{ Params: { id: string } }>("/api/payment-methods/:id/target-status", async (req) => {
    const me = await requireMember(db, req);
    const input = parse(z.object({
      amount: z.number().int().positive().max(10_000_000_000),
      occurredAt: z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])-\d{2}T\d{2}:\d{2}$/),
      counterparty: z.string().trim().max(60).nullable(),
    }), req.body);
    const [method] = await db.select().from(paymentMethods).where(and(eq(paymentMethods.id, req.params.id), eq(paymentMethods.householdId, me.householdId)));
    if (!method) throw new HttpError(404, "지출수단을 찾을 수 없습니다.");
    const target = method.monthlyTargetAmount;
    if (method.type !== "card" || target === null) return { message: null };
    const month = input.occurredAt.slice(0, 7) as YearMonth;
    const range = performanceRange(month);
    const [rows, cats, suggested] = await Promise.all([
      db.select().from(transactions).where(and(
        eq(transactions.householdId, me.householdId), eq(transactions.paymentMethodId, method.id), eq(transactions.kind, "expense"),
        gte(transactions.occurredAt, `${range.start}T00:00`), lte(transactions.occurredAt, `${range.end}T23:59:59.999999`),
      )),
      db.select().from(categories).where(eq(categories.householdId, me.householdId)),
      input.counterparty ? suggestFor(me.householdId, { kind: "expense", counterparty: input.counterparty, amount: input.amount }) : null,
    ]);
    // 아직 저장하지 않은 결제라 분류는 추천으로 채운다. 추천이 없으면 거래처 이름만으로 실적 제외를 판단한다.
    const pending: Transaction = {
      id: "pending", kind: "expense", memberId: me.id, paymentMethodId: method.id, counterparty: input.counterparty ?? "", memo: null, amount: input.amount, installmentMonths: 1,
      categoryId: suggested?.categoryId ?? "", occurredAt: input.occurredAt,
    };
    const { current: spent, counted } = cardPerformance({ ...method, archived: !!method.archivedAt }, [...rows.map(toDto), pending], month, cats.map((c) => ({ ...c, archived: !!c.archivedAt })));
    if (!counted.includes(pending)) return { message: null };
    return { target, spent, message: spent >= target ? `월 목표 금액을 초과했어요. ${method.name} ${month} 실적 ${spent.toLocaleString("ko-KR")}원 / 목표 ${target.toLocaleString("ko-KR")}원 (이번 지출 포함)` : null };
  });

  async function activeMethodCount(householdId: string) {
    const [row] = await db.select({ n: count() }).from(paymentMethods).where(and(eq(paymentMethods.householdId, householdId), isNull(paymentMethods.archivedAt)));
    return row!.n;
  }

  app.post("/api/payment-methods", async (req) => {
    const me = await requireMember(db, req);
    const input = parse(paymentMethodInputSchema, req.body);
    const [{ n }] = (await db.select({ n: count() }).from(paymentMethods).where(eq(paymentMethods.householdId, me.householdId))) as [{ n: number }];
    const [row] = await db.insert(paymentMethods).values({ ...(await methodValues(me, input)), householdId: me.householdId, sortOrder: n }).returning();
    return { id: row!.id };
  });

  app.put<{ Params: { id: string } }>("/api/payment-methods/:id", async (req) => {
    const me = await requireMember(db, req);
    const input = parse(paymentMethodInputSchema, req.body);
    const where = and(eq(paymentMethods.id, req.params.id), eq(paymentMethods.householdId, me.householdId));
    const [current] = await db.select().from(paymentMethods).where(where);
    if (!current) throw new HttpError(404, "지출수단을 찾을 수 없습니다.");
    if (current.type !== input.type) throw new HttpError(400, "지출수단 유형은 바꿀 수 없습니다.");
    if (!input.active && !current.archivedAt && (await activeMethodCount(me.householdId)) <= 1) throw new HttpError(400, "사용 중인 지출수단이 최소 하나는 있어야 합니다.");
    await db.update(paymentMethods).set(await methodValues(me, input)).where(where);
    return { ok: true };
  });

  app.delete<{ Params: { id: string } }>("/api/payment-methods/:id", async (req) => {
    const me = await requireMember(db, req);
    const where = and(eq(paymentMethods.id, req.params.id), eq(paymentMethods.householdId, me.householdId));
    const [target] = await db.select().from(paymentMethods).where(where);
    if (!target) throw new HttpError(404, "지출수단을 찾을 수 없습니다.");
    if (!target.archivedAt && (await activeMethodCount(me.householdId)) <= 1) throw new HttpError(400, "사용 중인 지출수단이 최소 하나는 있어야 합니다.");
    const [used] = await db.select({ n: count() }).from(transactions).where(or(eq(transactions.paymentMethodId, req.params.id), eq(transactions.settlementMethodId, req.params.id)));
    const [fixed] = await db.select({ n: count() }).from(recurringExpenses).where(eq(recurringExpenses.paymentMethodId, req.params.id));
    if (used!.n + fixed!.n > 0) {
      await db.update(paymentMethods).set({ archivedAt: new Date() }).where(where);
      return { archived: true };
    }
    await db.delete(paymentMethods).where(where);
    return { archived: false };
  });

  app.put("/api/payment-methods/order", async (req) => {
    const me = await requireMember(db, req);
    const { ids } = parse(reorderSchema, req.body);
    await db.transaction(async (tx) => {
      for (const [i, id] of ids.entries()) {
        await tx.update(paymentMethods).set({ sortOrder: i }).where(and(eq(paymentMethods.id, id), eq(paymentMethods.householdId, me.householdId)));
      }
    });
    return { ok: true };
  });

  app.post("/api/categories", async (req) => {
    const me = await requireMember(db, req);
    const input = parse(categoryInputSchema, req.body);
    if (input.parentId) {
      const [parent] = await db.select().from(categories).where(and(eq(categories.id, input.parentId), eq(categories.householdId, me.householdId)));
      if (!parent || parent.parentId || parent.kind !== input.kind) throw new HttpError(400, "대분류를 다시 선택해 주세요.");
    }
    const siblings = input.parentId ? eq(categories.parentId, input.parentId) : and(isNull(categories.parentId), eq(categories.kind, input.kind));
    const [{ n }] = (await db.select({ n: count() }).from(categories).where(and(eq(categories.householdId, me.householdId), siblings))) as [{ n: number }];
    const [row] = await db.insert(categories).values({ ...input, householdId: me.householdId, sortOrder: n }).returning();
    return { id: row!.id };
  });

  app.patch<{ Params: { id: string } }>("/api/categories/:id", async (req) => {
    const me = await requireMember(db, req);
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(40) }), req.body);
    await db.update(categories).set({ name }).where(and(eq(categories.id, req.params.id), eq(categories.householdId, me.householdId)));
    return { ok: true };
  });

  /** 대분류를 지우면 소분류도 함께 정리한다. 쓰인 분류는 보관 처리한다. */
  app.delete<{ Params: { id: string } }>("/api/categories/:id", async (req) => {
    const me = await requireMember(db, req);
    const [target] = await db.select().from(categories).where(and(eq(categories.id, req.params.id), eq(categories.householdId, me.householdId)));
    if (!target) throw new HttpError(404, "분류를 찾을 수 없습니다.");
    const ids = target.parentId ? [target.id] : [target.id, ...(await db.select({ id: categories.id }).from(categories).where(eq(categories.parentId, target.id))).map((c) => c.id)];
    let archived = false;
    await db.transaction(async (tx) => {
      // 자식부터 지워야 parent_id 참조가 끊기지 않는다.
      for (const id of [...ids].reverse()) {
        const [used] = await tx.select({ n: count() }).from(transactions).where(eq(transactions.categoryId, id));
        const [fixed] = await tx.select({ n: count() }).from(recurringExpenses).where(eq(recurringExpenses.categoryId, id));
        const [children] = await tx.select({ n: count() }).from(categories).where(eq(categories.parentId, id));
        if (used!.n > 0 || fixed!.n > 0 || children!.n > 0) {
          await tx.update(categories).set({ archivedAt: new Date() }).where(eq(categories.id, id));
          archived = true;
        } else {
          await tx.delete(categories).where(eq(categories.id, id));
        }
      }
    });
    return { archived };
  });

  app.put("/api/categories/order", async (req) => {
    const me = await requireMember(db, req);
    const { ids } = parse(reorderSchema, req.body);
    await db.transaction(async (tx) => {
      for (const [i, id] of ids.entries()) {
        await tx.update(categories).set({ sortOrder: i }).where(and(eq(categories.id, id), eq(categories.householdId, me.householdId)));
      }
    });
    return { ok: true };
  });
}

