SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
CREATE TABLE household_membership_revocations (
  household_id UUID NOT NULL,
  user_id UUID NOT NULL,
  revoked_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT household_membership_revocations_household_id_user_id_pk PRIMARY KEY (household_id, user_id),
  CONSTRAINT household_membership_revocations_household_id_households_id_fk
    FOREIGN KEY (household_id) REFERENCES public.households (id) ON DELETE CASCADE,
  CONSTRAINT household_membership_revocations_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES public.users (id) ON DELETE CASCADE
);
--> statement-breakpoint
-- 이전 제명 기록이 없으므로 아직 유효한 기존 초대는 새 코드로 교체한다.
UPDATE invites
   SET revoked_at = CURRENT_TIMESTAMP
 WHERE revoked_at IS NULL
   AND expires_at > CURRENT_TIMESTAMP;
