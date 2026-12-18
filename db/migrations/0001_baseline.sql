-- 0001: baseline schema for Gatekeep 3.0 on plain Postgres.
--
-- This is the 2.x schema (supabase/migrations, frozen after 20261214000100) without
-- anything Supabase-specific: no auth.* or storage.* references, no row-level security
-- or policies, no anon/authenticated/service_role grants, no Realtime publication, no
-- SECURITY DEFINER functions (their logic moves into lib/db), and no 1.x tables
-- (file_access, access_log). The owner/uploaded_by foreign keys point at public.users.
-- Derived by replaying the 2.x migrations and dumping the public schema; see ADR 0002.

create extension if not exists citext;

CREATE FUNCTION public.check_folder_depth() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
BEGIN
    -- If setting a parent_id, verify the parent has no parent (is a root folder)
    IF NEW.parent_id IS NOT NULL THEN
        IF EXISTS (
            SELECT 1 FROM folders 
            WHERE id = NEW.parent_id 
            AND parent_id IS NOT NULL
            AND deleted_at IS NULL
        ) THEN
            RAISE EXCEPTION 'Maximum folder depth is 1 level. Cannot create subfolders inside subfolders.';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION public.update_updated_at_column() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

SET default_tablespace = '';

SET default_table_access_method = heap;

-- Identity (the owner today; shaped so teams can be added later).
CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email public.citext NOT NULL,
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

CREATE TABLE public.activity (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid NOT NULL,
    delivery_id uuid,
    recipient_id uuid,
    file_id uuid,
    type text NOT NULL,
    reason text,
    actor text,
    ip text,
    user_agent text,
    request_id text,
    notified_at timestamp with time zone,
    legacy_log_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT activity_reason_check CHECK (((reason IS NULL) OR (reason = ANY (ARRAY['wrong_password'::text, 'wrong_code'::text, 'not_on_delivery'::text, 'ended'::text, 'download_limit'::text, 'removed'::text, 'throttled'::text, 'code_expired'::text, 'session_ended'::text])))),
    CONSTRAINT activity_type_check CHECK ((type = ANY (ARRAY['opened'::text, 'previewed'::text, 'downloaded'::text, 'downloaded_all'::text, 'denied'::text, 'code_sent'::text, 'uploaded'::text, 'access_given'::text, 'access_removed'::text, 'invite_sent'::text])))
);

CREATE TABLE public.deliveries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    owner_id uuid NOT NULL,
    short_code text NOT NULL,
    kind text DEFAULT 'send'::text NOT NULL,
    title text NOT NULL,
    message text,
    request_folder_id uuid,
    request_max_files integer,
    request_max_file_mb integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT deliveries_kind_check CHECK ((kind = ANY (ARRAY['send'::text, 'request'::text]))),
    CONSTRAINT deliveries_message_check CHECK (((message IS NULL) OR (char_length(message) <= 2000))),
    CONSTRAINT deliveries_request_max_file_mb_check CHECK (((request_max_file_mb IS NULL) OR (request_max_file_mb > 0))),
    CONSTRAINT deliveries_request_max_files_check CHECK (((request_max_files IS NULL) OR (request_max_files > 0))),
    CONSTRAINT deliveries_title_check CHECK (((char_length(title) >= 1) AND (char_length(title) <= 200)))
);

CREATE TABLE public.delivery_files (
    delivery_id uuid NOT NULL,
    file_id uuid NOT NULL,
    "position" integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.delivery_recipients (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    delivery_id uuid NOT NULL,
    kind text DEFAULT 'person'::text NOT NULL,
    identifier text,
    identifier_type text,
    method text NOT NULL,
    password_hash text,
    ends_at timestamp with time zone,
    download_limit integer,
    download_count integer DEFAULT 0 NOT NULL,
    open_count integer DEFAULT 0 NOT NULL,
    last_opened_at timestamp with time zone,
    session_token_hash text,
    session_expires_at timestamp with time zone,
    removed_at timestamp with time zone,
    ending_notice_sent_at timestamp with time zone,
    legacy_access_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT delivery_recipients_download_limit_check CHECK (((download_limit IS NULL) OR (download_limit > 0))),
    CONSTRAINT delivery_recipients_identifier_type_check CHECK ((identifier_type = ANY (ARRAY['email'::text, 'username'::text]))),
    CONSTRAINT delivery_recipients_identity CHECK ((((kind = 'anyone'::text) AND (identifier IS NULL) AND (identifier_type IS NULL) AND (method = 'password'::text)) OR ((kind = 'person'::text) AND (identifier IS NOT NULL) AND (identifier = lower(identifier)) AND (identifier_type IS NOT NULL)))),
    CONSTRAINT delivery_recipients_kind_check CHECK ((kind = ANY (ARRAY['person'::text, 'anyone'::text]))),
    CONSTRAINT delivery_recipients_method CHECK ((((method = 'password'::text) AND (password_hash IS NOT NULL)) OR ((method = 'email_code'::text) AND (identifier_type = 'email'::text)))),
    CONSTRAINT delivery_recipients_method_check CHECK ((method = ANY (ARRAY['email_code'::text, 'password'::text])))
);

ALTER TABLE ONLY public.delivery_recipients REPLICA IDENTITY FULL;

CREATE TABLE public.delivery_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    recipient_id uuid NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.files (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    filename text NOT NULL,
    original_filename text NOT NULL,
    file_path text NOT NULL,
    file_size bigint NOT NULL,
    mime_type text NOT NULL,
    short_code text,
    uploaded_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    expires_at timestamp with time zone,
    deleted_at timestamp with time zone,
    folder_id uuid,
    received_via_delivery_id uuid,
    received_from_recipient_id uuid
);

CREATE TABLE public.folders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    parent_id uuid,
    uploaded_by uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    deleted_at timestamp with time zone
);

CREATE TABLE public.owner_settings (
    owner_id uuid NOT NULL,
    display_name text,
    organization text,
    logo_path text,
    recipient_message text,
    default_method text DEFAULT 'email_code'::text NOT NULL,
    default_ends_in_days integer,
    default_download_limit integer,
    notify_opened boolean DEFAULT true NOT NULL,
    notify_downloaded boolean DEFAULT false NOT NULL,
    notify_denied boolean DEFAULT true NOT NULL,
    notify_uploaded boolean DEFAULT true NOT NULL,
    homepage text DEFAULT 'branded'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT owner_settings_default_download_limit_check CHECK (((default_download_limit IS NULL) OR (default_download_limit > 0))),
    CONSTRAINT owner_settings_default_ends_in_days_check CHECK (((default_ends_in_days IS NULL) OR (default_ends_in_days > 0))),
    CONSTRAINT owner_settings_default_method_check CHECK ((default_method = ANY (ARRAY['email_code'::text, 'password'::text]))),
    CONSTRAINT owner_settings_display_name_check CHECK (((display_name IS NULL) OR (char_length(display_name) <= 80))),
    CONSTRAINT owner_settings_homepage_check CHECK ((homepage = ANY (ARRAY['landing'::text, 'branded'::text]))),
    CONSTRAINT owner_settings_organization_check CHECK (((organization IS NULL) OR (char_length(organization) <= 80))),
    CONSTRAINT owner_settings_recipient_message_check CHECK (((recipient_message IS NULL) OR (char_length(recipient_message) <= 500)))
);

CREATE TABLE public.verification_codes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    recipient_id uuid NOT NULL,
    code_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    consumed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.activity
    ADD CONSTRAINT activity_legacy_log_id_key UNIQUE (legacy_log_id);

ALTER TABLE ONLY public.activity
    ADD CONSTRAINT activity_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.deliveries
    ADD CONSTRAINT deliveries_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.deliveries
    ADD CONSTRAINT deliveries_short_code_key UNIQUE (short_code);

ALTER TABLE ONLY public.delivery_files
    ADD CONSTRAINT delivery_files_pkey PRIMARY KEY (delivery_id, file_id);

ALTER TABLE ONLY public.delivery_recipients
    ADD CONSTRAINT delivery_recipients_legacy_access_id_key UNIQUE (legacy_access_id);

ALTER TABLE ONLY public.delivery_recipients
    ADD CONSTRAINT delivery_recipients_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.delivery_sessions
    ADD CONSTRAINT delivery_sessions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.delivery_sessions
    ADD CONSTRAINT delivery_sessions_token_hash_key UNIQUE (token_hash);

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_short_code_key UNIQUE (short_code);

ALTER TABLE ONLY public.folders
    ADD CONSTRAINT folders_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.owner_settings
    ADD CONSTRAINT owner_settings_pkey PRIMARY KEY (owner_id);

ALTER TABLE ONLY public.verification_codes
    ADD CONSTRAINT verification_codes_pkey PRIMARY KEY (id);

CREATE INDEX idx_activity_delivery_created ON public.activity USING btree (delivery_id, created_at DESC);

CREATE INDEX idx_activity_denied_ip ON public.activity USING btree (ip, created_at) WHERE (type = ANY (ARRAY['denied'::text, 'code_sent'::text]));

CREATE INDEX idx_activity_file ON public.activity USING btree (file_id);

CREATE INDEX idx_activity_owner_created ON public.activity USING btree (owner_id, created_at DESC, id DESC);

CREATE INDEX idx_activity_recipient_created ON public.activity USING btree (recipient_id, created_at DESC);

CREATE INDEX idx_deliveries_owner_created ON public.deliveries USING btree (owner_id, created_at DESC) WHERE (deleted_at IS NULL);

CREATE INDEX idx_deliveries_request_folder ON public.deliveries USING btree (request_folder_id);

CREATE INDEX idx_delivery_files_file ON public.delivery_files USING btree (file_id);

CREATE INDEX idx_delivery_recipients_delivery ON public.delivery_recipients USING btree (delivery_id);

CREATE INDEX idx_delivery_recipients_ending ON public.delivery_recipients USING btree (ends_at) WHERE ((ends_at IS NOT NULL) AND (removed_at IS NULL));

CREATE INDEX idx_delivery_recipients_session ON public.delivery_recipients USING btree (session_token_hash) WHERE (session_token_hash IS NOT NULL);

CREATE INDEX idx_delivery_sessions_expires ON public.delivery_sessions USING btree (expires_at);

CREATE INDEX idx_delivery_sessions_recipient ON public.delivery_sessions USING btree (recipient_id);

CREATE INDEX idx_files_active ON public.files USING btree (uploaded_by, created_at DESC) WHERE (deleted_at IS NULL);

CREATE INDEX idx_files_deleted_at ON public.files USING btree (deleted_at) WHERE (deleted_at IS NULL);

CREATE INDEX idx_files_expires_at ON public.files USING btree (expires_at) WHERE (expires_at IS NOT NULL);

CREATE INDEX idx_files_folder_id ON public.files USING btree (folder_id);

CREATE INDEX idx_files_received_from_recipient ON public.files USING btree (received_from_recipient_id);

CREATE INDEX idx_files_received_via_delivery ON public.files USING btree (received_via_delivery_id);

CREATE INDEX idx_files_short_code ON public.files USING btree (short_code);

CREATE INDEX idx_files_uploaded_by ON public.files USING btree (uploaded_by);

CREATE INDEX idx_folders_deleted_at ON public.folders USING btree (deleted_at) WHERE (deleted_at IS NULL);

CREATE INDEX idx_folders_parent_id ON public.folders USING btree (parent_id);

CREATE UNIQUE INDEX idx_folders_unique_live_name ON public.folders USING btree (uploaded_by, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name)) WHERE (deleted_at IS NULL);

CREATE INDEX idx_folders_uploaded_by ON public.folders USING btree (uploaded_by);

CREATE INDEX idx_verification_codes_recipient ON public.verification_codes USING btree (recipient_id, created_at DESC);

CREATE UNIQUE INDEX uq_delivery_recipients_anyone ON public.delivery_recipients USING btree (delivery_id) WHERE ((kind = 'anyone'::text) AND (removed_at IS NULL));

CREATE UNIQUE INDEX uq_delivery_recipients_person ON public.delivery_recipients USING btree (delivery_id, identifier) WHERE ((identifier IS NOT NULL) AND (removed_at IS NULL));

CREATE TRIGGER enforce_folder_depth BEFORE INSERT OR UPDATE OF parent_id ON public.folders FOR EACH ROW EXECUTE FUNCTION public.check_folder_depth();

CREATE TRIGGER update_deliveries_updated_at BEFORE UPDATE ON public.deliveries FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER update_delivery_recipients_updated_at BEFORE UPDATE ON public.delivery_recipients FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER update_files_updated_at BEFORE UPDATE ON public.files FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER update_folders_updated_at BEFORE UPDATE ON public.folders FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TRIGGER update_owner_settings_updated_at BEFORE UPDATE ON public.owner_settings FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

ALTER TABLE ONLY public.activity
    ADD CONSTRAINT activity_delivery_id_fkey FOREIGN KEY (delivery_id) REFERENCES public.deliveries(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.activity
    ADD CONSTRAINT activity_file_id_fkey FOREIGN KEY (file_id) REFERENCES public.files(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.activity
    ADD CONSTRAINT activity_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.activity
    ADD CONSTRAINT activity_recipient_id_fkey FOREIGN KEY (recipient_id) REFERENCES public.delivery_recipients(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.deliveries
    ADD CONSTRAINT deliveries_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.deliveries
    ADD CONSTRAINT deliveries_request_folder_id_fkey FOREIGN KEY (request_folder_id) REFERENCES public.folders(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.delivery_files
    ADD CONSTRAINT delivery_files_delivery_id_fkey FOREIGN KEY (delivery_id) REFERENCES public.deliveries(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.delivery_files
    ADD CONSTRAINT delivery_files_file_id_fkey FOREIGN KEY (file_id) REFERENCES public.files(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.delivery_recipients
    ADD CONSTRAINT delivery_recipients_delivery_id_fkey FOREIGN KEY (delivery_id) REFERENCES public.deliveries(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.delivery_sessions
    ADD CONSTRAINT delivery_sessions_recipient_id_fkey FOREIGN KEY (recipient_id) REFERENCES public.delivery_recipients(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_folder_id_fkey FOREIGN KEY (folder_id) REFERENCES public.folders(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_received_from_recipient_fkey FOREIGN KEY (received_from_recipient_id) REFERENCES public.delivery_recipients(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_received_via_delivery_fkey FOREIGN KEY (received_via_delivery_id) REFERENCES public.deliveries(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.files
    ADD CONSTRAINT files_uploaded_by_fkey FOREIGN KEY (uploaded_by) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.folders
    ADD CONSTRAINT folders_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES public.folders(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.folders
    ADD CONSTRAINT folders_uploaded_by_fkey FOREIGN KEY (uploaded_by) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.owner_settings
    ADD CONSTRAINT owner_settings_owner_id_fkey FOREIGN KEY (owner_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.verification_codes
    ADD CONSTRAINT verification_codes_recipient_id_fkey FOREIGN KEY (recipient_id) REFERENCES public.delivery_recipients(id) ON DELETE CASCADE;
