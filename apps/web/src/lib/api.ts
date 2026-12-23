import { Capacitor } from "@capacitor/core";
import { DomoNotify, notifySupported } from "./notify.ts";

/** 앱(WebView)은 운영 서버를, 웹은 같은 출처를 호출한다. */
export const API_BASE = import.meta.env.VITE_API_BASE ?? (Capacitor.isNativePlatform() ? "https://domo.example.com" : "");

const TOKEN_KEY = "domo.session";

export const session = {
  get: () => localStorage.getItem(TOKEN_KEY),
  set(token: string) {
    if (notifySupported && token !== session.get()) void DomoNotify.clearSync().catch(() => {});
    localStorage.setItem(TOKEN_KEY, token);
  },
  clear() {
    localStorage.removeItem(TOKEN_KEY);
    return notifySupported ? DomoNotify.clearSync().catch(() => {}) : Promise.resolve();
  },
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  if (init.method && init.method !== "GET" && !navigator.onLine) throw new ApiError(0, "인터넷에 연결한 뒤 다시 저장해 주세요.");
  const token = session.get();
  let res: Response;
  const requestSession = session.get();
  // 응답이 오지 않는 연결에서 저장 버튼이 끝없이 돌지 않게 한다.
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), init.timeoutMs ?? 20_000);
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method: init.method ?? "GET",
      headers: {
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: timeout.signal,
    });
  } catch {
    clearTimeout(timer);
    if (timeout.signal.aborted) throw new ApiError(0, "서버 응답이 늦어지고 있습니다. 잠시 후 다시 시도해 주세요.");
    throw new ApiError(0, "서버에 연결하지 못했습니다. 네트워크 상태를 확인해 주세요.");
  }
  let data;
  try {
    data = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  } catch {
    throw new ApiError(0, "서버 응답을 끝까지 받지 못했습니다. 잠시 후 다시 시도해 주세요.");
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    if (res.status === 401 && requestSession === session.get()) {
      void session.clear();
      window.dispatchEvent(new Event("domo:signed-out"));
    }
    throw new ApiError(res.status, data?.message ?? "요청을 처리하지 못했습니다.");
  }
  return data as T;
}
