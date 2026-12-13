-- Gatekeep 2.2: sessions for "Anyone with the password". Safe to run more than once.
--
-- "Anyone with the password" is a single recipient row shared by everyone who has the password. Its
-- session lived in two columns on that row (session_token_hash, session_expires_at), so each new
-- sign-in replaced the previous one and signed the other person out. Those columns stay as they are
-- for named people (one session each, and a new sign-in replaces the old). Shared-password sessions
-- now live here: one row per person who signed in, so they no longer end each other's.

-- System status compares this with the version the app expects
CREATE OR REPLACE FUNCTION gatekeep_schema_version()
RETURNS text
LANGUAGE sql STABLE
SET search_path = ''
AS $$ SELECT '20261214000000'::text $$;

CREATE TABLE IF NOT EXISTS delivery_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_id uuid NOT NULL REFERENCES delivery_recipients(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_delivery_sessions_recipient ON delivery_sessions (recipient_id);
CREATE INDEX IF NOT EXISTS idx_delivery_sessions_expires ON delivery_sessions (expires_at);

-- Server-only, like verification_codes: row-level security on with no policies, and no table
-- privileges for the API roles, so only the service role can reach it. (Because they have no
-- privileges here, the two-factor policy in 20261009000300 has nothing to add for this table.)
ALTER TABLE delivery_sessions ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON delivery_sessions FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON delivery_sessions FROM authenticated;
  END IF;
END $$;
