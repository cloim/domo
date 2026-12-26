import { createHash } from "node:crypto";
import {
  detectNotification, findDuplicate, isCancelType, matchPaymentHint, nowLocalDateTime, NOTIFY_DUPLICATE_WINDOW_MS,
  type NotifyDetectionSource, type NotifyRegistrationPrefill, type NotifyTxType, type TransactionInput,
} from "@domo/core";
import { and, eq, gte, lte, ne, sql } from "drizzle-orm";
import { z } from "zod";
import type { Config } from "./config.ts";
import type { Db } from "./db/client.ts";
import { householdMembers, notifyDevices, notifyNotifications, notifyRegistrations, paymentMethods } from "./db/schema.ts";
import { decryptSecret, encryptSecret } from "./secret.ts";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type RegistrationRow = typeof notifyRegistrations.$inferSelect;

/** 알림 이력의 한 건. "기기 ID:기기 안의 알림 번호" */
export const notificationIdSchema = z.string().regex(/^[0-9a-f-]{36}:\d{1,15}$/i, "알림 번호를 다시 확인해 주세요.");

/** 이벤트 키가 없는 이전 버전 앱의 알림은 기기 안의 번호로 만든다. 다시 올려도 같은 값이다. */
export const eventKeyOf = (n: { eventKey?: string | null; localId: number }) => n.eventKey ?? createHash("sha256").update(`local:${n.localId}`).digest("hex");

export const readPrefill = (config: Config, row: Pick<RegistrationRow, "prefillEnc">) => JSON.parse(decryptSecret(config, row.prefillEnc)) as NotifyRegistrationPrefill;

/** 한 사용자의 여러 기기와 요청이 동시에 올려도 대기 건과 중복 묶음이 하나씩만 생기게 한다. */
export const lockRegistrations = (tx: Tx, userId: string) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`notify:${userId}`}))`);

export interface NewRegistration {
  deviceId: string;
  eventKey: string;
  packageName: string;
  postedAt: Date;
  prefill: NotifyRegistrationPrefill;
  detectionSource: NotifyDetectionSource;
  txType: NotifyTxType;
}

/**
 * 대기 건을 만든다. 같은 알림이 다시 와도 하나만 두고 이미 처리한 건은 건드리지 않는다.
 * 자동 인식한 대기 건은 사용자 템플릿이 맞거나 알림 내용이 바뀌면 아직 처리하지 않은 동안만 새 값으로 고친다.
 * 부르기 전에 lockRegistrations 로 잠가야 한다.
 */
export async function saveRegistration(tx: Tx, config: Config, userId: string, item: NewRegistration): Promise<RegistrationRow["status"]> {
  const id = `${item.deviceId}:${item.eventKey}`;
  const [existing] = await tx.select().from(notifyRegistrations).where(eq(notifyRegistrations.id, id));
  const { prefill, ...columns } = item;
  if (existing && (existing.status !== "pending" || existing.detectionSource !== "heuristic")) return existing.status;
  if (existing && item.detectionSource === "heuristic" && existing.txType === item.txType && JSON.stringify(readPrefill(config, existing)) === JSON.stringify(prefill)) return existing.status;

  const nearby = (await tx.select({ row: notifyRegistrations }).from(notifyRegistrations)
    .innerJoin(notifyDevices, eq(notifyDevices.id, notifyRegistrations.deviceId))
    .where(and(eq(notifyDevices.userId, userId), ne(notifyRegistrations.id, id),
      gte(notifyRegistrations.postedAt, new Date(item.postedAt.getTime() - NOTIFY_DUPLICATE_WINDOW_MS)), lte(notifyRegistrations.postedAt, new Date(item.postedAt.getTime() + NOTIFY_DUPLICATE_WINDOW_MS)))))
    .map(({ row }) => {
      const { amount, kind } = readPrefill(config, row);
      return { id: row.id, packageName: row.packageName, postedAt: row.postedAt.getTime(), duplicateGroupId: row.duplicateGroupId, isCancel: isCancelType(row.txType), amount, kind };
    });
  const twin = findDuplicate({ id, packageName: item.packageName, postedAt: item.postedAt.getTime(), kind: prefill.kind, amount: prefill.amount, isCancel: isCancelType(item.txType) }, nearby);
  const duplicateGroupId = twin ? (twin.duplicateGroupId ?? twin.id) : null;
  if (twin && !twin.duplicateGroupId) await tx.update(notifyRegistrations).set({ duplicateGroupId }).where(eq(notifyRegistrations.id, twin.id));

  const values = { ...columns, duplicateGroupId, prefillEnc: encryptSecret(config, JSON.stringify(prefill)) };
  if (existing) await tx.update(notifyRegistrations).set(values).where(eq(notifyRegistrations.id, id));
  else await tx.insert(notifyRegistrations).values({ id, ...values });
  return "pending";
}

type HintMethod = Parameters<typeof matchPaymentHint>[1][number];

/** 알림에 적힌 카드로 지출수단을 채울 때 쓴다. 가계가 없으면 비어 있다. */
export async function methodsForHints(tx: Tx, userId: string): Promise<HintMethod[]> {
  const rows = await tx.select({ id: paymentMethods.id, issuer: paymentMethods.issuer, last4: paymentMethods.last4, archivedAt: paymentMethods.archivedAt })
    .from(paymentMethods).innerJoin(householdMembers, eq(householdMembers.householdId, paymentMethods.householdId)).where(eq(householdMembers.userId, userId));
  return rows.map(({ archivedAt, ...m }) => ({ ...m, archived: !!archivedAt }));
}

/** 템플릿에 맞지 않은 알림에서 등록할 만한 거래나 취소를 찾는다. 없거나 원화 금액이 없으면 null */
export function detectRegistration(n: { title: string; text: string; postedAt: number }, methods: HintMethod[]): Pick<NewRegistration, "prefill" | "txType"> | null {
  const d = detectNotification(n.title, n.text, nowLocalDateTime(new Date(n.postedAt)));
  if (!d?.shouldRegister || d.amount === null) return null;
  return {
    txType: d.txType,
    prefill: {
      kind: d.kind, amount: d.amount, counterparty: d.counterparty, memo: d.foreignAmount, occurredAt: d.occurredAt,
      paymentMethodId: d.kind === "expense" ? (matchPaymentHint(d.paymentHint, methods)?.id ?? null) : null,
      categoryId: null, templateId: null, ...(d.installmentMonths > 1 && d.installmentMonths <= 36 ? { installmentMonths: d.installmentMonths } : {}),
    },
  };
}

/**
 * 이력에서 등록하는 알림의 대기 건 id. 대기 건이 없던 알림이면 새로 만든다.
 * 본인 기기의 알림이 아니거나 이력이 이미 정리되었으면 null
 */
export async function registrationForNotification(tx: Tx, config: Config, userId: string, notificationId: string, input: TransactionInput): Promise<string | null> {
  const [deviceId, localId] = notificationId.split(":") as [string, string];
  const [found] = await tx.select({ n: notifyNotifications }).from(notifyNotifications)
    .innerJoin(notifyDevices, eq(notifyDevices.id, notifyNotifications.deviceId))
    .where(and(eq(notifyNotifications.deviceId, deviceId), eq(notifyNotifications.localId, Number(localId)), eq(notifyDevices.userId, userId)));
  if (!found) return null;
  const { n } = found;
  await lockRegistrations(tx, userId);
  const detected = n.matchedTemplateId ? null : detectRegistration({ title: decryptSecret(config, n.titleEnc), text: decryptSecret(config, n.textEnc), postedAt: n.postedAt.getTime() }, []);
  const eventKey = eventKeyOf(n);
  const id = `${deviceId}:${eventKey}`;
  const [existing] = await tx.select({ id: notifyRegistrations.id }).from(notifyRegistrations).where(eq(notifyRegistrations.id, id));
  if (!existing) await saveRegistration(tx, config, userId, {
    deviceId, eventKey, packageName: n.packageName, postedAt: n.postedAt,
    detectionSource: detected?.prefill.amount === input.amount ? "heuristic" : "template", txType: input.kind,
    prefill: { kind: input.kind, amount: input.amount, counterparty: input.counterparty, memo: input.memo, occurredAt: input.occurredAt, paymentMethodId: input.paymentMethodId, categoryId: input.categoryId, templateId: n.matchedTemplateId },
  });
  return id;
}
