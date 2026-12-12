# Domo 작업 지침

- 운영 웹과 API는 Docker의 `domo-app`, 운영 DB는 별도 컨테이너 `domo-db`에서 상시 구동한다. 운영 이미지와 컨테이너는 `pnpm docker:build`와 `pnpm docker:up`으로 반영한다.
- Android는 태그를 푸시하면 GitHub Actions가 서명 APK를 GitHub Releases에 게시한다. 운영이 쓰는 웹 산출물을 건드리지 않는 확인 빌드는 `pnpm build:check`다. [GitHub Releases](https://github.com/cloim/domo/releases)
