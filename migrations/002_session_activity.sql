ALTER TABLE login_sessions ADD COLUMN last_activity_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX login_sessions_activity_idx ON login_sessions (last_activity_at)
    WHERE revoked_at IS NULL;
