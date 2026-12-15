-- Checks for the email-code functions (20261214000100). CI runs this after applying the migrations.
-- Everything happens in one transaction that is rolled back, so it leaves nothing behind.
-- (That the limits hold when requests arrive in parallel comes from the row locks these functions take;
-- this file checks the rules themselves, one request at a time.)
\set ON_ERROR_STOP on
BEGIN;

DO $$
DECLARE
  owner uuid := gen_random_uuid();
  d uuid := gen_random_uuid();
  r uuid := gen_random_uuid();
  other uuid := gen_random_uuid();
  res record;
  ok boolean;
  i int;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (owner, 'owner@example.test');
  INSERT INTO deliveries (id, owner_id, short_code, title) VALUES (d, owner, 'TESTAB', 'test');
  INSERT INTO delivery_recipients (id, delivery_id, kind, identifier, identifier_type, method)
    VALUES (r, d, 'person', 'maya@example.test', 'email', 'email_code'),
           (other, d, 'person', 'noah@example.test', 'email', 'email_code');

  -- No code yet
  SELECT * INTO res FROM gk_claim_code_attempt(r, 5);
  IF res.claim_status <> 'expired' THEN RAISE EXCEPTION 'no code: expected expired, got %', res.claim_status; END IF;

  -- At most 3 codes in a window, and each new code closes the one before
  FOR i IN 1..3 LOOP
    ok := gk_issue_code(r, 'hash' || i, now() + interval '10 minutes', 3, 600);
    IF NOT ok THEN RAISE EXCEPTION 'code % should have been issued', i; END IF;
  END LOOP;
  IF gk_issue_code(r, 'hash4', now() + interval '10 minutes', 3, 600) THEN RAISE EXCEPTION 'a 4th code in the window must be refused'; END IF;
  IF (SELECT count(*) FROM verification_codes WHERE recipient_id = r AND consumed_at IS NULL) <> 1 THEN
    RAISE EXCEPTION 'exactly one code should be open';
  END IF;
  IF (SELECT code_hash FROM verification_codes WHERE recipient_id = r AND consumed_at IS NULL) <> 'hash3' THEN
    RAISE EXCEPTION 'the newest code should be the open one';
  END IF;
  -- Another recipient is not affected, and an unknown recipient gets nothing
  IF NOT gk_issue_code(other, 'otherhash', now() + interval '10 minutes', 3, 600) THEN RAISE EXCEPTION 'other recipient should get a code'; END IF;
  IF gk_issue_code(gen_random_uuid(), 'x', now() + interval '10 minutes', 3, 600) THEN RAISE EXCEPTION 'unknown recipient must get no code'; END IF;
  -- Codes older than the window don't count
  UPDATE verification_codes SET created_at = now() - interval '11 minutes' WHERE recipient_id = r;
  IF NOT gk_issue_code(r, 'hash5', now() + interval '10 minutes', 3, 600) THEN RAISE EXCEPTION 'old codes must not count against the limit'; END IF;

  -- Five guesses are claimed, the sixth is refused, and the count never passes the limit
  FOR i IN 1..5 LOOP
    SELECT * INTO res FROM gk_claim_code_attempt(r, 5);
    IF res.claim_status <> 'claimed' OR res.claim_hash <> 'hash5' THEN RAISE EXCEPTION 'guess %: expected claimed, got %', i, res.claim_status; END IF;
  END LOOP;
  SELECT * INTO res FROM gk_claim_code_attempt(r, 5);
  IF res.claim_status <> 'too_many' THEN RAISE EXCEPTION 'guess 6: expected too_many, got %', res.claim_status; END IF;
  IF (SELECT attempts FROM verification_codes WHERE recipient_id = r AND code_hash = 'hash5') <> 5 THEN RAISE EXCEPTION 'attempts must stop at 5'; END IF;

  -- Used and expired codes can't be claimed
  UPDATE verification_codes SET consumed_at = now() WHERE recipient_id = r AND code_hash = 'hash5';
  SELECT * INTO res FROM gk_claim_code_attempt(r, 5);
  IF res.claim_status <> 'expired' THEN RAISE EXCEPTION 'consumed code: expected expired, got %', res.claim_status; END IF;
  PERFORM gk_issue_code(other, 'otherhash2', now() - interval '1 second', 99, 600);
  SELECT * INTO res FROM gk_claim_code_attempt(other, 5);
  IF res.claim_status <> 'expired' THEN RAISE EXCEPTION 'run-out code: expected expired, got %', res.claim_status; END IF;

  RAISE NOTICE 'atomic-codes: all checks passed';
END $$;

ROLLBACK;
