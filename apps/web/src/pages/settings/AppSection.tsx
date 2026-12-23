import { Capacitor } from "@capacitor/core";
import { Download, LogOut, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { useDialog } from "../../components/Dialogs.tsx";
import { signOut, signOutEverywhere } from "../../lib/auth.ts";
import { checkForUpdate, currentAppVersion, fetchLatestRelease, openDownload, type ReleaseInfo } from "../../lib/update.ts";
import { useUpdatePrompt } from "../../UpdatePrompt.tsx";

export function AppSection() {
  const dialog = useDialog();
  const prompt = useUpdatePrompt();
  const native = Capacitor.isNativePlatform();
  const [version, setVersion] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [latest, setLatest] = useState<ReleaseInfo | null>(null);

  useEffect(() => {
    void currentAppVersion().then(setVersion);
    // 웹에서는 안드로이드 앱 설치 파일 링크를 보여주기 위해 최신 릴리스를 조회한다.
    if (!native) void fetchLatestRelease().then(setLatest).catch(() => {});
  }, [native]);

  async function logoutAll() {
    const ok = await dialog.confirm({
      title: "모든 기기에서 로그아웃",
      message: "이 계정으로 로그인한 모든 휴대폰과 브라우저를 로그아웃합니다. 이 기기도 다시 로그인해야 하고, 휴대폰의 알림 연동은 그 휴대폰에서 다시 로그인할 때까지 멈춥니다.",
      confirmLabel: "모두 로그아웃",
      danger: true,
    });
    if (!ok) return;
    try {
      await signOutEverywhere();
    } catch (err) {
      await dialog.alert("로그아웃하지 못했습니다", (err as Error).message);
    }
  }

  async function check() {
    setChecking(true);
    try {
      const result = await checkForUpdate();
      if (result.hasUpdate && result.latest) prompt(result.latest);
      else await dialog.alert("최신 버전입니다", `현재 버전 ${result.current}이 최신입니다.`);
    } catch (err) {
      await dialog.alert("확인하지 못했습니다", (err as Error).message);
    } finally {
      setChecking(false);
    }
  }

  return (
    <>
      <section>
        <div className="section-head">
          <h2>버전</h2>
        </div>
        <ul className="list">
          <li>
            <span className="list-main">
              <strong className="num">{version ?? "확인 중"}</strong>
              <span>{native ? "안드로이드 앱" : "웹앱"}</span>
            </span>
            {native && (
              <button type="button" className="btn btn-ghost btn-sm" disabled={checking} onClick={() => void check()}>
                <RefreshCw size={15} aria-hidden="true" /> {checking ? "확인 중" : "업데이트 확인"}
              </button>
            )}
          </li>
          {!native && latest?.apkUrl && (
            <li>
              <span className="list-main">
                <strong>안드로이드 앱</strong>
                <span className="num">최신 {latest.version}</span>
              </span>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void openDownload(latest.apkUrl!)}>
                <Download size={15} aria-hidden="true" /> APK 받기
              </button>
            </li>
          )}
        </ul>
      </section>
      {native && <section>
        <div className="section-head"><h2>빠른 기록</h2></div>
        <ul className="list">
          <li><span className="list-main"><strong>홈 화면 위젯</strong><span>홈 화면의 빈 곳을 길게 눌러 위젯에서 도모를 추가해 주세요. 앱에서 불러온 월 잔액과 기준 시각을 표시합니다.</span></span></li>
          <li><span className="list-main"><strong>빠른 설정 타일</strong><span>상단 빠른 설정의 편집에서 도모 기록을 추가하면 입력 화면을 바로 열 수 있어요.</span></span></li>
        </ul>
      </section>}
      <section>
        <div className="section-head"><h2>로그인</h2></div>
        <ul className="list">
          <li>
            <span className="list-main"><strong>이 기기</strong><span>기기에 보관한 조회 내역도 함께 지웁니다.</span></span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void signOut()}>
              <LogOut size={15} aria-hidden="true" /> 로그아웃
            </button>
          </li>
          <li>
            <span className="list-main"><strong>모든 기기</strong><span>휴대폰을 잃어버렸거나 다른 PC에 로그인해 두었을 때 사용하세요.</span></span>
            <button type="button" className="btn btn-sm btn-text-danger" onClick={() => void logoutAll()}>모두 로그아웃</button>
          </li>
        </ul>
      </section>
    </>
  );
}
