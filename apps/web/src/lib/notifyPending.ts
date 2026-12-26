import { useQuery, type QueryClient } from "@tanstack/react-query";
import type { NotifyDetectionSource, NotifyExcludeReason, NotifyTxType } from "@domo/core";
import { api, session } from "./api.ts";
import { DomoNotify, notifySupported } from "./notify.ts";
import { notifyDeviceId } from "./notifySync.ts";
import type { EntryPrefill } from "../pages/records/EntryForm.tsx";

export interface PendingRegistration {
  id: string;
  deviceId: string;
  eventKey: string;
  deviceName?: string;
  packageName: string;
  postedAt: number;
  prefill: EntryPrefill;
  // 휴대폰에만 있고 서버에 아직 없는 대기 건은 아래 값이 없다.
  detectionSource?: NotifyDetectionSource;
  txType?: NotifyTxType | null;
  /** 취소 알림은 지출로 기록하지 않고 원래 기록을 고치도록 안내한다. */
  isCancel?: boolean;
  /** 다른 앱이 알린 같은 거래로 보이면 같은 값을 갖는다. */
  duplicateGroupId?: string | null;
  /** 묶음 가운데 이미 기록한 알림이 있는지 */
  duplicateRegistered?: boolean;
}
export const pendingKey = ["notify", "pending"] as const;

export async function loadPendingRegistrations(): Promise<PendingRegistration[]> {
  const owner = session.get();
  const deviceId = notifyDeviceId();
  if (deviceId) await DomoNotify.syncNow({ deviceId });
  const captured = deviceId ? (await DomoNotify.getRegistrations({ deviceId })).items : [];
  let remote: PendingRegistration[];
  try { remote = await api<PendingRegistration[]>("/api/notify/registrations"); }
  catch (error) {
    if (owner !== session.get()) return [];
    if (notifySupported && deviceId === notifyDeviceId() && captured.length) return captured.sort((a, b) => b.postedAt - a.postedAt || b.id.localeCompare(a.id));
    throw error;
  }
  if (owner !== session.get()) return [];
  const all = new Map(remote.map((item) => [item.id, item]));
  if (deviceId === notifyDeviceId()) {
    for (const item of captured) if (!all.has(item.id)) all.set(item.id, item);
  }
  return [...all.values()].sort((a, b) => b.postedAt - a.postedAt || b.id.localeCompare(a.id));
}
export const usePendingRegistrations = () => useQuery({
  queryKey: pendingKey, queryFn: loadPendingRegistrations, refetchInterval: 30_000,
});
/** 상태로 짐작되는 제외 까닭. 화면에서 맨 앞에 보여준다. */
export const likelyExcludeReason = (item: PendingRegistration): NotifyExcludeReason | null => item.isCancel ? "cancel" : item.duplicateGroupId ? "duplicate" : null;

/** 중복으로 묶인 대기 건을 먼저 나온 자리에 모은다. */
export function groupPendingRegistrations(items: PendingRegistration[]): PendingRegistration[][] {
  const groups = new Map<string, PendingRegistration[]>();
  for (const item of items) {
    const key = item.duplicateGroupId ?? item.id;
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()];
}

export async function excludeRegistration(qc: QueryClient, item: PendingRegistration, reason: NotifyExcludeReason) {
  await api("/api/notify/registrations/exclude", { method: "POST", body: { id: item.id, reason } });
  await finishPendingRegistration(qc, item, "excluded");
}

export async function finishPendingRegistration(qc: QueryClient, item: PendingRegistration, status: "registered" | "excluded") {
  await qc.cancelQueries({ queryKey: pendingKey });
  qc.setQueryData<PendingRegistration[]>(pendingKey, (items) => items?.filter((r) => r.id !== item.id));
  if (item.deviceId === notifyDeviceId()) {
    await DomoNotify.resolveRegistration({ deviceId: item.deviceId, eventKey: item.eventKey, status }).catch(() => {});
  }
  void qc.invalidateQueries({ queryKey: pendingKey });
}
