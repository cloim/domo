import { z } from "zod";
import { MAX_INSTALLMENT_MONTHS, transactionKinds } from "./schemas.ts";
import { NOTIFY_MATCH_FIELDS, NOTIFY_MAX_AMOUNT } from "./notifyTemplate.ts";

/** 기기별 알림 연동 설정. 기기와 서버가 같은 모양을 쓴다. */
export const notifyTargetSchema = z.object({
  packageName: z.string().min(1).max(200),
  label: z.string().max(200),
  enabled: z.boolean(),
  removeOriginal: z.boolean(),
});

export type NotifyTarget = z.infer<typeof notifyTargetSchema>;

export const notifyTemplateSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().max(100),
  packageName: z.string().max(200),
  kind: z.enum(transactionKinds),
  pattern: z.string().max(2000),
  paymentMethodId: z.string().uuid().nullable(),
  categoryId: z.string().uuid().nullable(),
  enabled: z.boolean(),
  sampleTitle: z.string().max(500),
  sampleText: z.string().max(4000),
  matchField: z.enum(NOTIFY_MATCH_FIELDS).optional(),
  sampleRawText: z.string().max(4000).nullable().optional(),
  sampleBigText: z.string().max(4000).nullable().optional(),
});

export const notifyDeviceConfigSchema = z.object({
  targets: z.array(notifyTargetSchema).max(200),
  templates: z.array(notifyTemplateSchema).max(500),
});
export type NotifyDeviceConfig = z.infer<typeof notifyDeviceConfigSchema>;

/** 알림을 받은 당시의 등록 값. 템플릿 변경과 이력 정리의 영향을 받지 않는다. */
export const notifyPrefillSchema = z.object({
  kind: z.enum(transactionKinds),
  amount: z.number().int().positive().max(NOTIFY_MAX_AMOUNT),
  counterparty: z.string().max(500).nullable(),
  memo: z.string().max(4000).nullable(),
  occurredAt: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
  paymentMethodId: z.string().uuid().nullable(),
  categoryId: z.string().uuid().nullable(),
  /** 등록 값을 만든 템플릿. 자동 인식한 알림에는 없다. */
  templateId: z.string().max(64).nullable().optional(),
  installmentMonths: z.number().int().min(1).max(MAX_INSTALLMENT_MONTHS).optional(),
});
export type NotifyRegistrationPrefill = z.infer<typeof notifyPrefillSchema>;
export const notifyRegistrationsSchema = z.object({
  items: z.array(z.object({
    eventKey: z.string().regex(/^[a-f0-9]{64}$/),
    packageName: z.string().min(1).max(200),
    postedAt: z.number().int().positive(),
    prefill: notifyPrefillSchema,
  })).max(200),
});

export const notifyAppsSchema = z.object({
  apps: z.array(z.object({ packageName: z.string().min(1).max(200), label: z.string().max(200), launchable: z.boolean() })).max(3000),
});

/** 기기가 올리는 알림. localId 는 기기 DB의 번호라 같은 알림을 두 번 올려도 한 번만 저장된다. */
export const notifyUploadSchema = z.object({
  items: z
    .array(
      z.object({
        localId: z.number().int().nonnegative(),
        packageName: z.string().min(1).max(200),
        title: z.string().max(500),
        text: z.string().max(4000),
        postedAt: z.number().int().positive(),
        matchedTemplateId: z.string().max(64).nullable(),
        eventKey: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
        rawText: z.string().max(4000).nullable().optional(),
        bigText: z.string().max(4000).nullable().optional(),
        notificationKey: z.string().max(1000).nullable().optional(),
        eventAt: z.number().int().positive().nullable().optional(),
        revision: z.number().int().nonnegative().default(0),
      }),
    )
    .max(200),
});

/** 대기 건을 만든 방법. template 은 사용자가 만든 템플릿, heuristic 은 무설정 자동 인식이다. */
export const notifyDetectionSources = ["template", "heuristic"] as const;
export type NotifyDetectionSource = (typeof notifyDetectionSources)[number];

/** 대기 건을 기록하지 않고 넘길 때 고르는 까닭 */
export const NOTIFY_EXCLUDE_REASONS = { duplicate: "중복", cancel: "취소", internal_transfer: "내부이체", irrelevant: "무관" } as const;
export type NotifyExcludeReason = keyof typeof NOTIFY_EXCLUDE_REASONS;
export const notifyExcludeSchema = z.object({
  id: z.string().min(1).max(101),
  // 까닭을 모르는 이전 버전 앱은 보내지 않는다.
  reason: z.enum(Object.keys(NOTIFY_EXCLUDE_REASONS) as [NotifyExcludeReason, ...NotifyExcludeReason[]]).optional(),
});

/** 서버에 알림 이력을 두는 기간 */
export const NOTIFY_KEEP_DAYS = 30;
