import { describe, expect, it } from "vitest";
import { inviteCodeInUrl } from "./pendingInvite.ts";

describe("초대 링크", () => {
  it("새 링크의 fragment와 기존 링크의 query를 읽는다", () => {
    expect(inviteCodeInUrl(new URL("https://example.com/join#code=EXAMPLE2"))).toBe("EXAMPLE2");
    expect(inviteCodeInUrl(new URL("https://example.com/join?code=EXAMPLE3"))).toBe("EXAMPLE3");
    expect(inviteCodeInUrl(new URL("https://example.com/join"))).toBeNull();
  });
});
