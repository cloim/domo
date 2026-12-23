import { Component, type ReactNode } from "react";

/** 화면 하나에서 오류가 나도 앱 전체가 빈 화면이 되지 않게 한다. */
export class ErrorBoundary extends Component<{ children: ReactNode; resetKey?: string }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  /** 다른 화면으로 옮기면 오류 표시를 거둔다. */
  override componentDidUpdate(previous: { resetKey?: string }) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="content">
        <div className="empty" role="alert">
          <strong>화면을 표시하지 못했어요</strong>
          <span>저장한 기록은 그대로 있어요. 새로고침해도 계속되면 다른 화면으로 이동해 주세요.</span>
          <button type="button" className="btn btn-ghost" onClick={() => window.location.reload()}>
            새로고침
          </button>
        </div>
      </div>
    );
  }
}
