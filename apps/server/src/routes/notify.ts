import { isCancelType, NOTIFY_KEEP_DAYS, normalizeNewlines, notifyAppsSchema, notifyDeviceConfigSchema, notifyExcludeSchema, notifyUploadSchema, notifyRegistrationsSchema, type NotifyTarget } from "@domo/core";
import { and, count, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { notifyDevices, notifyNotifications, notifyRegistrations, transactions } from "../db/schema.ts";
import { HttpError, parse, userIdOf } from "../http.ts";
import { detectRegistration, eventKeyOf, lockRegistrations, methodsForHints, readPrefill, saveRegistration } from "../notify-registrations.ts";
import { decryptSecret, encryptSecret } from "../secret.ts";

/** 30일 지난 알림 이력을 지운다. 서버의 주기 작업에서 부른다. */
export async function pruneNotifyHistory(db: Db) {
  await db.delete(notifyNotifications).where(lt(notifyNotifications.postedAt, new Date(Date.now() - NOTIFY_KEEP_DAYS * 86_400_000)));
}

const idParam = z.object({ id: z.string().uuid() });

export async function notifyRoutes(app: FastifyInstance, { db, config }: { db: Db; config: Config }) {
  /** 내 계정의 기기만 다룬다. */
  async function myDevice(req: FastifyRequest) {
    const { id } = parse(idParam, req.params);
    const [device] = await db.select().from(notifyDevices).where(and(eq(notifyDevices.id, id), eq(notifyDevices.userId, userIdOf(req))));
    if (!device) throw new HttpError(404, "기기를 찾을 수 없습니다. 휴대폰 앱을 한 번 열어 주세요.");
    return device;
  }

  /** 휴대폰이 앱을 열 때 자기를 등록한다. 다른 계정의 기기 ID는 받지 않는다. */
  app.put("/api/notify/devices/:id", async (req) => {
    const { id } = parse(idParam, req.params);
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(100) }), req.body);
    const userId = userIdOf(req);
    const [existing] = await db.select().from(notifyDevices).where(eq(notifyDevices.id, id));
    if (existing && existing.userId !== userId) throw new HttpError(409, "다른 계정에 등록된 기기입니다. 앱을 다시 설치해 주세요.");
    const [row] = await db
      .insert(notifyDevices)
      .values({ id, userId, name })
      .onConflictDoUpdate({ target: notifyDevices.id, set: { name, lastSeenAt: new Date() } })
      .returning({ configVersion: notifyDevices.configVersion });
    return { configVersion: row!.configVersion };
  });

  app.get("/api/notify/devices", async (req) => {
    const rows = await db.select().from(notifyDevices).where(eq(notifyDevices.userId, userIdOf(req))).orderBy(desc(notifyDevices.lastSeenAt));
    return rows.map((d) => ({
      id: d.id,
      name: d.name,
      lastSeenAt: d.lastSeenAt,
      configVersion: d.configVersion,
      targetCount: (d.targets as unknown[]).length,
      templateCount: (d.templates as unknown[]).length,
    }));
  });

  app.get("/api/notify/devices/:id/config", async (req) => {
    const device = await myDevice(req);
    return { targets: device.targets, templates: device.templates, version: device.configVersion };
  });

  /** 대상 앱과 템플릿 사본을 바꾸고 버전을 올린다. 마지막 저장이 이긴다. */
  app.put("/api/notify/devices/:id/config", async (req) => {
    const device = await myDevice(req);
    const input = parse(notifyDeviceConfigSchema, req.body);
    const [row] = await db
      .update(notifyDevices)
      .set({ targets: input.targets, templates: input.templates, configVersion: sql`${notifyDevices.configVersion} + 1` })
      .where(eq(notifyDevices.id, device.id))
      .returning({ version: notifyDevices.configVersion });
    return { version: row!.version };
  });

  app.put("/api/notify/devices/:id/apps", async (req) => {
    const device = await myDevice(req);
    const { apps } = parse(notifyAppsSchema, req.body);
    await db.update(notifyDevices).set({ apps }).where(eq(notifyDevices.id, device.id));
    return { ok: true };
  });

  app.get("/api/notify/devices/:id/apps", async (req) => (await myDevice(req)).apps);

  // 재전송해도 처리 상태와 수신 당시 추출값을 유지한다.
  app.post("/api/notify/devices/:id/registrations", async (req) => {
    const device = await myDevice(req);
    const { items } = parse(notifyRegistrationsSchema, req.body);
    const states = await db.transaction(async (tx) => {
      await lockRegistrations(tx, device.userId);
      const results = [];
      for (const { eventKey, packageName, postedAt, prefill } of items) {
        const status = await saveRegistration(tx, config, device.userId, { deviceId: device.id, eventKey, packageName, postedAt: new Date(postedAt), prefill, detectionSource: "template", txType: prefill.kind });
        results.push({ eventKey, status });
      }
      return results;
    });
    return { states };
  });

  app.get("/api/notify/registrations", async (req) => {
    const rows = await db.select({ registration: notifyRegistrations, deviceName: notifyDevices.name })
      .from(notifyRegistrations).innerJoin(notifyDevices, eq(notifyDevices.id, notifyRegistrations.deviceId))
      .where(and(eq(notifyDevices.userId, userIdOf(req)), eq(notifyRegistrations.status, "pending")))
      .orderBy(desc(notifyRegistrations.postedAt), desc(notifyRegistrations.id));
    // 묶음 가운데 이미 기록한 건이 있으면 남은 알림을 또 기록하지 않게 알려 준다. 제외한 건은 세지 않는다.
    const groupIds = [...new Set(rows.flatMap(({ registration: r }) => r.duplicateGroupId ?? []))];
    const groups = new Map(groupIds.length ? (await db
      .select({ id: notifyRegistrations.duplicateGroupId, total: count(), registered: sql<number>`COUNT(${notifyRegistrations.transactionId})::INT` })
      .from(notifyRegistrations).innerJoin(notifyDevices, eq(notifyDevices.id, notifyRegistrations.deviceId))
      .where(and(eq(notifyDevices.userId, userIdOf(req)), inArray(notifyRegistrations.duplicateGroupId, groupIds), ne(notifyRegistrations.status, "excluded")))
      .groupBy(notifyRegistrations.duplicateGroupId)).map((g) => [g.id, g]) : []);
    return rows.map(({ registration: r, deviceName }) => {
      const group = groups.get(r.duplicateGroupId);
      const duplicate = !!group && group.total > 1;
      return { id: r.id, deviceId: r.deviceId, eventKey: r.eventKey, deviceName, packageName: r.packageName, postedAt: r.postedAt.getTime(), prefill: readPrefill(config, r),
        detectionSource: r.detectionSource, txType: r.txType, isCancel: isCancelType(r.txType),
        duplicateGroupId: duplicate ? r.duplicateGroupId : null, duplicateRegistered: duplicate && group.registered > 0 };
    });
  });

  app.post("/api/notify/registrations/exclude", async (req) => {
    const { id, reason } = parse(notifyExcludeSchema, req.body);
    const [owned] = await db.select({ id: notifyRegistrations.id }).from(notifyRegistrations)
      .innerJoin(notifyDevices, eq(notifyDevices.id, notifyRegistrations.deviceId))
      .where(and(eq(notifyRegistrations.id, id), eq(notifyDevices.userId, userIdOf(req))));
    if (!owned) throw new HttpError(404, "대기 건을 찾을 수 없습니다.");
    const [row] = await db.update(notifyRegistrations).set({ status: "excluded", excludeReason: reason ?? null })
      .where(and(eq(notifyRegistrations.id, id), eq(notifyRegistrations.status, "pending"))).returning();
    if (!row) throw new HttpError(409, "이미 처리된 알림입니다. 대기 목록을 새로 확인해 주세요.");
    return { ok: true };
  });

  /** 휴대폰의 알림 감시 서비스가 받은 알림을 올린다. 응답의 configVersion 으로 PC에서 바뀐 설정을 알아챈다. */
  app.post("/api/notify/devices/:id/notifications", async (req) => {
    const device = await myDevice(req);
    const { items } = parse(notifyUploadSchema, req.body);
    const keepFrom = Date.now() - NOTIFY_KEEP_DAYS * 86_400_000;
    const fresh = items.filter((i) => i.postedAt >= keepFrom);
    // 대상 앱에서 뺀 앱의 밀린 알림은 이력에만 남긴다. 아직 설정이 올라오지 않았으면 휴대폰이 고른 대로 받는다.
    const targets = device.targets as NotifyTarget[];
    const isTarget = (pkg: string) => device.configVersion === 0 || targets.some((t) => t.packageName === pkg && t.enabled);
    await db.transaction(async (tx) => {
      const unmatched = fresh.some((i) => i.matchedTemplateId === null);
      if (unmatched) await lockRegistrations(tx, device.userId);
      const methods = unmatched ? await methodsForHints(tx, device.userId) : [];
      for (const i of fresh) {
        const rawText = i.rawText !== undefined && i.rawText !== null ? normalizeNewlines(i.rawText) : (i.rawText ?? null);
        const bigText = i.bigText !== undefined && i.bigText !== null ? normalizeNewlines(i.bigText) : (i.bigText ?? null);
        const values = {
            deviceId: device.id,
            localId: i.localId,
            packageName: i.packageName,
            titleEnc: encryptSecret(config, normalizeNewlines(i.title)),
            textEnc: encryptSecret(config, normalizeNewlines(i.text)),
            postedAt: new Date(i.postedAt),
            matchedTemplateId: i.matchedTemplateId,
            eventKey: i.eventKey ?? null,
            revision: i.revision,
            fieldsEnc: i.rawText !== undefined || i.bigText !== undefined ? encryptSecret(config, JSON.stringify({ rawText, bigText, notificationKey: i.notificationKey ?? null, eventAt: i.eventAt ?? null })) : null,
        };
        const saved = !i.eventKey ? await tx.insert(notifyNotifications).values(values).onConflictDoNothing().returning({ id: notifyNotifications.id })
        : await tx.insert(notifyNotifications).values(values).onConflictDoUpdate({
          target: [notifyNotifications.deviceId, notifyNotifications.eventKey],
          set: { titleEnc: values.titleEnc, textEnc: values.textEnc, fieldsEnc: values.fieldsEnc, matchedTemplateId: values.matchedTemplateId, revision: i.revision },
          setWhere: sql`${notifyNotifications.revision} <= ${i.revision}`,
        }).returning({ id: notifyNotifications.id });
        // 사용자 템플릿이 먼저다. 템플릿에 맞지 않은 새 알림만 자동으로 읽고, 늦게 온 옛 내용은 건너뛴다.
        if (!saved.length || i.matchedTemplateId !== null || !isTarget(i.packageName)) continue;
        const found = detectRegistration(i, methods);
        if (found) await saveRegistration(tx, config, device.userId, { deviceId: device.id, eventKey: eventKeyOf(i), packageName: i.packageName, postedAt: values.postedAt, detectionSource: "heuristic", ...found });
      }
    });
    await db.update(notifyDevices).set({ lastSeenAt: new Date() }).where(eq(notifyDevices.id, device.id));
    return { accepted: items.length, configVersion: device.configVersion };
  });

  app.get("/api/notify/devices/:id/notifications", async (req) => {
    const device = await myDevice(req);
    const q = parse(z.object({ packageName: z.string().max(200).optional(), limit: z.coerce.number().int().min(1).max(500).default(100) }), req.query);
    const where = q.packageName ? and(eq(notifyNotifications.deviceId, device.id), eq(notifyNotifications.packageName, q.packageName)) : eq(notifyNotifications.deviceId, device.id);
    const rows = await db.select().from(notifyNotifications).where(where).orderBy(desc(notifyNotifications.postedAt)).limit(q.limit);
    const states = new Map(rows.length ? (await db
      .select({ eventKey: notifyRegistrations.eventKey, status: notifyRegistrations.status, transactionId: transactions.id, occurredAt: transactions.occurredAt })
      .from(notifyRegistrations).leftJoin(transactions, eq(transactions.id, notifyRegistrations.transactionId))
      .where(and(eq(notifyRegistrations.deviceId, device.id), inArray(notifyRegistrations.eventKey, rows.map(eventKeyOf))))).map(({ eventKey, ...s }) => [eventKey, { ...s, occurredAt: s.occurredAt?.slice(0, 10) ?? null }]) : []);
    return rows.map((r) => {
      const fields = r.fieldsEnc ? JSON.parse(decryptSecret(config, r.fieldsEnc)) : { rawText: null, bigText: null, notificationKey: null, eventAt: null };
      return {
        id: r.localId,
        packageName: r.packageName,
        title: normalizeNewlines(decryptSecret(config, r.titleEnc)),
        text: normalizeNewlines(decryptSecret(config, r.textEnc)),
        postedAt: r.postedAt.getTime(),
        matchedTemplateId: r.matchedTemplateId,
        eventKey: r.eventKey,
        registration: states.get(eventKeyOf(r)) ?? null,
        ...fields,
        rawText: fields.rawText !== undefined && fields.rawText !== null ? normalizeNewlines(fields.rawText) : fields.rawText,
        bigText: fields.bigText !== undefined && fields.bigText !== null ? normalizeNewlines(fields.bigText) : fields.bigText,
      };
    });
  });

  app.delete("/api/notify/devices/:id/notifications", async (req) => {
    const device = await myDevice(req);
    const { packageName } = parse(z.object({ packageName: z.string().min(1).max(200) }), req.query);
    await db.delete(notifyNotifications).where(and(eq(notifyNotifications.deviceId, device.id), eq(notifyNotifications.packageName, packageName)));
    return { ok: true };
  });
}
