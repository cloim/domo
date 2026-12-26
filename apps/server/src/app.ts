import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { eq, sql } from "drizzle-orm";
import Fastify, { type FastifyRequest } from "fastify";
import { z } from "zod";
import { createCategoryModelStore } from "./category-models.ts";
import { APP_ORIGIN, type Config } from "./config.ts";
import type { Db } from "./db/client.ts";
import { users } from "./db/schema.ts";
import { HttpError } from "./http.ts";
import { aiRoutes } from "./routes/ai.ts";
import { authRoutes, readSession } from "./routes/auth.ts";
import { categoryModelRoutes } from "./routes/category-models.ts";
import { householdRoutes } from "./routes/household.ts";
import { ledgerRoutes } from "./routes/ledger.ts";
import { notifyRoutes } from "./routes/notify.ts";
import { recurringRoutes } from "./routes/recurring.ts";
import { budgetRoutes } from "./routes/budgets.ts";

const PUBLIC_API = new Set(["/api/health", "/api/auth/config", "/api/auth/google", "/api/auth/dev"]);

const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const guid = z.guid();

/** 화면이 쓰는 외부 자원만 허용한다. nonce 는 Cloudflare 가 HTML에 넣는 스크립트가 읽어 쓴다. */
function contentSecurityPolicy() {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${randomBytes(16).toString("base64")}' https://accounts.google.com/gsi/client`,
    "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
    "img-src 'self' data: https://*.googleusercontent.com",
    "font-src 'self' data:",
    "connect-src 'self' https://accounts.google.com/gsi/ https://api.github.com",
    "frame-src 'self' https://accounts.google.com/gsi/",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

function loggedRequest(req: FastifyRequest) {
  const path = req.url.split("?", 1)[0];
  const url = path?.startsWith("/api/invites/") ? "/api/invites/[redacted]" : path;
  return { method: req.method, url, hostname: req.hostname, remoteAddress: req.ip };
}

export async function buildApp({ db, config }: { db: Db; config: Config }) {
  const app = Fastify({
    logger: process.env.NODE_ENV !== "test" ? { level: "info", serializers: { req: loggedRequest } } : false,
  });

  app.setErrorHandler((error, req, reply) => {
    if (error instanceof HttpError) return reply.status(error.status).send({ message: error.message });
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 429) return reply.status(429).send({ message: "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요." });
    if (status && status < 500) return reply.status(status).send({ message: "요청을 처리할 수 없습니다." });
    const route = req.routeOptions.url;
    if (route === "/api/join" || route?.startsWith("/api/invites")) {
      req.log.error({ route }, "초대 요청 처리 실패");
    } else {
      req.log.error(error);
    }
    return reply.status(500).send({ message: "서버 오류가 발생했습니다. 잠시 후 다시 시도해 주세요." });
  });

  // 안드로이드 앱(WebView, https://localhost)에서 호출하므로 Bearer 토큰과 CORS를 함께 쓴다.
  const allowedOrigins = new Set([APP_ORIGIN, new URL(config.publicUrl).origin]);
  app.addHook("onRequest", async (req, reply) => {
    reply.header("x-content-type-options", "nosniff");
    const origin = req.headers.origin;
    if (origin) reply.header("vary", "origin");
    if (origin && (allowedOrigins.has(origin) || (config.devLogin && LOCAL_ORIGIN.test(origin)))) {
      reply.header("access-control-allow-origin", origin);
      // 앱은 모든 요청이 다른 출처라 사전 요청이 붙는다. 결과를 기억시켜 왕복을 줄인다.
      reply.header("access-control-max-age", "7200");
      reply.header("access-control-allow-headers", "authorization, content-type");
      reply.header("access-control-allow-methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS");
    }
    if (req.method === "OPTIONS") return reply.status(204).send();
    const path = req.url.split("?")[0]!;
    if (!path.startsWith("/api/")) {
      reply.header("content-security-policy", contentSecurityPolicy());
      reply.header("x-frame-options", "DENY");
      if (config.publicUrl.startsWith("https://")) reply.header("strict-transport-security", "max-age=31536000");
      reply.header("referrer-policy", path === "/join" || path === "/join/" ? "no-referrer" : "strict-origin-when-cross-origin");
      // 구글 로그인 창과 주고받는 연결은 유지한다.
      reply.header("cross-origin-opener-policy", "same-origin-allow-popups");
      return;
    }
    reply.header("cache-control", "no-store");
    if (PUBLIC_API.has(path)) return;
    const token = req.headers.authorization?.replace(/^Bearer /, "");
    if (!token) throw new HttpError(401, "로그인이 필요합니다.");
    const session = await readSession(config, token);
    const [user] = session ? await db.select({ version: users.sessionVersion }).from(users).where(eq(users.id, session.userId)) : [];
    if (!session || !user || user.version !== session.version) throw new HttpError(401, "로그인이 만료되었습니다. 다시 로그인해 주세요.");
    req.userId = session.userId;
  });

  // 경로의 :id 는 모두 UUID다. 형식이 다르면 DB까지 보내지 않는다.
  app.addHook("preValidation", async (req) => {
    const id = (req.params as { id?: string } | undefined)?.id;
    if (id !== undefined && !guid.safeParse(id).success) throw new HttpError(404, "대상을 찾을 수 없습니다.");
  });

  // 필요한 경로만 제한한다. 외부 요청은 Cloudflare 터널로만 들어오므로 로그인 전에는 터널이 붙인 접속 주소로 구분한다.
  await app.register(rateLimit, {
    global: false,
    keyGenerator: (req) => req.userId ?? String(req.headers["cf-connecting-ip"] ?? req.ip),
  });

  app.get("/api/health", async (_req, reply) => {
    try {
      await db.execute(sql`SELECT 1`);
      return { ok: true };
    } catch {
      return reply.status(503).send({ ok: false });
    }
  });
  await app.register(authRoutes, { db, config });
  await app.register(householdRoutes, { db, config });
  const models = createCategoryModelStore(db, (error) => app.log.error(error, "분류 모델을 읽지 못해 이력과 키워드로 추천합니다"));
  await app.register(ledgerRoutes, { db, models, config });
  await app.register(categoryModelRoutes, { db, models });
  await app.register(recurringRoutes, { db });
  await app.register(budgetRoutes, { db });
  await app.register(aiRoutes, { db, config });
  await app.register(notifyRoutes, { db, config });

  if (config.webDist && existsSync(config.webDist)) {
    await app.register(fastifyStatic, {
      root: config.webDist,
      cacheControl: false,
      // 이름에 내용 해시가 붙은 자산은 오래 두고, 나머지(index.html, sw.js)는 배포가 바로 보이도록 매번 확인한다.
      setHeaders: (reply, path) => {
        reply.header("cache-control", /[\\/]assets[\\/]/.test(path) ? "public, max-age=31536000, immutable" : "no-cache");
      },
    });
    // 클라이언트 라우팅: API가 아닌 경로는 index.html로 돌려준다.
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith("/api/")) return reply.status(404).send({ message: "존재하지 않는 API입니다." });
      // 배포로 사라진 옛 자산에 index.html을 주면 스크립트로 읽다가 실패한다.
      if (req.url.startsWith("/assets/")) return reply.status(404).header("cache-control", "no-store").type("text/plain").send("Not Found");
      return reply.sendFile("index.html");
    });
  }

  return app;
}
