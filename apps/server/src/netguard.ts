import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { HttpError } from "./http.ts";

const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
const specialV6 = new BlockList();
specialV6.addSubnet("2001::", 23, "ipv6");
specialV6.addSubnet("2001:db8::", 32, "ipv6");
specialV6.addSubnet("2002::", 16, "ipv6");
specialV6.addSubnet("3fff::", 20, "ipv6");

/** 외부 AI 연결에 사용할 수 없는 주소면 true */
export function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const [a, b, c] = ip.split(".").map(Number) as [number, number, number];
    return (
      a === 0 || // 0.0.0.0/8
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64.0.0/10
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 88 && c === 99) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113) ||
      a >= 224 // 멀티캐스트, 예약
    );
  }
  return family !== 6 || ip.includes("%") || !publicV6.check(ip, "ipv6") || specialV6.check(ip, "ipv6");
}

/**
 * 서버가 사용자가 넣은 주소로 요청을 보내기 전에 부른다.
 * https 이고, 그 이름이 가리키는 모든 IP가 공인 주소일 때만 통과시켜 이 PC의 내부 서비스나 사설망에 닿지 못하게 한다.
 */
export async function assertPublicHttps(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(400, "AI 서비스 주소 형식을 확인해 주세요.");
  }
  if (url.protocol !== "https:") throw new HttpError(400, "AI 서비스 주소는 https:// 로 시작해야 합니다.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await lookup(host, { all: true }).catch(() => []);
  if (addresses.length === 0) throw new HttpError(400, "AI 서비스 주소를 찾을 수 없습니다.");
  if (addresses.some(({ address }) => isPrivateAddress(address))) throw new HttpError(400, "내부망이나 이 PC를 가리키는 주소는 쓸 수 없습니다.");
  return { url, addresses };
}
