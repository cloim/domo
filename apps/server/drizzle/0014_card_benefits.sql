SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
-- 카드 혜택 규칙. 등록하지 않은 카드는 비어 있다.
ALTER TABLE payment_methods ADD COLUMN benefits JSONB;
