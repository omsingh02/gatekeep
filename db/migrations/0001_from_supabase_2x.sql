-- 0001 (upgrade): turns a Gatekeep 2.1.1 database on Supabase into the 3.0 schema in place.
--
-- scripts/db-migrate.mjs runs this instead of 0001_baseline.sql when it finds a 2.1.1 schema,
-- and records the baseline as applied afterwards. It only touches the public schema and the
-- Realtime publication. The auth and storage schemas, and anything else on the project, stay as
-- they are, which includes private.gk_two_factor_ok() and its policy on storage.objects. See
-- ADR 0002, "Upgrading a 2.x (Supabase) install".
--
-- Run it as the role that owns the Gatekeep tables (the same role as DATABASE_URL in 3.0).
-- The owner e-mails in OWNER_EMAILS reach it as the setting gatekeep.owner_emails.

-- A table of someone else's called users would be silently mixed up with ours
DO $$
BEGIN
  IF to_regclass('public.users') IS NOT NULL OR to_regclass('public.user_sessions') IS NOT NULL
     OR to_regclass('public.auth_tokens') IS NOT NULL THEN
    RAISE EXCEPTION 'public.users, public.user_sessions or public.auth_tokens already exists, so the 3.0 sign-in tables cannot be created. Rename or move it, then run this again.';
  END IF;
END $$;

CREATE EXTENSION IF NOT EXISTS citext;

-- New tables must not pick up grants for Supabase's API roles. 2.0.1 did this for anon; the
-- other two roles have no use here once Supabase Auth and PostgREST are out of the picture.
DO $$
DECLARE api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', api_role);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM %I', api_role);
    END IF;
  END LOOP;
END $$;

-- Identity: the same tables as 0001_baseline.sql
CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email citext NOT NULL,
    password_hash text NOT NULL,
    role text DEFAULT 'owner'::text NOT NULL,
    totp_secret_enc text,
    totp_enabled_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_sign_in_at timestamp with time zone,
    CONSTRAINT users_pkey PRIMARY KEY (id),
    CONSTRAINT users_email_key UNIQUE (email),
    CONSTRAINT users_role_check CHECK ((role = 'owner'::text))
);

CREATE TRIGGER update_users_updated_at BEFORE UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TABLE public.user_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    token_hash text NOT NULL,
    two_factor_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    ip text,
    user_agent text,
    CONSTRAINT user_sessions_pkey PRIMARY KEY (id),
    CONSTRAINT user_sessions_token_hash_key UNIQUE (token_hash),
    CONSTRAINT user_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE
);

CREATE INDEX user_sessions_user_id_idx ON public.user_sessions USING btree (user_id);

CREATE INDEX user_sessions_expires_at_idx ON public.user_sessions USING btree (expires_at);

CREATE TABLE public.auth_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    purpose text NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    CONSTRAINT auth_tokens_pkey PRIMARY KEY (id),
    CONSTRAINT auth_tokens_token_hash_key UNIQUE (token_hash),
    CONSTRAINT auth_tokens_purpose_check CHECK ((purpose = 'password_reset'::text)),
    CONSTRAINT auth_tokens_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE
);

CREATE INDEX auth_tokens_user_id_idx ON public.auth_tokens USING btree (user_id);

-- The owners keep their ids, so every owner_id and uploaded_by stays valid. An owner is whoever
-- 2.x treated as one (app_metadata.role, or OWNER_EMAILS), plus anyone who owns Gatekeep data.
-- encrypted_password is bcrypt, so passwords keep working. An account without one gets an empty
-- hash, which matches nothing, and signs in through "forgot password".
INSERT INTO public.users (id, email, password_hash, created_at, last_sign_in_at)
SELECT u.id, u.email, coalesce(u.encrypted_password, ''), u.created_at, u.last_sign_in_at
FROM auth.users u
WHERE u.raw_app_meta_data ->> 'role' = 'owner'
   OR lower(u.email) IN (
        SELECT btrim(e) FROM unnest(string_to_array(lower(coalesce(current_setting('gatekeep.owner_emails', true), '')), ',')) AS e)
   OR u.id IN (
        SELECT owner_id FROM public.activity
        UNION SELECT owner_id FROM public.deliveries
        UNION SELECT uploaded_by FROM public.files
        UNION SELECT uploaded_by FROM public.folders
        UNION SELECT owner_id FROM public.owner_settings);

-- Two-factor: a plain base32 secret carries over, marked 'plain:' because this script cannot
-- encrypt it. The sign-in code must accept the marker and re-encrypt on the first valid code
-- (ADR 0002, "Owner sign-in"). Until then a carried-over account fails closed, and
-- npm run reset-two-factor clears it. A secret the provider encrypted is not carried over.
UPDATE public.users u
SET totp_secret_enc = 'plain:' || f.secret, totp_enabled_at = f.updated_at
FROM (
  SELECT DISTINCT ON (user_id) user_id, secret, updated_at
  FROM auth.mfa_factors
  WHERE factor_type = 'totp' AND status = 'verified' AND secret ~ '^[A-Za-z2-7]{16,}=*$'
  ORDER BY user_id, updated_at DESC
) f
WHERE f.user_id = u.id;

DO $$
DECLARE lost record;
BEGIN
  FOR lost IN
    SELECT u.email FROM public.users u
    WHERE u.totp_enabled_at IS NULL
      AND EXISTS (SELECT 1 FROM auth.mfa_factors f WHERE f.user_id = u.id AND f.factor_type = 'totp' AND f.status = 'verified')
  LOOP
    RAISE NOTICE 'Two-factor for % was not carried over (its secret is encrypted). Set it up again after upgrading.', lost.email;
  END LOOP;
END $$;

-- Point the owner foreign keys at users
ALTER TABLE public.activity
    DROP CONSTRAINT activity_owner_id_fkey,
    ADD CONSTRAINT activity_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE;
ALTER TABLE public.deliveries
    DROP CONSTRAINT deliveries_owner_id_fkey,
    ADD CONSTRAINT deliveries_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE;
ALTER TABLE public.files
    DROP CONSTRAINT files_uploaded_by_fkey,
    ADD CONSTRAINT files_uploaded_by_fkey FOREIGN KEY (uploaded_by) REFERENCES public.users(id) ON DELETE CASCADE;
ALTER TABLE public.folders
    DROP CONSTRAINT folders_uploaded_by_fkey,
    ADD CONSTRAINT folders_uploaded_by_fkey FOREIGN KEY (uploaded_by) REFERENCES public.users(id) ON DELETE CASCADE;
ALTER TABLE public.owner_settings
    DROP CONSTRAINT owner_settings_owner_id_fkey,
    ADD CONSTRAINT owner_settings_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE;

-- Row-level security policies call auth.uid(). Row-level security itself stays on, with no
-- policies, so the API roles see nothing even if a grant comes back. The table owner, which is
-- the role Gatekeep connects as, is not subject to it. Only the policies on Gatekeep's own tables go;
-- a table of yours in the same schema keeps its policies.
DO $$
DECLARE policy record;
BEGIN
  FOR policy IN
    SELECT schemaname, tablename, policyname FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename IN ('access_log', 'activity', 'deliveries', 'delivery_files', 'delivery_recipients',
          'delivery_sessions', 'file_access', 'files', 'folders', 'owner_settings', 'verification_codes')
  LOOP
    EXECUTE format('DROP POLICY %I ON %I.%I', policy.policyname, policy.schemaname, policy.tablename);
  END LOOP;
END $$;

-- The 1.x tables; 2.0 copied their rows into deliveries
DROP TABLE IF EXISTS public.file_access, public.access_log;

-- The 2.x server-side functions. Their logic moves into lib/db. IF EXISTS because a hosted database
-- can lack some of them: cleanup_expired_data() is missing from at least one real install, and
-- 20261009000200 already treats it as optional.
DROP FUNCTION IF EXISTS public.cleanup_expired_data();
DROP FUNCTION IF EXISTS public.cleanup_soft_deleted_files(integer);
DROP FUNCTION IF EXISTS public.complete_file_deletion(uuid);
DROP FUNCTION IF EXISTS public.delete_file_cascade(uuid, uuid);
DROP FUNCTION IF EXISTS public.gatekeep_schema_version();
DROP FUNCTION IF EXISTS public.gk_claim_code_attempt(uuid, integer);
DROP FUNCTION IF EXISTS public.gk_count_download(uuid);
DROP FUNCTION IF EXISTS public.gk_count_open(uuid);
DROP FUNCTION IF EXISTS public.gk_issue_code(uuid, text, timestamp with time zone, integer, integer);
DROP FUNCTION IF EXISTS public.gk_library_totals(uuid);
DROP FUNCTION IF EXISTS public.migrate_v1_to_v2();
DROP FUNCTION IF EXISTS public.soft_delete_file(uuid, uuid);

-- Realtime no longer applies (3.0 streams from its own server)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication_tables
             WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'delivery_recipients') THEN
    ALTER PUBLICATION supabase_realtime DROP TABLE public.delivery_recipients;
  END IF;
END $$;

-- uuid-ossp is not needed any more
DO $$
DECLARE col record;
BEGIN
  FOR col IN
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_default LIKE '%uuid_generate_v4%'
  LOOP
    EXECUTE format('ALTER TABLE public.%I ALTER COLUMN %I SET DEFAULT gen_random_uuid()', col.table_name, col.column_name);
  END LOOP;
END $$;

-- The API roles lose their access to every Gatekeep table, new ones included
DO $$
DECLARE
  api_role text;
  gatekeep_table text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = api_role) THEN CONTINUE; END IF;
    FOREACH gatekeep_table IN ARRAY ARRAY['activity', 'auth_tokens', 'deliveries', 'delivery_files',
        'delivery_recipients', 'delivery_sessions', 'files', 'folders', 'gatekeep_migrations',
        'owner_settings', 'user_sessions', 'users', 'verification_codes'] LOOP
      -- gatekeep_migrations is made by the runner, which has already run
      IF to_regclass('public.' || gatekeep_table) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON public.%I FROM %I', gatekeep_table, api_role);
      END IF;
    END LOOP;
  END LOOP;
END $$;

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.gatekeep_migrations ENABLE ROW LEVEL SECURITY;
