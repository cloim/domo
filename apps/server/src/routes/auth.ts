import type { FastifyInstance, FastifyRequest } from "fastify";
import { OAuth2Client } from "google-auth-library";
import { eq, sql } from "drizzle-orm";
import { jwtVerify, SignJWT } from "jose";
import { z } from "zod";
import type { Config } from "../config.ts";
import type { Db } from "../db/client.ts";
import { users } from "../db/schema.ts";
import { HttpError, parse, userIdOf } from "../http.ts";

const SESSION_DAYS = 90;

/** 로그인과 초대처럼 값을 맞혀 볼 수 있는 경로의 제한 */
export const GUESS_LIMIT = { rateLimit: { max: 30, timeWindow: "1 minute" } };

function sessionKey(config: Config) {
  return new TextEncoder().encode(config.jwtSecret);
}

/** 서명과 만료를 확인한다. 버전이 없는 토큰은 이 기능 이전에 발급한 것이라 0으로 본다. */
export async function readSession(config: Config, token: string) {
  try {
    const { payload } = await jwtVerify(token, sessionKey(config), { algorithms: ["HS256"] });
    return payload.sub ? { userId: payload.sub, version: Number(payload.v ?? 0) } : null;
  } catch {
    return null;
  }
}

/** 터널(Cloudflare)을 거치지 않은 이 PC 내부 요청인지 확인한다. */
function isLocalRequest(req: FastifyRequest) {
  const peer = req.socket.remoteAddress;
  const viaProxy = Object.keys(req.headers).some((name) => name === "forwarded" || name === "via" || name.startsWith("x-forwarded-") || name.startsWith("cf-"));
  return (peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1")
    && !viaProxy
    && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host ?? "");
}

export async function authRoutes(app: FastifyInstance, { db, config }: { db: Db; config: Config }) {
  const google = new OAuth2Client();

  async function upsertUser(profile: { sub: string; email: string; name: string; avatarUrl: string | null }) {
    const [user] = await db
      .insert(users)
      .values({ googleSub: profile.sub, email: profile.email, name: profile.name, avatarUrl: profile.avatarUrl })
      .onConflictDoUpdate({ target: users.googleSub, set: { email: profile.email, name: profile.name, avatarUrl: profile.avatarUrl } })
      .returning();
    const token = await new SignJWT({ v: user!.sessionVersion })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(user!.id)
      .setIssuedAt()
      .setExpirationTime(`${SESSION_DAYS}d`)
      .sign(sessionKey(config));
    return { token };
  }

  app.get("/api/auth/config", async (req) => ({ googleClientId: config.googleClientId, devLogin: config.devLogin && isLocalRequest(req) }));

  /** 휴대폰을 잃어버렸을 때처럼 이 계정의 모든 로그인을 끊는다. 지금 쓰는 기기도 다시 로그인해야 한다. */
  app.post("/api/auth/logout-all", async (req) => {
    await db.update(users).set({ sessionVersion: sql`${users.sessionVersion} + 1` }).where(eq(users.id, userIdOf(req)));
    return { ok: true };
  });

  app.post("/api/auth/google", { config: GUESS_LIMIT }, async (req) => {
    if (!config.googleClientId) throw new HttpError(503, "구글 로그인이 아직 설정되지 않았습니다.");
    const { idToken } = parse(z.object({ idToken: z.string().min(10) }), req.body);
    const ticket = await google.verifyIdToken({ idToken, audience: config.googleClientId }).catch(() => {
      throw new HttpError(401, "구글 인증을 확인하지 못했습니다. 다시 로그인해 주세요.");
    });
    const p = ticket.getPayload();
    if (!p?.sub || !p.email || !p.email_verified) throw new HttpError(401, "확인된 구글 계정이 필요합니다.");
    return upsertUser({ sub: p.sub, email: p.email, name: p.name ?? p.email.split("@")[0]!, avatarUrl: p.picture ?? null });
  });

  // 구글 OAuth 클라이언트 등록 전 로컬 개발용. DEV_LOGIN=true 이고 이 PC 내부 요청일 때만 열린다.
  if (config.devLogin) {
    app.post("/api/auth/dev", async (req) => {
      if (!isLocalRequest(req)) throw new HttpError(404, "존재하지 않는 API입니다.");
      const { email, name } = parse(z.object({ email: z.string().email(), name: z.string().min(1) }), req.body);
      return upsertUser({ sub: `dev:${email}`, email, name, avatarUrl: null });
    });
  }
}
