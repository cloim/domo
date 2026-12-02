import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readProviderBody } from "./ai-provider-http.ts";
import { loadConfig } from "./config.ts";
import { matchNotifyPattern } from "./notify-pattern-worker.ts";

afterEach(() => vi.unstubAllEnvs());

describe("서버 및 AI 처리 제한", () => {
  it("운영 모드에서 개발 로그인 설정으로 시작하지 않는다", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DEV_LOGIN", "true");
    expect(() => loadConfig()).toThrow("운영 모드");
  });

  it("AI 응답이 바이트 한도에 도달하면 스트림을 닫는다", async () => {
    const plain = Readable.from([Buffer.from("가"), Buffer.from("계")]);
    await expect(readProviderBody(plain)).resolves.toBe("가계");
    const large = Readable.from(Array.from({ length: 3 }, () => Buffer.alloc(1024 * 1024)));
    await expect(readProviderBody(large)).rejects.toThrow("크기");
    expect(large.destroyed).toBe(true);
  });

  it("일반 템플릿의 이름 그룹을 워커에서 읽고, 필수 그룹 검사를 유지한다", async () => {
    await expect(matchNotifyPattern("금액 (?<amount>[0-9]+)원", "금액 500원")).resolves.toEqual({ groups: { amount: "500" } });
    await expect(matchNotifyPattern("금액", "금액 500원")).resolves.toMatchObject({ invalid: expect.stringContaining("amount") });
  });
});
