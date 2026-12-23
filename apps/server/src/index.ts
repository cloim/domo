import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createDb, runMigrations } from "./db/client.ts";
import { pruneNotifyHistory } from "./routes/notify.ts";
import { generateRecurring } from "./routes/recurring.ts";

const config = loadConfig();
const { db, close } = createDb(config.databaseUrl);
await runMigrations(db);
const app = await buildApp({ db, config });
await app.listen({ port: config.port, host: config.host });

// 주기 작업: 고정지출은 기동 시 놓친 달을 채우고 이후 10분마다 결제일이 된 항목을 만든다. 30일 지난 알림 이력도 정리한다.
const RECURRING_INTERVAL_MS = 10 * 60 * 1000;
const runRecurring = () =>
  Promise.all([
    generateRecurring(db)
      .then((n) => n > 0 && app.log.info({ created: n }, "고정지출 기록 생성"))
      .catch((err) => app.log.error(err, "고정지출 생성 실패")),
    pruneNotifyHistory(db).catch((err) => app.log.error(err, "알림 이력 정리 실패")),
  ]);
await runRecurring();
let running: Promise<unknown> | null = null;
const timer = setInterval(() => {
  // 앞 작업이 길어지면 겹쳐 돌리지 않는다.
  running ??= runRecurring().finally(() => { running = null; });
}, RECURRING_INTERVAL_MS);

// 배포로 멈출 때 처리 중인 요청과 주기 작업을 마치고 DB 연결을 닫는다.
let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    setTimeout(() => process.exit(1), 8_000).unref();
    void app.close().then(() => running).then(close).then(() => process.exit(0), () => process.exit(1));
  });
}
