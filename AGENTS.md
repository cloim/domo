# Domo 작업 지침

- 운영 웹·API(`domo-app`)와 운영 DB(`domo-db`)는 ds920(SSH 호스트 `ds920`)의 Docker에서 상시 구동한다. 배포 폴더 `/volume1/docker/Domo`에는 `docker-compose.yml`, `.env`, `pgdata`만 있고 소스와 git은 없다.
- 이 PC의 `domo-db`(포트 5434)는 개발과 테스트용 DB다. 운영 DB가 아니다.
- 배포는 서버 배포와 앱 배포를 함께 한다. 둘 중 하나만 하고 끝내지 않는다.
  1. 서버 배포
     - `pnpm docker:build`로 이 PC에서 이미지를 빌드하고 `domo-app:deploy-<커밋>` 태그를 붙인다.
     - ds920의 현재 이미지에 `domo-app:rollback-<이전 커밋>` 태그를 붙여 둔다.
     - `docker save domo-app:latest | gzip -1 | ssh ds920 'gunzip | docker load'`로 이미지를 옮긴다.
     - ds920의 `/volume1/docker/Domo`에서 `docker compose up -d app`을 실행하고 healthy가 될 때까지 확인한다. ds920의 SSH에서는 `PATH`에 `/usr/local/bin`을 추가해야 `docker`를 쓸 수 있다.
  2. 앱(Android) 배포
     - 루트 `package.json`의 `version`을 올리고 `chore: 안드로이드 vX.Y.Z 배포를 준비한다`로 커밋한다.
     - 같은 버전의 `vX.Y.Z` 태그를 푸시하면 GitHub Actions가 서명 APK를 [GitHub Releases](https://github.com/cloim/domo/releases)에 게시한다.
- 운영이 쓰는 웹 산출물을 건드리지 않는 확인 빌드는 `pnpm build:check`다.
