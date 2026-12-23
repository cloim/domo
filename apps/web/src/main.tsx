import "./lib/zodSetup.ts";
import { generateId } from "@domo/core";
import "@fontsource/ibm-plex-sans-kr/400.css";
import "@fontsource/ibm-plex-sans-kr/500.css";
import "@fontsource/ibm-plex-sans-kr/600.css";
import "@fontsource/ibm-plex-sans-kr/700.css";
import "@fontsource-variable/hahmlet";
import "./components/Modal/modal.css";
import "./components/SelectControl/select-control.css";
import "./styles.css";

// HTTP 비보안 컨텍스트(사설 IP 접속 등)에서 crypto.randomUUID 미지원 대비 폴리필
if (typeof crypto !== "undefined" && typeof crypto.randomUUID !== "function") {
  // @ts-expect-error polyfill for non-secure context
  crypto.randomUUID = generateId;
}
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { ErrorBoundary } from "./components/ErrorBoundary.tsx";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { App } from "./App.tsx";
import { DialogProvider } from "./components/Dialogs.tsx";
import { UpdatePromptProvider } from "./UpdatePrompt.tsx";
import { installCache } from "./lib/cache.ts";
import { Capacitor } from "@capacitor/core";

if (import.meta.env.PROD && !Capacitor.isNativePlatform() && "serviceWorker" in navigator) {
  void navigator.serviceWorker.register("/sw.js").catch(() => {});
}

// 새 버전을 배포하면 열려 있던 화면이 찾는 옛 파일이 없다. 한 번만 새로고침해 새 버전으로 옮긴다.
window.addEventListener("vite:preloadError", (event) => {
  const key = "domo.reloadedAt";
  try {
    if (!navigator.onLine || Date.now() - Number(sessionStorage.getItem(key)) < 60_000) return;
    sessionStorage.setItem(key, String(Date.now()));
  } catch {
    return; // 저장소를 못 쓰면 반복 새로고침을 막을 수 없으므로 오류 화면에 맡긴다.
  }
  event.preventDefault();
  window.location.reload();
});

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true, staleTime: 30_000, gcTime: 24 * 60 * 60 * 1000 } },
});

void installCache(queryClient).then(() => createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <DialogProvider>
          <UpdatePromptProvider>
            <ErrorBoundary>
              <App />
            </ErrorBoundary>
          </UpdatePromptProvider>
        </DialogProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
));
