# 1단계: 의존성 설치 및 웹앱 빌드
FROM node:22-alpine AS builder

RUN corepack enable && corepack prepare pnpm@10.33.2 --activate

WORKDIR /app

# 모노레포 설정 및 패키지 정의 복사
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/core/package.json ./packages/core/
COPY apps/server/package.json ./apps/server/
COPY apps/web/package.json ./apps/web/

RUN pnpm install --frozen-lockfile

# 소스 복사
COPY packages/core ./packages/core
COPY apps/web ./apps/web

# 프로덕션 웹 번들 빌드
RUN pnpm --filter @domo/web build

# 2단계: 서버 실행에 필요한 의존성만 설치
FROM node:22-alpine AS server-deps

RUN corepack enable && corepack prepare pnpm@10.33.2 --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json ./packages/core/
COPY apps/server/package.json ./apps/server/
COPY apps/web/package.json ./apps/web/

RUN pnpm install --frozen-lockfile --prod --filter "@domo/server..."

# 3단계: 프로덕션 런타임
FROM node:22-alpine AS runner

RUN apk add --no-cache tzdata curl
ENV TZ=Asia/Seoul
ENV NODE_ENV=production

WORKDIR /app

COPY --from=server-deps /app ./
COPY tsconfig.base.json ./
COPY packages/core ./packages/core
COPY apps/server ./apps/server
COPY --from=builder /app/apps/web/dist ./apps/web/dist

# 파일은 root 소유로 두어 실행 중인 서버가 자기 코드를 바꾸지 못하게 한다.
USER node
WORKDIR /app/apps/server

EXPOSE 4300

HEALTHCHECK --interval=10s --timeout=5s --retries=3 --start-period=10s \
  CMD curl -f http://127.0.0.1:4300/api/health || exit 1

# 종료 신호를 서버가 직접 받도록 pnpm 을 거치지 않는다.
CMD ["node", "--import", "tsx", "src/index.ts"]
