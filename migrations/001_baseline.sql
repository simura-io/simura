-- Apply to a new, empty SimuRa database. Never apply to a hosted SaaS database.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE app_accounts (
    id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    role text NOT NULL DEFAULT 'user' CHECK (role = 'user'),
    email text NOT NULL CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(email)),
    password_hash text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE login_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id smallint NOT NULL REFERENCES app_accounts(id) ON DELETE CASCADE,
    token_hash bytea NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    CHECK (expires_at > created_at)
);
CREATE INDEX login_sessions_account_idx ON login_sessions (account_id, expires_at DESC);

CREATE TABLE workspace_state (
    id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    data jsonb NOT NULL DEFAULT '{"schemaVersion":2,"projects":[],"simulations":[],"nonceHistory":{}}',
    updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO workspace_state (id) VALUES (1);

CREATE TABLE used_nonces (
    simulation_id text NOT NULL,
    dev_eui text NOT NULL,
    nonce text NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (simulation_id, dev_eui, nonce)
);

-- The application login needs data privileges but cannot create new tables.
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'simura_app') THEN
        CREATE ROLE simura_app LOGIN;
    END IF;
END $$;
GRANT USAGE ON SCHEMA public TO simura_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON app_accounts, login_sessions, workspace_state, used_nonces TO simura_app;
