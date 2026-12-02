import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { HttpError } from "./http.ts";
import { assertPublicHttps } from "./netguard.ts";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export async function readProviderBody(response: AsyncIterable<Buffer>): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    bytes += chunk.length;
    if (bytes > MAX_RESPONSE_BYTES) throw new HttpError(502, "AI 서비스 응답 크기가 한도를 넘었습니다.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes).toString("utf8");
}

export async function requestAiProvider(raw: string, headers: Record<string, string>, body: unknown, allowPrivate: boolean) {
  const verified = allowPrivate ? null : await assertPublicHttps(raw);
  const url = verified?.url ?? new URL(raw);
  const lookup: LookupFunction | undefined = verified
    ? (_hostname, options, callback) => {
        if (options.all) {
          callback(null, verified.addresses);
        } else {
          const address = verified.addresses[0]!;
          callback(null, address.address, address.family);
        }
      }
    : undefined;
  const send = url.protocol === "http:" && allowPrivate ? httpRequest : httpsRequest;
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const signal = AbortSignal.timeout(120_000);
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = send(url, {
      agent: false,
      lookup,
      method: payload === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        "accept-encoding": "identity",
        ...headers,
        ...(payload === undefined ? {} : { "content-length": payload.length }),
      },
      signal,
    }, resolve);
    request.once("error", reject);
    request.end(payload);
  });
  try {
    const status = response.statusCode ?? 502;
    if (status >= 300 && status < 400) {
      throw new HttpError(502, "AI 서비스가 다른 주소로 넘기려 해서 중단했습니다. 주소를 확인해 주세요.");
    }
    return { status, raw: await readProviderBody(response) };
  } finally {
    response.destroy();
  }
}
