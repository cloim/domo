import react from "@vitejs/plugin-react";
import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import pkg from "../../package.json" with { type: "json" };

/** 드물게 쓰고 큰 화면. 미리 받지 않고 열었을 때 보관한다. */
const LARGE_CHUNK = /^assets\/(CardReconciliationPage|tiktok-provider)-/;
const publicDir = fileURLToPath(new URL("./public", import.meta.url));

export default defineConfig({
  // Vite는 캐시 폴더마다 개발 서버를 하나만 허용한다. 에이전트용은 따로 두어 개발 화면과 함께 띄운다.
  cacheDir: process.env.DOMO_AGENT_TEST_DB === "true" ? "node_modules/.vite-agent" : "node_modules/.vite",
  // 폰트는 글자 묶음별로 필요한 것만 받는다. CSS 안에 넣으면 모두 받게 된다.
  build: { assetsInlineLimit: (file) => (/\.woff2?$/.test(file) ? false : undefined) },
  plugins: [react(), {
    // 지원 대상 브라우저는 모두 woff2를 쓰므로 대체용 woff 파일은 싣지 않는다.
    name: "domo-woff2-only",
    enforce: "pre",
    transform(code, id) {
      if (!/@fontsource.*\.css$/.test(id)) return;
      return { code: code.replace(/,\s*url\([^)]*\.woff\)\s*format\((['"])woff\1\)/g, ""), map: null };
    },
  }, {
    name: "domo-offline-shell",
    apply: "build",
    generateBundle(_options, bundle) {
      const files = Object.keys(bundle).filter((name) => /\.(js|css|woff2|svg|html)$/.test(name));
      const paths = files.filter((name) => name !== "index.html").map((name) => `/${name}`);
      const icons = existsSync(publicDir) ? readdirSync(publicDir + "/icons").map((name) => `/icons/${name}`) : [];
      const shell = ["/index.html", "/manifest.webmanifest", ...icons, ...paths.filter((name) => !name.endsWith(".woff2") && !LARGE_CHUNK.test(name.slice(1)))];
      this.emitFile({ type: "asset", fileName: "sw.js", source: `
// 이름에 내용 해시가 붙은 파일이라 배포가 바뀌어도 같은 이름은 다시 받지 않는다.
const NAME = 'domo-assets';
const SHELL = ${JSON.stringify(shell)};
const FILES = new Set(${JSON.stringify([...new Set([...shell, ...paths])])});
self.addEventListener('install', event => event.waitUntil(caches.open(NAME).then(async cache => {
  const saved = new Set((await cache.keys()).map(request => new URL(request.url).pathname));
  await cache.addAll(SHELL.filter(path => !path.startsWith('/assets/') || !saved.has(path)).map(path => new Request(path, { cache: path.startsWith('/assets/') ? 'default' : 'reload' })));
})));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) if (key.startsWith('domo-') && key !== NAME) await caches.delete(key);
  const cache = await caches.open(NAME);
  for (const request of await cache.keys()) if (!FILES.has(new URL(request.url).pathname)) await cache.delete(request);
})()));
// 열어 본 화면과 쓰인 폰트는 그때 보관한다.
async function asset(request) {
  const cache = await caches.open(NAME);
  const saved = await cache.match(request);
  if (saved) return saved;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone()).catch(() => {});
  return response;
}
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  if (event.request.mode === 'navigate') event.respondWith(fetch(event.request).catch(() => caches.match('/index.html')));
  else if (FILES.has(url.pathname)) event.respondWith(asset(event.request));
});
` });
    },
  }],
  define: { __APP_VERSION__: JSON.stringify(pkg.version) },
  server: {
    host: process.env.DOMO_AGENT_TEST_DB === "true" ? "127.0.0.1" : "0.0.0.0",
    port: process.env.DOMO_AGENT_TEST_DB === "true" ? 5174 : 5173,
    // 일반 개발은 실제 데이터 API, 에이전트 세션은 테스트 DB API를 사용한다.
    proxy: { "/api": process.env.DOMO_AGENT_TEST_DB === "true" ? "http://127.0.0.1:4320" : "http://127.0.0.1:4310" },
  },
});
