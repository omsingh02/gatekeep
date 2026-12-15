-- Gatekeep 2.2: email codes are counted and issued in the database, in one step. Safe to run more than once.
--
-- The app used to read a code's attempt count, compare, then write the count back, and to count the
-- recent codes before inserting a new one. Requests that arrive together all saw the same numbers, so a
-- burst could try far more than 5 guesses on one code, or be sent more than 3 codes. These two functions
-- do each step under a row lock, so the limits hold however many requests arrive at once.

-- System status compares this with the version the app expects
CREATE OR REPLACE FUNCTION gatekeep_schema_version()
RETURNS text
LANGUAGE sql STABLE
SET search_path = ''
AS $$ SELECT '20261214000100'::text $$;

-- Claim one guess at a recipient's current code. Returns claim_status:
--   'claimed'  this guess is now counted; the caller compares it with claim_hash
--   'too_many' the code has used up its guesses
--   'expired'  there is no open code, or it has run out
-- The row lock makes parallel guesses take turns, so a code never allows more than p_max_attempts.
CREATE OR REPLACE FUNCTION gk_claim_code_attempt(p_recipient_id uuid, p_max_attempts int)
RETURNS TABLE (claim_status text, claim_id uuid, claim_hash text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c verification_codes%ROWTYPE;
BEGIN
  SELECT * INTO c
  FROM verification_codes
  WHERE recipient_id = p_recipient_id AND consumed_at IS NULL
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND OR c.expires_at <= now() THEN
    RETURN QUERY SELECT 'expired'::text, NULL::uuid, NULL::text;
  ELSIF c.attempts >= p_max_attempts THEN
    RETURN QUERY SELECT 'too_many'::text, NULL::uuid, NULL::text;
  ELSE
    UPDATE verification_codes SET attempts = attempts + 1 WHERE id = c.id;
    RETURN QUERY SELECT 'claimed'::text, c.id, c.code_hash;
  END IF;
END;
$$;

-- Store a new code for a recipient unless they already had p_max_codes in the last p_window_seconds.
-- Returns whether it was stored. Any earlier open code is closed. The recipient's row is locked, so
-- parallel requests can't each pass the limit.
CREATE OR REPLACE FUNCTION gk_issue_code(
  p_recipient_id uuid,
  p_code_hash text,
  p_expires_at timestamptz,
  p_max_codes int,
  p_window_seconds int
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  recent int;
BEGIN
  PERFORM 1 FROM delivery_recipients WHERE id = p_recipient_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  SELECT count(*) INTO recent
  FROM verification_codes
  WHERE recipient_id = p_recipient_id
    AND created_at > now() - make_interval(secs => p_window_seconds);
  IF recent >= p_max_codes THEN
    RETURN false;
  END IF;

  UPDATE verification_codes SET consumed_at = now()
  WHERE recipient_id = p_recipient_id AND consumed_at IS NULL;
  INSERT INTO verification_codes (recipient_id, code_hash, expires_at)
  VALUES (p_recipient_id, p_code_hash, p_expires_at);
  RETURN true;
END;
$$;

-- Server-only, like every other function (see 20261009000200)
REVOKE ALL ON FUNCTION gk_claim_code_attempt(uuid, int) FROM PUBLIC;
REVOKE ALL ON FUNCTION gk_issue_code(uuid, text, timestamptz, int, int) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION gk_claim_code_attempt(uuid, int) FROM anon;
    REVOKE ALL ON FUNCTION gk_issue_code(uuid, text, timestamptz, int, int) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION gk_claim_code_attempt(uuid, int) FROM authenticated;
    REVOKE ALL ON FUNCTION gk_issue_code(uuid, text, timestamptz, int, int) FROM authenticated;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT EXECUTE ON FUNCTION gk_claim_code_attempt(uuid, int) TO service_role;
    GRANT EXECUTE ON FUNCTION gk_issue_code(uuid, text, timestamptz, int, int) TO service_role;
  END IF;
END $$;
