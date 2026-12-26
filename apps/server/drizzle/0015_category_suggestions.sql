SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
-- 가계별 분류 추천 모델. gzip JSON 을 그대로 보관한다.
CREATE TABLE category_models (
    household_id UUID NOT NULL REFERENCES households(id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('no_memo', 'with_memo')),
    version TEXT NOT NULL,
    trained_at TIMESTAMPTZ NOT NULL,
    metrics JSONB NOT NULL,
    payload BYTEA NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT category_models_household_id_mode_pk PRIMARY KEY (household_id, mode)
);
--> statement-breakpoint
-- 저장할 때의 추천을 남긴다. 이후 분류를 고쳐도 바꾸지 않아 최종 확정값(category_id)과 비교할 수 있다.
ALTER TABLE transactions
    ADD COLUMN suggested_category_id UUID,
    ADD COLUMN suggested_confidence REAL,
    ADD COLUMN suggestion_version TEXT;
--> statement-breakpoint
-- 기존 대기 건은 모두 템플릿으로 만들었다.
ALTER TABLE notify_registrations
    ADD COLUMN exclude_reason TEXT,
    ADD COLUMN detection_source TEXT DEFAULT 'template' NOT NULL,
    ADD COLUMN tx_type TEXT,
    ADD COLUMN duplicate_group_id TEXT;
--> statement-breakpoint
CREATE INDEX notify_registrations_device_posted_idx ON notify_registrations (device_id, posted_at);
