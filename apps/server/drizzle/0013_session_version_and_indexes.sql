SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
-- 값을 올리면 이전에 발급한 로그인 토큰이 모두 무효가 된다. 기존 토큰은 0으로 본다.
ALTER TABLE users ADD COLUMN session_version INTEGER DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE INDEX notify_notifications_device_posted_idx ON notify_notifications (device_id, posted_at);
--> statement-breakpoint
CREATE INDEX notify_notifications_posted_idx ON notify_notifications (posted_at);
--> statement-breakpoint
CREATE INDEX transactions_household_created_idx ON transactions (household_id, created_at);
--> statement-breakpoint
CREATE INDEX transactions_recurring_idx ON transactions (recurring_id);
