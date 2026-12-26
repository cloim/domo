import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import type { NotifyTemplate, TransactionKind } from "@domo/core";

export interface NotifyStatus {
  listenerEnabled: boolean;
  connected: boolean;
  postAllowed: boolean;
  targetCount: number;
  templateCount: number;
}

export interface InstalledApp {
  packageName: string;
  label: string;
  system: boolean;
  launchable: boolean;
}

export interface NotifyTarget {
  packageName: string;
  label: string;
  enabled: boolean;
  removeOriginal: boolean;
}

export interface CapturedNotification {
  id: number;
  packageName: string;
  title: string;
  text: string;
  /** epoch ms */
  postedAt: number;
  matchedTemplateId: string | null;
  rawText?: string | null;
  bigText?: string | null;
  notificationKey?: string | null;
  eventAt?: number | null;
  eventKey?: string | null;
  duplicateCount?: number;
  /** 서버가 아는 처리 상태. 아직 대기 건이 없으면 비어 있다. */
  registration?: { status: "pending" | "registered" | "excluded"; transactionId: string | null; occurredAt: string | null } | null;
}

/** 등록 알림을 눌렀을 때 넘어오는 값 */
export interface NotifyPrefill {
  pendingId?: string;
  /** 이력에서 등록할 때의 원본 알림("기기 ID:알림 번호") */
  notificationId?: string;
  kind: TransactionKind;
  amount: number;
  counterparty: string | null;
  memo: string | null;
  occurredAt: string;
  paymentMethodId: string | null;
  categoryId: string | null;
  /** 자동 인식한 값이면 null */
  templateId: string | null;
  installmentMonths?: number;
  sourcePackage: string;
}

interface DomoNotifyPlugin {
  getRegistrations(options: { deviceId: string | null }): Promise<{ items: import("./notifyPending.ts").PendingRegistration[] }>;
  resolveRegistration(options: { deviceId: string; eventKey: string; status: "registered" | "excluded" }): Promise<void>;
  getStatus(): Promise<NotifyStatus>;
  openListenerSettings(): Promise<void>;
  requestPostPermission(): Promise<{ postAllowed: boolean }>;
  listApps(): Promise<{ apps: InstalledApp[] }>;
  getAppIcons(options: { packages: string[] }): Promise<{ icons: Record<string, string> }>;
  getTargets(options: { deviceId: string | null }): Promise<{ targets: NotifyTarget[] }>;
  setTargets(options: { deviceId: string; targets: NotifyTarget[] }): Promise<void>;
  getTemplates(options: { deviceId: string | null }): Promise<{ templates: NotifyTemplate[] }>;
  setTemplates(options: { deviceId: string; templates: NotifyTemplate[] }): Promise<void>;
  getNotifications(options: { deviceId: string | null; packageName?: string; limit?: number }): Promise<{ notifications: CapturedNotification[] }>;
  clearNotifications(options: { deviceId: string; packageName: string }): Promise<void>;
  configureSync(options: { accountId: string; apiBase: string; token: string }): Promise<{
    deviceId: string;
    deviceName: string;
    configVersion: number;
    legacyDeviceId?: string | null;
  }>;
  clearSync(): Promise<void>;
  openPendingRegistration(): Promise<void>;
  applyConfig(options: { deviceId: string; targets: NotifyTarget[]; templates: NotifyTemplate[]; version: number }): Promise<void>;
  setConfigVersion(options: { deviceId: string; version: number }): Promise<void>;
  syncNow(options: { deviceId: string | null }): Promise<void>;
  addListener(event: "prefill", handler: (data: NotifyPrefill & { deviceId: string }) => void): Promise<PluginListenerHandle>;
}

/** 알림 연동은 안드로이드 앱에서만 쓴다. */
export const notifySupported = Capacitor.getPlatform() === "android";

export const DomoNotify = registerPlugin<DomoNotifyPlugin>("DomoNotify");

export type NotifyHealth = "running" | "permission" | "idle" | "disconnected";

/** 상단바 표시용 요약 */
export function notifyHealth(s: NotifyStatus): NotifyHealth {
  if (!s.listenerEnabled || !s.postAllowed) return "permission";
  if (s.targetCount === 0 || s.templateCount === 0) return "idle";
  return s.connected ? "running" : "disconnected";
}
