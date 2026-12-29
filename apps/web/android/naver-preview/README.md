# 도모 적립 확인

Android 8 이상에서 네이버 현대카드의 월별 적립 화면을 읽어 볼 수 있는 독립 시제품이다. 패키지는 `com.cloimism.domo.naverpreview`이고 일반 도모 빌드에서는 제외한다. 도모 계정이나 운영 서버에 연결하지 않는다.

## 실행

`apps/web/android`에서 JDK 21로 실행한다.

```powershell
.\gradlew.bat -PnaverPreview :naver-preview:testPreviewUnitTest :naver-preview:lintPreview :naver-preview:assemblePreview
```

`naver-preview/build/outputs/apk/preview/naver-preview-preview.apk`는 로컬 테스트 키를 사용하는 디버깅 비활성 빌드다.

1. **예시로 확인하기**를 누르면 네트워크 없이 예시 두 건의 합계를 검증한다.
2. **네이버 적립 내역 열기**를 누른다. 네이버 로그인이 필요하면 사용자가 직접 로그인한다. 화면이 바뀌지 않으면 **카드 적립**으로 돌아온다.
3. 선택한 달의 표시 합계와 각 행의 합이 일치하면 결과를 보여 준다. 내역이 일부만 표시되면 목록 끝까지 내리고 **다시 읽기**를 누른다.
4. **네이버 화면에서 다른 달 보기**로 돌아가 월을 바꾸고 **다시 읽기**를 누른다.
5. **조회 마치기**로 처음 화면으로 돌아간다. **이 앱의 로그인 정보 지우기**는 이 앱의 웹 쿠키와 웹 저장소를 지운다.

## 범위

- 네이버가 표시한 매입일, 가맹점명, 적립액만 메모리에서 처리한다. 승인일, 결제액, 적립률, 상품별 멤버십 대상 여부는 확정하지 않는다.
- 로그인 화면에서 본문을 읽지 않는다. 읽기 대상은 `https://point.pay.naver.com/navermembership/shoppingbenefit/plcc`와 네트워크가 차단된 예시 화면이다. 자동 로그인, 백그라운드 조회, 네이티브 자바스크립트 브리지는 사용하지 않는다.
- 적립 내역이 없거나 표시 형식이 바뀌면 0원으로 확정하지 않는다. 합계가 맞아도 거래별 일치 여부는 별도로 검증해야 한다.
