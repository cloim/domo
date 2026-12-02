import type { NotifyDeviceConfig } from "@domo/core";
import { API_BASE, ApiError, api, session } from "./api.ts";
import { DomoNotify, notifySupported } from "./notify.ts";

let binding: { session: string; deviceId: string } | undefined;

/** 이 휴대폰의 기기 ID. 동기화 전이면 null */
export const notifyDeviceId = () => binding?.session === session.get() ? binding?.deviceId ?? null : null;

/**
 * 앱을 열거나 돌아올 때 부른다.
 * 1) 알림 감시 서비스가 쓸 세션과 서버 주소를 넘기고 기기를 계정에 등록한다.
 * 2) 서버 사본이 더 새로우면(PC에서 고친 경우) 받아 적용하고, 서버에 사본이 없으면 기기 설정을 올린다.
 * 3) 설치 앱 목록을 올리고(PC의 대상 앱 추가용) 밀린 알림을 올린다.
 */
export async function syncNotifyDevice({ accountId, uploadApps, onBound }: { accountId: string; uploadApps: boolean; onBound: () => void }): Promise<boolean> {
  const token = session.get();
  if (!notifySupported || !token) return false;
  const isCurrent = () => token === session.get();
  const info = await DomoNotify.configureSync({ accountId, apiBase: API_BASE, token });
  if (!isCurrent()) return false;
  const { deviceId } = info;
  const firstBinding = notifyDeviceId() !== deviceId;
  binding = { session: token, deviceId };
  if (firstBinding) onBound();
  await DomoNotify.openPendingRegistration();
  if (!isCurrent()) return false;
  const { configVersion: serverVersion } = await api<{ configVersion: number }>(`/api/notify/devices/${deviceId}`, { method: "PUT", body: { name: info.deviceName } });
  if (!isCurrent()) return false;

  let changed = false;
  if (serverVersion > info.configVersion) {
    const remote = await api<NotifyDeviceConfig & { version: number }>(`/api/notify/devices/${deviceId}/config`);
    if (!isCurrent()) return false;
    await DomoNotify.applyConfig({ deviceId, targets: remote.targets, templates: remote.templates, version: remote.version });
    changed = true;
  } else if (serverVersion === 0) {
    const [localTargets, localTemplates] = await Promise.all([DomoNotify.getTargets({ deviceId }), DomoNotify.getTemplates({ deviceId })]);
    if (!isCurrent()) return false;
    let config: NotifyDeviceConfig = { targets: localTargets.targets, templates: localTemplates.templates };
    if (info.legacyDeviceId && config.targets.length + config.templates.length === 0) {
      // 서버의 소유권 확인을 통과한 이전 설정만 읽는다. 로컬 원문과 대기열은 이관하지 않는다.
      try {
        const { targets, templates } = await api<NotifyDeviceConfig>(`/api/notify/devices/${encodeURIComponent(info.legacyDeviceId)}/config`);
        config = { targets, templates };
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error;
      }
      if (!isCurrent()) return false;
    }
    const { targets, templates } = config;
    if (targets.length + templates.length > 0) {
      const { version } = await api<{ version: number }>(`/api/notify/devices/${deviceId}/config`, { method: "PUT", body: config });
      if (!isCurrent()) return false;
      await DomoNotify.applyConfig({ deviceId, targets, templates, version });
      changed = true;
    }
  }

  if (uploadApps) {
    const { apps } = await DomoNotify.listApps();
    if (!isCurrent()) return false;
    await api(`/api/notify/devices/${deviceId}/apps`, {
      method: "PUT",
      body: { apps: apps.map((a) => ({ packageName: a.packageName, label: a.label, launchable: a.launchable })) },
    });
  }
  if (!isCurrent()) return false;
  await DomoNotify.syncNow({ deviceId });
  return changed;
}
