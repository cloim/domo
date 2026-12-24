import type { YearMonth } from "@domo/core";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { budgets, categories } from "../db/schema.ts";
import { HttpError, parse, requireMember } from "../http.ts";

const monthSchema = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/).transform((m) => m as YearMonth);
const uuid = z.string().uuid();

export async function budgetRoutes(app: FastifyInstance, { db }: { db: Db }) {
  app.get("/api/budgets", async (req) => {
    const me = await requireMember(db, req);
    const { month } = parse(z.object({ month: monthSchema }), req.query);
    return db.select().from(budgets).where(and(eq(budgets.householdId, me.householdId), eq(budgets.month, month)));
  });

  app.put("/api/budgets", async (req) => {
    const me = await requireMember(db, req);
    const input = parse(z.object({ month: monthSchema, categoryId: uuid, amount: z.number().int().min(0).max(10_000_000_000) }), req.body);
    const [cat] = await db.select().from(categories).where(and(eq(categories.id, input.categoryId), eq(categories.householdId, me.householdId)));
    if (!cat || cat.kind !== "expense" || cat.parentId || cat.archivedAt) throw new HttpError(400, "사용 중인 지출 대분류를 선택해 주세요.");
    const where = and(eq(budgets.householdId, me.householdId), eq(budgets.month, input.month), eq(budgets.categoryId, input.categoryId));
    if (!input.amount) await db.delete(budgets).where(where);
    else await db.insert(budgets).values({ ...input, householdId: me.householdId }).onConflictDoUpdate({ target: [budgets.householdId, budgets.month, budgets.categoryId], set: { amount: input.amount } });
    return { ok: true };
  });
}
