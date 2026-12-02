import { Worker } from "node:worker_threads";
import { HttpError } from "./http.ts";

type PatternResult = { groups?: Record<string, string | undefined>; invalid?: string };

// 고정된 워커 코드에 정규식과 샘플을 데이터로 전달한다.
const MATCH_PATTERN = `
const { parentPort, workerData } = require("node:worker_threads");
const { pattern, text } = workerData;
let result;
try {
  const regex = new RegExp(pattern);
  result = pattern.includes("(?<amount>")
    ? { groups: regex.exec(text)?.groups }
    : { invalid: "금액을 담는 (?<amount>...) 그룹이 필요합니다." };
} catch (error) {
  result = { invalid: "정규식 오류: " + error.message };
}
parentPort.postMessage(result);
`;

export async function matchNotifyPattern(pattern: string, text: string): Promise<PatternResult> {
  const worker = new Worker(MATCH_PATTERN, {
    eval: true,
    workerData: { pattern, text },
    resourceLimits: { maxOldGenerationSizeMb: 16, maxYoungGenerationSizeMb: 4, stackSizeMb: 2 },
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<PatternResult>((resolve, reject) => {
      timeout = setTimeout(() => reject(new HttpError(502, "AI 정규식 검사 시간이 한도를 넘었습니다.")), 1500);
      worker.once("message", resolve);
      worker.once("error", () => reject(new HttpError(502, "AI 정규식을 검사하지 못했습니다.")));
      worker.once("exit", () => reject(new HttpError(502, "AI 정규식 검사가 중단되었습니다.")));
    });
  } finally {
    clearTimeout(timeout);
    await worker.terminate();
  }
}
