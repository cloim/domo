# 도모 (Domo)

가족이 함께 쓰는 가계부입니다. 웹앱과 안드로이드 앱(Capacitor 하이브리드)으로 제공합니다.

## 구성

| 경로 | 내용 |
| --- | --- |
| `packages/core` | 도메인 로직(할부 회차, 일자별 묶음, 통계 집계, 권한, 검증) |
| `apps/server` | Fastify API 서버, Drizzle ORM, PostgreSQL |
| `apps/web` | React 웹앱, Capacitor 안드로이드 앱(`apps/web/android`) |

## 개발

운영과 개발은 포트와 설정 파일을 따로 씁니다. 일반 개발 화면은 실제 가계 데이터가 있는 `domo` DB를 사용합니다. 에이전트 작업은 별도 포트와 테스트 DB를 사용합니다.

| 구분 | 화면 | API | DB | 설정 |
| --- | --- | --- | --- | --- |
| 운영 | 4300 (서버가 웹 빌드도 제공) | 4300 | `domo` | `.env` |
| 개발 | 5173 (Vite) | 4310 | `domo` | `.env.development` |
| 에이전트 개발 | 5174 (Vite) | 4320 | `domo_test` | `.env.development`에서 안전하게 강제 |

```bash
pnpm install
cp .env.example .env.development   # 개발 값 채우기(PORT=4310, PUBLIC_URL=http://localhost:4310, DEV_LOGIN=true)
pnpm db:up                         # PostgreSQL (localhost:5434)
pnpm dev:server                    # 실제 데이터 개발 API http://localhost:4310
pnpm dev:web                       # 개발 화면 http://localhost:5173 (/api 는 4310으로)
pnpm dev:server:agent              # 에이전트 전용 API, localhost:4320, domo_test
pnpm dev:web:agent                 # 에이전트 전용 화면 http://localhost:5174 (/api 는 4320으로)
pnpm test                          # 테스트는 domo_test DB
pnpm build:check                   # 검증 빌드는 release/web-check, 운영 웹 출력과 분리
pnpm docker:build                  # 운영 도커 이미지 빌드 (domo-app)
pnpm docker:up                     # 운영 도커 컨테이너 기동
```

### 운영 및 StackPad 구성

- **운영 서비스**: 독립 Docker 컨테이너로 상시 구동 (`restart: unless-stopped`)
  - `Server`: Docker 컨테이너 `domo-app` (포트 `4300`, 웹 빌드 서빙 및 API 제공, `https://domo.cloimism.com` 연결)
  - DB는 독립 Docker 컨테이너(`domo-db`, 포트 5434)로 상시 구동
- **개발 패드 (Domo Dev)**: StackPad `cloimism` 패드셋. 프론트엔드 변경은 이 패드를 켜고 `http://localhost:5173`에서 확인
  - `DB`: Naru의 `domo` 프로젝트에 있는 `domo-db` 컨테이너. 패드와 함께 켜지고 꺼지므로 서버 테스트나 에이전트용 서버를 패드 없이 쓸 때는 `pnpm db:up`으로 켠다. 컨테이너를 다시 만들면 패드의 DB 구성에서 `domo-db`를 다시 골라야 한다
  - `Server`: 개발 API 포트 `4310` (`pnpm dev:server`, 이 PC의 개발용 `domo` DB)
  - `Web`: 개발 화면 포트 `5173` (`pnpm dev:web --strictPort`, 저장하면 바로 반영). 에이전트용 5174와 함께 띄울 수 있음

## 가족 가계부 개선

입출기록 상단의 검색에서 전체 기간의 거래처, 메모, 금액과 구성원으로 기록을 찾습니다. 서버에 연결되지 않으면 이 기기에 보관된 달의 기록에서만 찾고 그 사실을 표시합니다. 거래처 추천은 전체 기간을 사용하고, 추천을 선택하면 분류, 지출수단과 빈 금액을 채웁니다.

생활비 계획에서는 월별 대분류 예산과 출금 달력을 확인합니다. 예상 잔액은 월 수입에서 기록된 실지출과 미반영 고정지출, 카드대금을 뺀 값이며 계좌 잔고와 다릅니다. 예산의 80%에 도달한 분류는 강조해서 표시합니다.

지출수단의 혜택 탭에 카드 혜택을 등록하면 카드 혜택 화면에서 결제할 카드를 추천하고, 달마다 받은 혜택과 다른 카드로 냈다면 더 받았을 혜택을 보여줍니다. 카드고릴라의 카드 상세 주소나 카드사 안내문을 넣으면 AI 설정에 연결한 서비스가 혜택을 정리하며, 확인하고 저장해야 반영됩니다. 새 지출을 입력할 때도 유리한 카드를 알려주고, 입출기록에는 다른 카드로 냈다면 받을 수 있었을 혜택을 기록마다 표시합니다. 월 목표를 정한 카드는 목표에 닿을 때까지의 결제를 실적을 채우는 소비로 보고, 놓친 혜택에 취소선을 그어 합계에서 뺍니다. 실적은 매월 1일부터 말일까지의 승인 금액에서 실적 제외 항목을 빼고 계산하며, 월 목표 알림도 같은 기준을 씁니다. 혜택받은 결제를 실적에서 빼는 카드는 전월 실적과 한도를 따져 실제로 혜택을 받은 건만 뺍니다. 혜택을 등록하지 않은 카드는 비교하지 않습니다. 모든 금액은 기록으로 계산한 예상치입니다.

카드내역 대사는 넓은 표를 쓰는 화면이라 PC 화면의 메뉴에서만 엽니다.

통계의 지출 농도 달력에서 날짜를 선택하면 그날 기록으로 이동합니다. 기기에 보관한 조회는 오프라인에서도 볼 수 있고 로그아웃하면 삭제됩니다. 오프라인 저장은 연결 후 다시 시도합니다. 응답을 받지 못해 같은 기록을 다시 저장해도 하나만 남습니다.

휴대폰을 잃어버렸거나 다른 PC에 로그인해 두었다면 설정의 앱 화면에서 모든 기기를 로그아웃합니다. 웹은 브라우저의 앱 설치 메뉴로 홈 화면에 추가할 수 있습니다.

안드로이드 홈 화면의 위젯 목록에서 도모 월 잔액을 추가하고, 빠른 설정 편집에서 도모 기록 타일을 추가합니다. 위젯은 앱에서 마지막으로 불러온 월 잔액과 기준 시각을 표시합니다.

운영 서버가 `apps/web/dist`를 제공하므로 코드 검증에는 `pnpm build:check`를 사용합니다. `pnpm build`는 운영 웹 출력도 갱신하므로 서버와 DB 적용을 함께 준비한 배포에서 사용합니다.

## 안드로이드 릴리스

로컬에서 버전을 올리고 Git 태그를 푸시하면 GitHub Actions CI에서 서명 빌드 후 GitHub Releases에 APK를 자동 등록합니다.

1. 루트 `package.json`의 `version`을 올리고 커밋합니다.
2. 새 버전 태그를 생성하고 푸시합니다.
   ```bash
   git tag v0.4.10
   git push origin v0.4.10
   ```
3. GitHub Actions 워크플로(`release-android.yml`)가 실행되어 APK 빌드와 `도모 v0.4.10` 릴리스 등록을 완료합니다.

> 수동 로컬 빌드로 릴리스를 올릴 때는 기존 `pnpm release:android` 명령을 계속 활용할 수 있습니다.

앱은 시작할 때와 설정 화면에서 이 저장소의 최신 Release를 확인하여 업데이트를 안내합니다.
