import { categoryModelModes } from "@domo/core";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { MAX_MODEL_BYTES, readModelPayload, type CategoryModelStore } from "../category-models.ts";
import type { Db } from "../db/client.ts";
import { categories, categoryModels } from "../db/schema.ts";
import { HttpError, parse, requireMember, requireOwner } from "../http.ts";

const modeParam = z.object({ mode: z.enum(categoryModelModes) });
const summary = { mode: categoryModels.mode, version: categoryModels.version, trainedAt: categoryModels.trainedAt, metrics: categoryModels.metrics, bytes: sql<number>`OCTET_LENGTH(${categoryModels.payload})`, updatedAt: categoryModels.updatedAt };

/** 가계별 분류 모델 관리. 구성원은 요약만 보고, 올리기와 지우기는 대표자만 한다. 모델 내용은 돌려주지 않는다. */
export async function categoryModelRoutes(app: FastifyInstance, { db, models }: { db: Db; models: CategoryModelStore }) {
  // 이 경로들에서만 gzip 본문을 받는다.
  app.addContentTypeParser("application/gzip", { parseAs: "buffer", bodyLimit: MAX_MODEL_BYTES }, (_req, body, done) => done(null, body));

  app.get("/api/category-models", async (req) => {
    const me = await requireMember(db, req);
    return db.select(summary).from(categoryModels).where(eq(categoryModels.householdId, me.householdId)).orderBy(categoryModels.mode);
  });

  app.put("/api/category-models/:mode", { bodyLimit: MAX_MODEL_BYTES, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req) => {
    const me = await requireMember(db, req);
    requireOwner(me);
    const { mode } = parse(modeParam, req.params);
    if (!Buffer.isBuffer(req.body)) throw new HttpError(415, "gzip 으로 줄인 모델 파일을 올려 주세요.");
    const payload = req.body;
    const artifact = await readModelPayload(payload).catch(() => { throw new HttpError(400, "모델 파일의 형식이 올바르지 않습니다."); });
    if (artifact.mode !== mode) throw new HttpError(400, "모델의 종류가 주소와 다릅니다.");
    const known = await db.select({ id: categories.id }).from(categories).where(and(eq(categories.householdId, me.householdId), inArray(categories.id, artifact.classes)));
    if (known.length !== artifact.classes.length) throw new HttpError(400, "이 가계의 분류로 학습한 모델이 아닙니다. 다시 학습해 주세요.");
    const values = { version: artifact.version, trainedAt: new Date(artifact.trainedAt), metrics: artifact.metrics, payload, updatedAt: new Date() };
    const [row] = await db.insert(categoryModels).values({ householdId: me.householdId, mode, ...values })
      .onConflictDoUpdate({ target: [categoryModels.householdId, categoryModels.mode], set: values }).returning(summary);
    models.invalidate(me.householdId, mode);
    return row;
  });

  app.delete("/api/category-models/:mode", async (req) => {
    const me = await requireMember(db, req);
    requireOwner(me);
    const { mode } = parse(modeParam, req.params);
    await db.delete(categoryModels).where(and(eq(categoryModels.householdId, me.householdId), eq(categoryModels.mode, mode)));
    models.invalidate(me.householdId, mode);
    return { ok: true };
  });
}
